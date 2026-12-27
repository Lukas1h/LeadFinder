import { createHash } from "node:crypto";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  AGENT_RELATIONSHIP_STATUSES,
  type Agent,
  type AgentRelationshipStatus,
  type InteractionDirection,
} from "@/db/schema";
import { markLatestSendResponded } from "@/lib/agentIdentity";
import { normalizeName, normalizePhone } from "@/lib/normalize";

/**
 * Instagram DM outreach arrives from the scheduled Muse job: Pattern A
 * follow-back DMs from @hahn__media to agents found by the Instagram follow
 * scrape. This module is the single write path for turning those sends into
 * LeadFinder profiles and history:
 *
 * - find an existing agent by Instagram handle (stored column, or a handle
 *   already written into their notes), else by name + brokerage + phone from
 *   the Instagram bio;
 * - create a cold profile if nobody matches, carrying a note that they came
 *   from the Instagram follow scrape (never a duplicate of a booked/worked
 *   client);
 * - log each message as an agent_interactions row with channel
 *   `instagram_dm`, direction and occurred_at, idempotently via source_key.
 *
 * The route is POST /api/app/v1/agents/instagram-dm (mobile API bearer auth),
 * and scripts/log-instagram-dm.mjs calls it for the daily job / backfills.
 */

export const INSTAGRAM_FOLLOW_SCRAPE_NOTE =
  "From Instagram follow scrape (Pattern A follow-back from @hahn__media).";

export const INSTAGRAM_DM_CHANNEL = "instagram_dm" as const;

export class InstagramDmError extends Error {
  status: number;
  details?: Record<string, unknown>;

  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "InstagramDmError";
    this.status = status;
    this.details = details;
  }
}

export interface InstagramDmMessageInput {
  direction: InteractionDirection;
  text: string;
  at?: Date | null;
  /** Whether `at` came from the caller (used in the idempotency key). */
  atExplicit?: boolean;
  /** Caller-supplied Instagram message id, if the CLI has one. */
  externalId?: string | null;
}

export interface InstagramDmInput {
  handle: string | null;
  name: string | null;
  brokerage: string | null;
  phone: string | null;
  market: string | null;
  messages: InstagramDmMessageInput[];
  relationshipStatus?: AgentRelationshipStatus | null;
  source: "instagram" | "backfill";
}

export interface InstagramDmResult {
  ok: true;
  agent: Agent;
  created: boolean;
  matchedBy: "handle" | "notes_handle" | "phone" | "name_brokerage" | "created" | "existing";
  noteAdded: boolean;
  fieldsFilled: string[];
  logged: { id: string; direction: InteractionDirection; occurredAt: Date; text: string }[];
  skipped: { direction: InteractionDirection; occurredAt: Date; text: string; reason: "duplicate" }[];
  warnings: string[];
}

