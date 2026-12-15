import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/db";
import { bridgeEvents, imessageLines, imessageMessages, phones } from "@/db/schema";
import { findAgentsByHandle, normalizeHandle } from "@/lib/imessageInbox";
import { recordBridgeEvents } from "@/lib/bridgeEvents";
import { notifySmsSync } from "@/lib/push";

/**
 * The nightly sms.db check: compare what the phone hub backed up from each
 * iPhone's Messages database against LeadFinder's own imessage_messages for
 * that line, and record one sms_sync event with any agent texts we're missing.
 * Only agent conversations are ever kept or reported — non-agent texts are
 * dropped as soon as the handle lookup says they aren't agents.
 */

export interface PhoneMsg {
  guid: string;
  handle: string;
  direction: "in" | "out";
  text: string | null;
  at: Date;
  deliveredAt?: Date | null;
  service?: string | null;
  error: number;
  hasAttachments: boolean;
  agentId?: string | null;
  agentName?: string | null;
}

export interface LfMsg {
  guid: string;
  handle: string;
  direction: "in" | "out";
  body: string | null;
  sentAt: Date;
  hasAttachments: boolean;
  error: number;
}

export interface SmsSyncMessage {
  guid: string;
  handle: string;
  direction: "in" | "out";
  text: string | null;
  at: string;
  deliveredAt: string | null;
  service: string | null;
  error: number;
  hasAttachments: boolean;
}

export interface SmsSyncInput {
  phoneId: string;
  udid?: string;
  ok: boolean;
  error?: string;
  backupStartedAt?: string;
  backupFinishedAt: string;
  since: string;
  messages: SmsSyncMessage[];
}

export interface SmsSyncResult {
  ok: true;
  checked: number;
  matched: number;
  missing: number;
  newMissing: number;
  failedDelivery: number;
  skippedNonAgent: number;
}

export class SmsSyncError extends Error {
  constructor(
    message: string,
    readonly status: number = 400
  ) {
    super(message);
    this.name = "SmsSyncError";
  }
}

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** NFKC, curly quotes → straight, collapse whitespace, trim, lowercase. */
export function normalizeMessageText(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function textsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith(b)) return b.length >= 20;
  if (b.startsWith(a)) return a.length >= 20;
  return false;
}

/**
 * Match phone-backup messages against LeadFinder's stored rows. Greedy and
 * oldest-first: each phone message takes the unused same-handle,
 * same-direction candidate with the smallest time delta that passes the text
 * (or attachment) rule. Pure so the matching rules are testable without the DB.
 */
export function matchPhoneMessages(
  phone: PhoneMsg[],
  lf: LfMsg[]
): { matched: number; missing: PhoneMsg[]; failedDelivery: PhoneMsg[] } {
  interface Candidate {
    index: number;
    handle: string;
    direction: string;
    ms: number;
    text: string;
    hasAttachments: boolean;
  }

  const candidatesByKey = new Map<string, Candidate[]>();
  lf.forEach((row, index) => {
    const handle = normalizeHandle(row.handle);
    const key = `${row.direction}\u0000${handle}`;
    const list = candidatesByKey.get(key) ?? [];
    list.push({
      index,
      handle,
      direction: row.direction,
      ms: row.sentAt.getTime(),
      text: normalizeMessageText(row.body),
      hasAttachments: row.hasAttachments,
    });
    candidatesByKey.set(key, list);
  });

  const ordered = phone
    .map((msg, index) => ({ msg, index }))
    .sort((a, b) => a.msg.at.getTime() - b.msg.at.getTime() || a.index - b.index)
    .map(({ msg }) => msg);

  const used = new Set<number>();
  const missing: PhoneMsg[] = [];
  let matched = 0;

  for (const msg of ordered) {
    const handle = normalizeHandle(msg.handle);
    const candidates = candidatesByKey.get(`${msg.direction}\u0000${handle}`) ?? [];
    const text = normalizeMessageText(msg.text);
    const phoneEmpty = text === "";
    const phoneMs = msg.at.getTime();

    let best: Candidate | null = null;
    let bestDiff = Infinity;
    for (const candidate of candidates) {
      if (used.has(candidate.index)) continue;
      const diff = Math.abs(candidate.ms - phoneMs);
      if (phoneEmpty) {
        if (diff > TEN_MINUTES_MS) continue;
        if (candidate.text !== "" && !candidate.hasAttachments) continue;
      } else {
        if (diff > SIX_HOURS_MS) continue;
        if (!textsMatch(text, candidate.text)) continue;
      }
      if (diff < bestDiff) {
        bestDiff = diff;
        best = candidate;
      }
    }

    if (best) {
      used.add(best.index);
      matched++;
    } else {
      missing.push(msg);
    }
  }

  const failedDelivery = ordered.filter((msg) => msg.direction === "out" && msg.error !== 0);
  return { matched, missing, failedDelivery };
}