/** Lowercase, strip @ / instagram.com URL / trailing path so handles compare cleanly. */
export function normalizeInstagramHandle(raw: string): string {
  let value = raw.trim().toLowerCase();
  value = value.replace(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\//, "");
  value = value.replace(/^@+/, "");
  value = value.split(/[/?#]/)[0] ?? "";
  return value.trim();
}

export function isInstagramHandle(value: string): boolean {
  return /^[a-z0-9._]{1,64}$/.test(value);
}

/** Comparison key for names: lowercase, accents stripped, punctuation to single spaces. */
export function normalizedNameKey(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function namesMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  const ka = normalizedNameKey(a);
  const kb = normalizedNameKey(b);
  if (!ka || !kb) return true;
  if (ka === kb) return true;
  const ta = ka.split(" ");
  const tb = kb.split(" ");
  // Same first and last name, with a middle name/initial on only one side.
  return ta.length >= 2 && tb.length >= 2 && ta[0] === tb[0] && ta[ta.length - 1] === tb[tb.length - 1];
}

const BROKERAGE_NOISE = new Set([
  "real",
  "estate",
  "realty",
  "inc",
  "llc",
  "ltd",
  "co",
  "company",
  "corp",
  "corporation",
  "group",
  "brokers",
  "brokerage",
  "properties",
]);

function brokerageTokens(raw: string): string[] {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token && !BROKERAGE_NOISE.has(token));
}

/** Whether two brokerage names refer to the same (or a brand-nested) office. */
function brokeragesMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  const ta = brokerageTokens(a);
  const tb = brokerageTokens(b);
  if (ta.length === 0 || tb.length === 0) return normalizedNameKey(a) === normalizedNameKey(b);
  const ka = ta.join(" ");
  const kb = tb.join(" ");
  if (ka === kb) return true;
  return ` ${ka} `.includes(` ${kb} `) || ` ${kb} `.includes(` ${ka} `);
}

function phoneDigits(raw: string): string {
  return raw.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
}

function phonesMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return true;
  const da = phoneDigits(a);
  const db = phoneDigits(b);
  if (!da || !db) return true;
  return da === db;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function handleInNotes(notes: string | null, handle: string): boolean {
  if (!notes) return false;
  // A trail-off sentence period after the handle ("@handle. Followed back")
  // isn't part of the handle; a dot followed by more handle characters is.
  const re = new RegExp(`(^|[^a-z0-9._])@?${escapeRegex(handle)}(?![a-z0-9_]|\\.[a-z0-9_])`, "i");
  return re.test(notes);
}

/**
 * Append the follow-scrape provenance note without ever overwriting what Lukas
 * already wrote. Idempotent: an existing note carrying the phrase is left
 * exactly as it is.
 */
export function applyFollowScrapeNote(
  existing: string | null,
  handle: string | null
): { notes: string; added: boolean } {
  if (existing && /instagram follow scrape/i.test(existing)) {
    return { notes: existing, added: false };
  }
  const marker = handle
    ? `Instagram @${handle} — ${INSTAGRAM_FOLLOW_SCRAPE_NOTE}`
    : INSTAGRAM_FOLLOW_SCRAPE_NOTE;
  const base = existing?.trim();
  return { notes: base ? `${base}\n${marker}` : marker, added: true };
}

function asOptionalString(value: unknown, field: string): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw new InstagramDmError(400, `${field} must be a string`);
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseMessageTime(
  value: unknown,
  field: string
): { date: Date; explicit: boolean } | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new InstagramDmError(400, `${field} must be a valid timestamp`);
    // Accept Unix seconds or milliseconds.
    const date = new Date(value < 1e12 ? value * 1000 : value);
    if (Number.isNaN(date.getTime())) throw new InstagramDmError(400, `${field} must be a valid timestamp`);
    return { date, explicit: true };
  }
  if (typeof value !== "string") throw new InstagramDmError(400, `${field} must be an ISO timestamp or Unix epoch`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new InstagramDmError(400, `${field} must be a valid ISO timestamp`);
  return { date, explicit: true };
}