function lineName(line: { label: string | null; phone: string }): string {
  const area = line.phone.replace(/^\+1/, "").slice(0, 3);
  return line.label ?? `${area} line`;
}

function describeMissing(msg: PhoneMsg): string {
  const who = msg.agentName || msg.handle;
  const arrow = msg.direction === "in" ? "←" : "→";
  return `${who} ${arrow} "${(msg.text ?? "").slice(0, 60)}"`;
}

function emptyResult(skippedNonAgent = 0): SmsSyncResult {
  return {
    ok: true,
    checked: 0,
    matched: 0,
    missing: 0,
    newMissing: 0,
    failedDelivery: 0,
    skippedNonAgent,
  };
}

function backupSecondsFor(startedAt: string | undefined, finishedAt: Date): number | null {
  if (!startedAt) return null;
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return null;
  return Math.max(0, Math.round((finishedAt.getTime() - startedMs) / 1000));
}

export async function runSmsSync(hostId: string, input: SmsSyncInput): Promise<SmsSyncResult> {
  const now = new Date();
  const finishedAt = new Date(input.backupFinishedAt);
  const since = new Date(input.since);
  const backupSeconds = backupSecondsFor(input.backupStartedAt, finishedAt);

  const [byId] = await db
    .select({ id: phones.id, label: phones.label, lineId: phones.lineId, udid: phones.udid })
    .from(phones)
    .where(eq(phones.id, input.phoneId));
  let phoneRow = byId ?? null;
  if (!phoneRow && input.udid) {
    const [byUdid] = await db
      .select({ id: phones.id, label: phones.label, lineId: phones.lineId, udid: phones.udid })
      .from(phones)
      .where(eq(phones.udid, input.udid));
    phoneRow = byUdid ?? null;
  }
  if (!phoneRow) throw new SmsSyncError("unknown phone", 404);

  const recordNoLine = async (lineId: string | null) => {
    try {
      await recordBridgeEvents([
        {
          kind: "sms_sync",
          severity: "info",
          at: finishedAt,
          lineId,
          phoneId: phoneRow.id,
          hostId,
          title: `${phoneRow.label}: no line assigned, not checked`,
          detail: null,
          data: {
            since: since.toISOString(),
            checked: 0,
            skippedNonAgent: 0,
            matched: 0,
            missing: [],
            newMissingCount: 0,
            failedDelivery: [],
            backupSeconds,
          },
          dedupeKey: `sms_sync:${phoneRow.id}:${input.backupFinishedAt}`,
        },
      ]);
    } catch (err) {
      console.error("sms sync no-line event failed", phoneRow.id, err);
    }
  };

  const lineId = phoneRow.lineId;
  if (!lineId) {
    await recordNoLine(null);
    return emptyResult();
  }
  const line =
    (
      await db
        .select({ label: imessageLines.label, phone: imessageLines.phone })
        .from(imessageLines)
        .where(eq(imessageLines.id, lineId))
    )[0] ?? null;
  if (!line) {
    await recordNoLine(lineId);
    return emptyResult();
  }

  const name = lineName(line);

  if (!input.ok) {
    const errorText = (input.error ?? "").trim();
    const detail = errorText ? errorText.slice(0, 500) : null;
    try {
      await recordBridgeEvents([
        {
          kind: "sms_sync",
          severity: "error",
          at: finishedAt,
          lineId,
          phoneId: phoneRow.id,
          hostId,
          title: `${name}: nightly text check failed`,
          detail,
          data: {
            since: since.toISOString(),
            checked: 0,
            skippedNonAgent: 0,
            matched: 0,
            missing: [],
            newMissingCount: 0,
            failedDelivery: [],
            backupSeconds,
          },
          dedupeKey: `sms_sync:${phoneRow.id}:${input.backupFinishedAt}`,
        },
      ]);
    } catch (err) {
      console.error("sms sync failure event failed", phoneRow.id, err);
    }
    try {
      await notifySmsSync("Text check failed", `${name}: ${errorText.slice(0, 150)}`);
    } catch (err) {
      console.error("sms sync push failed", phoneRow.id, err);
    }
    return emptyResult();
  }

  const normalized = input.messages.map((msg) => {
    const handle = normalizeHandle(msg.handle);
    return {
      guid: msg.guid.trim(),
      handle,
      direction: msg.direction,
      text: msg.text,
      at: new Date(msg.at),
      deliveredAt: msg.deliveredAt ? new Date(msg.deliveredAt) : null,
      service: msg.service?.trim() || null,
      error: msg.error,
      hasAttachments: msg.hasAttachments,
    };
  });

  const handles = [...new Set(normalized.map((msg) => msg.handle).filter(Boolean))];
  const agentByHandle = await findAgentsByHandle(handles);

  const agentMessages: PhoneMsg[] = [];
  let skippedNonAgent = 0;
  for (const msg of normalized) {
    const agent = msg.handle ? agentByHandle.get(msg.handle) ?? null : null;
    if (!agent) {
      skippedNonAgent++;
      continue;
    }
    agentMessages.push({
      ...msg,
      agentId: agent.id,
      agentName: agent.name,
    });
  }
  const checked = agentMessages.length;

  const sinceWindow = new Date(since.getTime() - DAY_MS);
  const lfRows = await db
    .select({
      guid: imessageMessages.guid,
      handle: imessageMessages.handle,
      direction: imessageMessages.direction,
      body: imessageMessages.body,
      sentAt: imessageMessages.sentAt,
      hasAttachments: imessageMessages.hasAttachments,
      error: imessageMessages.error,
    })
    .from(imessageMessages)
    .where(and(eq(imessageMessages.lineId, lineId), gte(imessageMessages.sentAt, sinceWindow)));

  const lfMessages: LfMsg[] = lfRows.map((row) => ({
    ...row,
    direction: row.direction === "out" ? "out" : "in",
  }));
  const { matched, missing, failedDelivery } = matchPhoneMessages(agentMessages, lfMessages);

  const fourteenDaysAgo = new Date(now.getTime() - 14 * DAY_MS);
  const priorRows = await db
    .select({ missing: sql<unknown>`${bridgeEvents.data}->'missing'` })
    .from(bridgeEvents)
    .where(
      and(
        eq(bridgeEvents.kind, "sms_sync"),
        eq(bridgeEvents.phoneId, phoneRow.id),
        gte(bridgeEvents.at, fourteenDaysAgo)
      )
    );

  const alreadyReported = new Set<string>();
  for (const row of priorRows) {
    if (!Array.isArray(row.missing)) continue;
    for (const entry of row.missing) {
      if (typeof entry === "string") {
        alreadyReported.add(entry);
      } else if (entry && typeof entry === "object") {
        const guid = (entry as { guid?: unknown }).guid;
        if (typeof guid === "string") alreadyReported.add(guid);
      }
    }
  }
  const newMissing = missing.filter((msg) => !alreadyReported.has(msg.guid));

  const data = {
    since: since.toISOString(),
    checked,
    skippedNonAgent,
    matched,
    missing: missing.map((msg) => ({
      guid: msg.guid,
      agentId: msg.agentId ?? null,
      agentName: msg.agentName ?? null,
      handle: msg.handle,
      direction: msg.direction,
      at: msg.at.toISOString(),
      text: msg.text != null ? msg.text.slice(0, 300) : null,
      service: msg.service ?? null,
    })),
    newMissingCount: newMissing.length,
    failedDelivery: failedDelivery.map((msg) => ({
      guid: msg.guid,
      agentId: msg.agentId ?? null,
      agentName: msg.agentName ?? null,
      handle: msg.handle,
      at: msg.at.toISOString(),
      error: msg.error,
    })),
    backupSeconds,
  };

  // Texts already reported on an earlier night stay in `missing` (they are
  // still missing) but don't push again.
  const title =
    newMissing.length > 0
      ? `${name}: ${newMissing.length} text(s) missing from LeadFinder`
      : missing.length > 0
        ? `${name}: ${missing.length} text(s) still missing (reported before)`
        : `${name}: all ${checked} agent texts are in LeadFinder`;

  await recordBridgeEvents([
    {
      kind: "sms_sync",
      severity: missing.length > 0 ? "warn" : "info",
      at: finishedAt,
      lineId,
      phoneId: phoneRow.id,
      hostId,
      title,
      detail: null,
      data,
      dedupeKey: `sms_sync:${phoneRow.id}:${input.backupFinishedAt}`,
    },
  ]);

  if (newMissing.length > 0) {
    const shown = newMissing.slice(0, 3).map(describeMissing);
    if (newMissing.length > 3) shown.push(`+${newMissing.length - 3} more`);
    const body = `${name}: ${shown.join("; ")}`;
    try {
      await notifySmsSync(
        `${newMissing.length} text${newMissing.length === 1 ? "" : "s"} missing from LeadFinder`,
        body
      );
    } catch (err) {
      console.error("sms sync push failed", phoneRow.id, err);
    }
  }

  return {
    ok: true,
    checked,
    matched,
    missing: missing.length,
    newMissing: newMissing.length,
    failedDelivery: failedDelivery.length,
    skippedNonAgent,
  };
}