/** Validate the API/script payload; throws InstagramDmError(400) on bad input. */
export function parseInstagramDmInput(raw: unknown): InstagramDmInput {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InstagramDmError(400, "body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;

  const rawHandle = asOptionalString(body.handle, "handle");
  const handle = rawHandle ? normalizeInstagramHandle(rawHandle) : null;
  if (rawHandle && !handle) throw new InstagramDmError(400, "handle must not be blank");
  if (handle && !isInstagramHandle(handle)) {
    throw new InstagramDmError(400, "handle must be an Instagram username (letters, numbers, dots, underscores)");
  }

  const name = asOptionalString(body.name, "name");
  const brokerage = asOptionalString(body.brokerage, "brokerage");
  const phoneRaw = asOptionalString(body.phone, "phone");
  const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
  const market = asOptionalString(body.market, "market");

  if (!handle && !name && !phone) {
    throw new InstagramDmError(400, "provide at least one of handle, name or phone");
  }

  const topTime = parseMessageTime(
    body.at ?? body.occurredAt ?? body.sentAt ?? body.timestamp,
    "at"
  );
  if (!Array.isArray(body.messages)) throw new InstagramDmError(400, "messages must be an array");
  if (body.messages.length > 500) throw new InstagramDmError(400, "too many messages in one request (max 500)");

  const now = new Date();
  const messages: InstagramDmMessageInput[] = body.messages.map((rawMessage, i) => {
    const field = `messages[${i}]`;
    if (typeof rawMessage === "string") {
      const text = rawMessage.trim();
      if (!text) throw new InstagramDmError(400, `${field} must not be blank`);
      return {
        direction: "outbound",
        text,
        at: topTime?.date ?? now,
        atExplicit: topTime?.explicit ?? false,
      };
    }
    if (rawMessage == null || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
      throw new InstagramDmError(400, `${field} must be an object or string`);
    }
    const m = rawMessage as Record<string, unknown>;
    const directionRaw = asOptionalString(m.direction, `${field}.direction`);
    if (directionRaw !== "inbound" && directionRaw !== "outbound") {
      throw new InstagramDmError(400, `${field}.direction must be inbound or outbound`);
    }
    const text = asOptionalString(m.text ?? m.body ?? m.note, `${field}.text`);
    if (!text) throw new InstagramDmError(400, `${field}.text is required`);
    const ownTime = parseMessageTime(
      m.at ?? m.occurredAt ?? m.sentAt ?? m.timestamp,
      `${field}.at`
    );
    const time = ownTime ?? topTime;
    return {
      direction: directionRaw,
      text,
      at: time?.date ?? now,
      atExplicit: time?.explicit ?? false,
      externalId: asOptionalString(m.id ?? m.externalId, `${field}.id`),
    };
  });

  const statusRaw = body.relationshipStatus;
  let relationshipStatus: AgentRelationshipStatus | null = null;
  if (statusRaw != null) {
    if (typeof statusRaw !== "string" || !(AGENT_RELATIONSHIP_STATUSES as readonly string[]).includes(statusRaw)) {
      throw new InstagramDmError(400, `relationshipStatus must be one of: ${AGENT_RELATIONSHIP_STATUSES.join(", ")}`);
    }
    relationshipStatus = statusRaw as AgentRelationshipStatus;
  }

  const sourceRaw = body.source;
  let source: "instagram" | "backfill" = "instagram";
  if (sourceRaw != null) {
    if (sourceRaw !== "instagram" && sourceRaw !== "backfill") {
      throw new InstagramDmError(400, "source must be instagram or backfill");
    }
    source = sourceRaw;
  }

  return { handle, name, brokerage, phone, market, messages, relationshipStatus, source };
}

interface Match {
  agent: Agent;
  matchedBy: "handle" | "notes_handle" | "phone" | "name_brokerage" | "created";
}

async function findExistingAgent(input: InstagramDmInput): Promise<Match | null> {
  if (input.handle) {
    const handle = input.handle;
    const [byColumn] = await db
      .select()
      .from(agents)
      .where(eq(agents.instagramHandle, handle))
      .limit(1);
    if (byColumn) return { agent: byColumn, matchedBy: "handle" };

    // Existing profiles (the warm Instagram yes ones from Dec 2026) carry
    // their handle in notes; match those before the column is backfilled.
    const noteRows = await db
      .select()
      .from(agents)
      .where(
        sql`${agents.notes} ~* ${`(^|[^a-z0-9._])@${escapeRegex(handle)}(?![a-z0-9_]|\\.[a-z0-9_])`}`
      )
      .limit(20);
    const noteMatches = noteRows.filter((row) => handleInNotes(row.notes, handle));
    if (noteMatches.length === 1) return { agent: noteMatches[0], matchedBy: "notes_handle" };
    if (noteMatches.length > 1) {
      throw new InstagramDmError(409, `Multiple agents mention Instagram handle @${handle}`, {
        candidates: noteMatches.map((a) => ({ id: a.id, name: a.name, phone: a.phone })),
      });
    }
  }

  const nameKey = input.name ? normalizedNameKey(input.name) : null;

  if (input.phone) {
    const digits = phoneDigits(input.phone);
    const phoneRows = await db
      .select()
      .from(agents)
      .where(
        or(
          eq(agents.phone, input.phone),
          digits.length >= 7
            ? sql`right(regexp_replace(coalesce(${agents.phone}, ''), '\\D', '', 'g'), ${Math.min(digits.length, 10)}) = ${digits.slice(-Math.min(digits.length, 10))}`
            : undefined
        )
      )
      .limit(20);

    const compatible = phoneRows.filter((row) => {
      if (input.name && row.name && !namesMatch(row.name, input.name)) return false;
      return true;
    });
    if (compatible.length === 1) return { agent: compatible[0], matchedBy: "phone" };
    if (compatible.length > 1) {
      // The same number on multiple agent rows is a team/shared line; use the
      // name to pick one, never guess between two real people.
      const byName = compatible.filter((row) => input.name && row.name && namesMatch(row.name, input.name));
      if (byName.length === 1) return { agent: byName[0], matchedBy: "phone" };
      throw new InstagramDmError(409, "Phone number matches multiple agents; include a handle or full name", {
        candidates: compatible.map((a) => ({ id: a.id, name: a.name, phone: a.phone })),
      });
    }
    if (phoneRows.length > 0) {
      throw new InstagramDmError(
        409,
        `Phone number belongs to another agent (${phoneRows[0].name ?? phoneRows[0].id}); refusing to duplicate or reassign it`,
        { candidates: phoneRows.map((a) => ({ id: a.id, name: a.name, phone: a.phone })) }
      );
    }
  }

  if (nameKey) {
    const lastToken = nameKey.split(" ").filter(Boolean).at(-1) ?? "";
    const nameRows = await db
      .select()
      .from(agents)
      .where(
        or(
          sql`trim(regexp_replace(regexp_replace(lower(coalesce(${agents.name}, '')), '[^a-z0-9]+', ' ', 'g'), ' +', ' ', 'g')) = ${nameKey}`,
          sql`position(${lastToken} in lower(coalesce(${agents.name}, ''))) > 0`
        )
      )
      .limit(100);

    const matching = nameRows.filter((row) => {
      if (!row.name || !namesMatch(row.name, input.name)) return false;
      if (!phonesMatch(row.phone, input.phone)) return false;
      if (input.brokerage && row.brokerage && !brokeragesMatch(row.brokerage, input.brokerage)) return false;
      return true;
    });

    if (matching.length === 1) return { agent: matching[0], matchedBy: "name_brokerage" };
    if (matching.length > 1) {
      // Prefer an exact normalized-name + brokerage match if that leaves one.
      const scored = matching
        .map((row) => ({
          row,
          score:
            (normalizedNameKey(row.name ?? "") === nameKey ? 2 : 0) +
            (input.brokerage && row.brokerage && brokeragesMatch(row.brokerage, input.brokerage) ? 1 : 0),
        }))
        .sort((a, b) => b.score - a.score);
      if (scored[0].score > scored[1].score) return { agent: scored[0].row, matchedBy: "name_brokerage" };
      throw new InstagramDmError(409, "Multiple agents match this name/brokerage; include a handle or phone", {
        candidates: matching.map((a) => ({ id: a.id, name: a.name, phone: a.phone, brokerage: a.brokerage })),
      });
    }
  }

  return null;
}

function messageSourceKey(
  agentId: string,
  msg: InstagramDmMessageInput,
  occurrence: number
): string {
  if (msg.externalId) return `instagram_dm:${agentId}:id:${msg.externalId}`;
  const basis = JSON.stringify([
    agentId,
    msg.direction,
    msg.atExplicit && msg.at ? msg.at.toISOString() : null,
    msg.text,
  ]);
  const digest = createHash("sha256").update(basis).digest("hex");
  return `instagram_dm:${agentId}:${digest}${occurrence > 1 ? `:${occurrence}` : ""}`;
}

/** Find-or-create the agent, attach the scrape note, and idempotently log messages. */
export async function logInstagramDm(input: InstagramDmInput): Promise<InstagramDmResult> {
  const warnings: string[] = [];
  let match = await findExistingAgent(input);
  let created = false;
  let matchedBy: InstagramDmResult["matchedBy"] = match?.matchedBy ?? "created";

  if (!match) {
    if (!input.name) {
      throw new InstagramDmError(
        400,
        "No existing agent matches that handle/phone; name is required to create a new profile"
      );
    }
    const note = applyFollowScrapeNote(null, input.handle).notes;
    const values: typeof agents.$inferInsert = {
      name: normalizeName(input.name),
      phone: input.phone,
      brokerage: input.brokerage,
      homeCity: input.market,
      instagramHandle: input.handle,
      relationshipStatus: input.relationshipStatus ?? "cold",
      notes: note,
    };
    const inserted = await db.insert(agents).values(values).onConflictDoNothing().returning();
    if (inserted[0]) {
      match = { agent: inserted[0], matchedBy: "created" };
      created = true;
      matchedBy = "created";
    } else {
      // A concurrent call created or claimed the same unique handle/phone.
      match = await findExistingAgent(input);
      if (!match) {
        throw new InstagramDmError(409, "Could not create agent; handle or phone is already in use");
      }
      matchedBy = match.matchedBy;
    }
  } else {
    matchedBy = match.matchedBy;
  }
  if (!match) throw new InstagramDmError(409, "Could not resolve the agent profile");

  const agent = match.agent;
  const fieldsFilled: string[] = [];
  const patch: Partial<typeof agents.$inferInsert> = {};

  if (input.handle && !agent.instagramHandle) {
    patch.instagramHandle = input.handle;
    fieldsFilled.push("instagramHandle");
  }
  if (input.name && !agent.name) {
    patch.name = normalizeName(input.name);
    fieldsFilled.push("name");
  }
  if (input.brokerage && !agent.brokerage?.trim()) {
    patch.brokerage = input.brokerage;
    fieldsFilled.push("brokerage");
  }
  if (input.phone && !agent.phone) {
    const [owner] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.phone, input.phone), ne(agents.id, agent.id)))
      .limit(1);
    if (owner) {
      warnings.push(`phone ${input.phone} is already on another agent; left blank on this profile`);
    } else {
      patch.phone = input.phone;
      fieldsFilled.push("phone");
    }
  }
  if (input.market && !agent.homeCity?.trim()) {
    patch.homeCity = input.market;
    fieldsFilled.push("homeCity");
  }

  const noteResult = applyFollowScrapeNote(agent.notes, input.handle ?? agent.instagramHandle ?? null);
  if (noteResult.added) {
    patch.notes = noteResult.notes;
    fieldsFilled.push("notes");
  }

  let updatedAgent = agent;
  if (Object.keys(patch).length > 0) {
    const [updated] = await db.update(agents).set(patch).where(eq(agents.id, agent.id)).returning();
    if (updated) updatedAgent = updated;
  }

  const logged: InstagramDmResult["logged"] = [];
  const skipped: InstagramDmResult["skipped"] = [];
  const occurrences = new Map<string, number>();
  let latestOutboundAt: Date | null = null;
  let latestInboundAt: Date | null = null;

  for (const msg of input.messages) {
    const baseKey = messageSourceKey(updatedAgent.id, { ...msg, externalId: msg.externalId ?? null }, 1);
    const count = (occurrences.get(baseKey) ?? 0) + 1;
    occurrences.set(baseKey, count);
    const sourceKey = count === 1 ? baseKey : `${baseKey}:${count}`;
    const occurredAt = msg.at ?? new Date();

    const inserted = await db
      .insert(agentInteractions)
      .values({
        agentId: updatedAgent.id,
        listingId: null,
        channel: INSTAGRAM_DM_CHANNEL,
        direction: msg.direction,
        outcome: null,
        note: msg.text,
        occurredAt,
        source: input.source,
        sourceKey,
      })
      .onConflictDoNothing({ target: agentInteractions.sourceKey })
      .returning({ id: agentInteractions.id });

    if (inserted[0]) {
      logged.push({ id: inserted[0].id, direction: msg.direction, occurredAt, text: msg.text });
      if (msg.direction === "outbound") {
        if (!latestOutboundAt || occurredAt > latestOutboundAt) latestOutboundAt = occurredAt;
      } else if (!latestInboundAt || occurredAt > latestInboundAt) {
        latestInboundAt = occurredAt;
      }
    } else {
      skipped.push({ direction: msg.direction, occurredAt, text: msg.text, reason: "duplicate" });
    }
  }

  if (latestOutboundAt) {
    await db
      .update(agents)
      .set({
        lastContactedAt: sql`greatest(coalesce(${agents.lastContactedAt}, ${latestOutboundAt}), ${latestOutboundAt})`,
      })
      .where(eq(agents.id, updatedAgent.id));
  }
  if (latestInboundAt) {
    // Same rule as other logged inbound interactions: a reply stamps the
    // latest prior send as answered (no-op when they have only IG history).
    await markLatestSendResponded(updatedAgent.id, latestInboundAt);
  }

  if (Object.keys(patch).length > 0 || latestOutboundAt) {
    const [fresh] = await db.select().from(agents).where(eq(agents.id, updatedAgent.id));
    if (fresh) updatedAgent = fresh;
  }

  return {
    ok: true,
    agent: updatedAgent,
    created,
    matchedBy,
    noteAdded: noteResult.added,
    fieldsFilled,
    logged,
    skipped,
    warnings,
  };
}
