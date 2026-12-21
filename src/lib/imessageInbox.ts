import { and, desc, eq, gte, inArray, isNotNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  imessageFiles,
  imessageLines,
  imessageMessages,
  imessageOutbox,
  listings,
  markets,
  messagePresets,
  messagePresetVariants,
  messageSends,
  replyRuns,
  type AgentRelationshipStatus,
  type ImessageLine,
} from "@/db/schema";
import { logInteraction, resolvePendingInteraction, startPendingInteraction } from "@/app/agents/interactionActions";
import { markSendReply } from "@/app/messaging/replyActions";
import { markLatestSendResponded, setAgentRelationshipStatus } from "@/lib/agentIdentity";
import { EMAIL_RE, normalizeEmail, normalizePhone } from "@/lib/normalize";
import { classifyReply, type ReplyClassification } from "@/lib/replyIntent";
import { toE164 } from "@/lib/phoneLineType";
import { notifyImessageReply } from "@/lib/push";
import { LUKAS_OWN_NUMBERS } from "@/lib/lukasPhones";
import { brokerageForAgent } from "@/lib/agentBrokerage";
import type { ThreadReplyTools } from "@/lib/inboxActions";
import { getThreadActivities, type ThreadActivity } from "@/lib/threadActivity";
import { partDelaysMs, splitLinkMessages } from "@/lib/template/messages";
import { partPicksForMessageSend } from "@/lib/template/parts";
import { warmIfStillCold } from "@/lib/autoReply/stop";
import { nextSegment } from "@/lib/autoReply/steps";
import type { RenderedCandidate, RenderedReplyStep } from "@/lib/autoReply/types";
import { PORTFOLIO_LINK_PLACEHOLDER } from "@/lib/messageTemplate";

export type { ThreadActivity };

/**
 * The server side of the iMessage bridges' inbox.
 *
 * Every Mac bridge reports what Messages sees (POST /api/bridge/v1/messages);
 * this module stores it, links it back to the outbox row that sent it, and
 * credits replies to the agent so the normal CRM history (relationships,
 * responded sends, the agent timeline) stays complete. The app's inbox
 * (src/app/api/app/v1/inbox/*) reads conversations and queues manual texts
 * from the same tables.
 *
 * Neon's HTTP driver has no interactive transactions, so the writes here are
 * a sequence of idempotent statements rather than one transaction: the
 * message row is the durable record (unique on Apple's guid), and everything
 * after it is best-effort bookkeeping a retry/re-send can repeat safely.
 */

/** What the bridge sends for one chat.db row. Validated by the route before it gets here. */
export interface BridgeIncomingMessage {
  guid: string;
  handle: string;
  direction: "in" | "out";
  body: string | null;
  service?: string | null;
  hasAttachments?: boolean;
  sentAt: string;
  deliveredAt?: string | null;
  error?: number;
}

/** A cold first reply the route should evaluate once the bridge has its ack. */
export interface PendingAutoReply {
  line: ImessageLine;
  agentId: string;
  handle: string;
  messageId: string;
  inboundAt: Date;
  relationshipBefore: AgentRelationshipStatus;
  /** For the "{name} replied" push when the burst stays unseen. */
  agentName: string | null;
  /** The newest bubble, shortened for that push's body. */
  preview: string;
}

export interface IngestBridgeResult {
  /** Every row accepted (new or re-sent). */
  stored: number;
  /** Rows this call inserted rather than updated. */
  inserted: number;
  /** Outbound rows matched to an outbox row of this line. */
  linkedOutbox: number;
  /** Unlinked outbound rows logged as a confirmed manual text. */
  loggedOutbound: number;
  /** Inbound rows that created (or joined) a reply interaction. */
  loggedInbound: number;
  /**
   * First replies to cold texts (lib/autoReply/trigger.ts). The route runs
   * these in next/server after() so the bridge's 10 s poll isn't held by two
   * Gemini calls; it's an internal field, not part of the bridge response.
   */
  autoReplies: PendingAutoReply[];
}

/** A bridge/manual-input problem the route should answer with a 4xx rather than a 500. */
export class InboxError extends Error {
  constructor(
    message: string,
    readonly status: number = 400
  ) {
    super(message);
    this.name = "InboxError";
  }
}

/** Phone → E.164, email → lowercase. Anything else is kept as the handle it came as. */
export function normalizeHandle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("@") || EMAIL_RE.test(trimmed)) return normalizeEmail(trimmed);
  // normalizePhone is the app's canonical "541-555-1234"; toE164 gives the
  // +1 form imessage_messages.handle stores.
  return toE164(normalizePhone(trimmed)) ?? normalizePhone(trimmed);
}

/** Last ten digits of a phone-ish string, or null. Matches agents.phone however it's formatted. */
function tenDigits(handle: string): string | null {
  const digits = handle.replace(/\D/g, "");
  const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return ten.length === 10 ? ten : null;
}

interface HandleAgent {
  id: string;
  name: string | null;
  brokerage: string | null;
  relationshipStatus: AgentRelationshipStatus;
  lastContactedAt: Date | null;
}

const AGENT_COLUMNS = {
  id: agents.id,
  name: agents.name,
  brokerage: agents.brokerage,
  relationshipStatus: agents.relationshipStatus,
  lastContactedAt: agents.lastContactedAt,
};

/**
 * The agents behind a batch of handles: exact (case-insensitive) email, else
 * the last ten digits of a phone. The same number can be on several rows — a
 * team line, or one person imported twice under different formatting — and the
 * one Lukas has actually contacted most recently is the one the conversation
 * belongs to.
 *
 * Two queries for the whole batch rather than one per handle: the bridge can
 * report 200 rows across many conversations in one poll.
 */
export async function findAgentsByHandle(handles: string[]): Promise<Map<string, HandleAgent | null>> {
  // Lukas's own numbers are never an agent (there's a "Lukas Hahn" agent row
  // with the 541 for testing): a text to or from them stays unmatched.
  const own = new Set(LUKAS_OWN_NUMBERS.map((p) => tenDigits(p)));
  const unique = [...new Set(handles.filter(Boolean))].filter((h) => h.includes("@") || !own.has(tenDigits(h)));
  const byHandle = new Map<string, HandleAgent | null>();
  if (unique.length === 0) return byHandle;

  const emails = unique.filter((handle) => handle.includes("@"));
  const phoneDigits = [
    ...new Set(
      unique
        .filter((handle) => !handle.includes("@"))
        .map((handle) => tenDigits(handle))
        .filter((digits): digits is string => !!digits)
    ),
  ];

  const [emailRows, phoneRows] = await Promise.all([
    emails.length
      ? db
          .select({ ...AGENT_COLUMNS, email: agents.email })
          .from(agents)
          .where(sql`lower(${agents.email}) in (${sql.join(emails.map((email) => sql`${email}`), sql`, `)})`)
          .orderBy(sql`${agents.lastContactedAt} desc nulls last`, desc(agents.createdAt))
      : [],
    phoneDigits.length
      ? db
          .select({ ...AGENT_COLUMNS, phone: agents.phone })
          .from(agents)
          .where(
            sql`right(regexp_replace(coalesce(${agents.phone}, ''), '\\D', '', 'g'), 10) in (${sql.join(phoneDigits.map((digits) => sql`${digits}`), sql`, `)})`
          )
          .orderBy(sql`${agents.lastContactedAt} desc nulls last`, desc(agents.createdAt))
      : [],
  ]);

  const emailAgent = new Map<string, HandleAgent>();
  for (const row of emailRows) {
    const email = row.email?.toLowerCase();
    if (email && !emailAgent.has(email)) emailAgent.set(email, row);
  }
  const phoneAgent = new Map<string, HandleAgent>();
  for (const row of phoneRows) {
    const digits = row.phone ? tenDigits(row.phone) : null;
    if (digits && !phoneAgent.has(digits)) phoneAgent.set(digits, row);
  }

  for (const handle of unique) {
    if (handle.includes("@")) {
      byHandle.set(handle, emailAgent.get(handle) ?? null);
    } else {
      const digits = tenDigits(handle);
      byHandle.set(handle, (digits ? phoneAgent.get(digits) : null) ?? null);
    }
  }
  return byHandle;
}

export async function findAgentForHandle(handle: string): Promise<HandleAgent | null> {
  if (!handle) return null;
  return (await findAgentsByHandle([handle])).get(handle) ?? null;
}

export type ConversationRoute =
  | { lineId: string; linePhone: string; handle: string }
  | { lineId: null };

/**
 * The bridge line a phone number already talks to LeadFinder from: if
 * imessage_messages has any message with that handle, a text to them has to go
 * out from that conversation's line (the iPhone compose sheet calls this
 * before opening Messages). Newest conversation wins when the number has been
 * on several lines. Lukas's own numbers never match, and neither does an email.
 *
 * One indexed-ish exact lookup on (handle), no bodies: cheap on Neon transfer.
 */
export async function conversationRouteForPhone(phone: string): Promise<ConversationRoute> {
  const normalized = normalizeHandle(phone ?? "");
  const digits = tenDigits(normalized);
  if (!normalized || normalized.includes("@") || !digits) return { lineId: null };
  const own = new Set(LUKAS_OWN_NUMBERS.map((p) => tenDigits(p)));
  if (own.has(digits)) return { lineId: null };

  const [row] = await db
    .select({
      lineId: imessageMessages.lineId,
      linePhone: imessageLines.phone,
      handle: imessageMessages.handle,
    })
    .from(imessageMessages)
    .innerJoin(imessageLines, eq(imessageLines.id, imessageMessages.lineId))
    .where(eq(imessageMessages.handle, normalized))
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
    .limit(1);
  if (!row) return { lineId: null };
  return { lineId: row.lineId, linePhone: row.linePhone, handle: row.handle };
}

function parseDate(value: string | null | undefined, what: string): Date | null {
  if (value == null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new InboxError(`${what} must be an ISO date`);
  return date;
}

interface NormalizedMessage {
  guid: string;
  handle: string;
  direction: "in" | "out";
  body: string | null;
  service: string | null;
  hasAttachments: boolean;
  sentAt: Date;
  deliveredAt: Date | null;
  error: number;
}

function normalizeMessage(message: BridgeIncomingMessage): NormalizedMessage {
  const guid = message.guid?.trim();
  if (!guid) throw new InboxError("guid is required");
  const handle = normalizeHandle(message.handle ?? "");
  if (!handle) throw new InboxError(`handle is required for ${guid}`);
  if (message.direction !== "in" && message.direction !== "out") {
    throw new InboxError(`direction must be "in" or "out" for ${guid}`);
  }
  const sentAt = parseDate(message.sentAt, "sentAt");
  if (!sentAt) throw new InboxError(`sentAt is required for ${guid}`);
  const deliveredAt = parseDate(message.deliveredAt, "deliveredAt");
  return {
    guid,
    handle,
    direction: message.direction,
    body: typeof message.body === "string" ? message.body : null,
    service: message.service?.trim() || null,
    hasAttachments: message.hasAttachments === true,
    sentAt,
    deliveredAt,
    error: Number.isFinite(message.error) ? Math.trunc(message.error as number) : 0,
  };
}

/** "(916) •••-4640" for a phone, "j***@example.com" for an email — a push title for a stranger. */
function maskedHandle(handle: string): string {
  if (handle.includes("@")) {
    const [local, domain] = handle.split("@");
    return `${local.slice(0, 1)}***@${domain}`;
  }
  const digits = handle.replace(/\D/g, "");
  if (digits.length < 4) return handle;
  const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (ten.length === 10) return `(${ten.slice(0, 3)}) •••-${ten.slice(-4)}`;
  return `…${digits.slice(-4)}`;
}

function pushBody(body: string | null, hasAttachments: boolean): string {
  const text = body?.trim();
  if (text) return text.slice(0, 120);
  return hasAttachments ? "Sent an attachment" : "(no text)";
}

/** The outbox rows a just-reported outbound text could belong to. */
const OUTBOX_LINK_WINDOW_MS = 30 * 60 * 1000;

/**
 * Why an unlinked outbound row is logged: Lukas typing in the 916 iPhone's
 * Messages app rather than through the inbox. It happened, so it is a real
 * outbound text interaction (which also stops the agent reading as
 * never-contacted); the app's own equivalent is logInteraction.
 */
async function logManualOutbound(agentId: string, body: string | null, at: Date, followUpFeed: string | null = null): Promise<void> {
  const text = body?.trim();
  const note = text ? `iMessage: ${text.slice(0, 500)}` : "iMessage (attachment)";
  if (followUpFeed) {
    // Sent from a Follow Up card through the inbox: book it exactly as the
    // card's sms: Text button does (startPendingInteraction records a cold
    // follow-up's send and credits the feed), confirmed at once since the
    // bridge has already seen it go out.
    const id = await startPendingInteraction({ agentId, channel: "text", followUpFeed });
    if (id) await resolvePendingInteraction(id, "sent", note);
    return;
  }
  await logInteraction({
    agentId,
    channel: "text",
    direction: "outbound",
    note,
    occurredAt: at,
  });
}

/**
 * Only messages from the last three days are logged or pushed. A Mac that was
 * offline (asleep in a backpack, off the hotspot) only receives a reply when
 * it reconnects, still dated when it was sent, so this has to cover a long
 * outage; anything older is a --backfill-days replay of history: stored for
 * the thread, but already on the agent's record.
 */
const LIVE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
function isLive(sentAt: Date): boolean {
  return Date.now() - sentAt.getTime() <= LIVE_WINDOW_MS;
}

/** A short marker that lets later bubbles join this burst's interaction instead of logging their own. */
function inboundNotePrefix(handle: string): string {
  return `iMessage ${handle}: `;
}

const BURST_WINDOW_MS = 10 * 60 * 1000;
/** The note an auto-declined burst gets (step 1 of the reply automation). */
const AUTO_DECLINED_PREFIX = "Auto-declined:";
/** Past clients keep their status whatever one reply says (same guard as replyActions.recordReply). */
const CLIENT_STATUSES: AgentRelationshipStatus[] = ["worked_once", "regular"];

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * What the joined burst says (lib/replyIntent.ts), and whether the agent
 * answered yes / gave an address / declined. The burst is every inbound body
 * since Lukas's last outbound text to the handle, capped at 24 hours, so a
 * three-bubble "sure" / "here's my email" / "thanks" reads as one reply.
 *
 * The result is stored on the newest inbound row of the burst; a later bubble
 * re-runs this and overwrites it, which is how the intent stays current.
 */
async function classifyInboundBurst(
  lineId: string,
  handle: string,
  at: Date
): Promise<{ text: string; classification: ReplyClassification }> {
  const [lastOutbound] = await db
    .select({ sentAt: imessageMessages.sentAt })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.handle, handle),
        eq(imessageMessages.direction, "out"),
        lte(imessageMessages.sentAt, at)
      )
    )
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
    .limit(1);

  // A day at most: an answer to a text from last week isn't the same burst.
  const dayAgo = at.getTime() - 24 * 60 * 60 * 1000;
  const windowStart = new Date(Math.max(dayAgo, lastOutbound?.sentAt.getTime() ?? dayAgo));

  const rows = await db
    .select({ id: imessageMessages.id, body: imessageMessages.body })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.handle, handle),
        eq(imessageMessages.direction, "in"),
        gte(imessageMessages.sentAt, windowStart),
        lte(imessageMessages.sentAt, at)
      )
    )
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id));

  const text = rows
    .map((row) => row.body?.trim())
    .filter((value): value is string => !!value)
    .reverse()
    .join("\n");
  const classification = classifyReply(text);
  return { text, classification };
}

/**
 * The interaction a bubble belongs to: the normal iMessage note, or an
 * auto-declined one. `declinedOnly` asks whether this burst was already
 * auto-declined, so a decline that lands after an earlier bubble was logged
 * normally is still recorded once.
 */
async function findBurstInteraction(agentId: string, handle: string, sentAt: Date, declinedOnly = false) {
  const windowStart = new Date(sentAt.getTime() - BURST_WINDOW_MS);
  const prefix = inboundNotePrefix(handle);
  const noteMatches = declinedOnly
    ? sql`left(coalesce(${agentInteractions.note}, ''), ${AUTO_DECLINED_PREFIX.length}) = ${AUTO_DECLINED_PREFIX}`
    : or(
        sql`left(coalesce(${agentInteractions.note}, ''), ${prefix.length}) = ${prefix}`,
        sql`left(coalesce(${agentInteractions.note}, ''), ${AUTO_DECLINED_PREFIX.length}) = ${AUTO_DECLINED_PREFIX}`
      );
  const [existing] = await db
    .select({ id: agentInteractions.id, note: agentInteractions.note })
    .from(agentInteractions)
    .where(
      and(
        eq(agentInteractions.agentId, agentId),
        eq(agentInteractions.channel, "text"),
        eq(agentInteractions.direction, "inbound"),
        gte(agentInteractions.occurredAt, windowStart),
        lte(agentInteractions.occurredAt, sentAt),
        noteMatches
      )
    )
    .orderBy(desc(agentInteractions.occurredAt))
    .limit(1);
  return existing ?? null;
}

async function appendToBurst(
  existing: { id: string; note: string | null },
  body: string | null,
  fallbackNote: string
): Promise<void> {
  if (!body) return;
  await db
    .update(agentInteractions)
    .set({ note: `${existing.note ?? fallbackNote}\n${body}`.slice(0, 4000) })
    .where(eq(agentInteractions.id, existing.id));
}

/** The send a bubble answers: the agent's latest send before it. */
async function latestSendBefore(agentId: string, at: Date) {
  const [send] = await db
    .select({ id: messageSends.id, listingId: messageSends.listingId })
    .from(messageSends)
    .where(and(eq(messageSends.agentId, agentId), lte(messageSends.sentAt, at)))
    .orderBy(desc(messageSends.sentAt))
    .limit(1);
  return send ?? null;
}

/**
 * One interaction per burst. A phone number's Messages app delivers a
 * multi-line reply as several rows; logging one inbound interaction per bubble
 * would turn one reply into five in the timeline. The first bubble within a
 * ten-minute window creates the interaction, and each later one appends its
 * body to that same note. The reply itself still marks the latest send
 * responded exactly as recordReply does in src/app/messaging/replyActions.ts,
 * and warms a cold/declined/ignored agent unless `warm` is false (an
 * approve/live market's flow owns the status there).
 */
async function recordInboundReply(
  lineId: string,
  message: NormalizedMessage,
  agent: HandleAgent,
  options: { warm?: boolean } = {}
): Promise<boolean> {
  const existing = await findBurstInteraction(agent.id, message.handle, message.sentAt);
  const prefix = inboundNotePrefix(message.handle);
  if (existing) {
    await appendToBurst(existing, message.body?.trim() ?? null, prefix);
    return false;
  }

  // Everything already stored for this handle in the same window, so a burst
  // that arrived over several bridge polls is still one interaction with all
  // its bubbles joined.
  const burst = await db
    .select({ body: imessageMessages.body })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.handle, message.handle),
        eq(imessageMessages.direction, "in"),
        gte(imessageMessages.sentAt, new Date(message.sentAt.getTime() - BURST_WINDOW_MS)),
        lte(imessageMessages.sentAt, message.sentAt)
      )
    )
    .orderBy(imessageMessages.sentAt);
  const joined = burst
    .map((row) => row.body?.trim())
    .filter((value): value is string => !!value)
    .join("\n");

  // recordReply credits the send the reply answers and carries its listing
  // onto the interaction, so the property the conversation was about moves to
  // "replied" too. The latest send before the bubble is that send.
  const send = await latestSendBefore(agent.id, message.sentAt);

  await db.insert(agentInteractions).values({
    agentId: agent.id,
    listingId: send?.listingId ?? null,
    channel: "text",
    direction: "inbound",
    note: `${prefix}${joined || "(no text)"}`.slice(0, 4000),
    occurredAt: message.sentAt,
    source: "app",
  });

  // Same two effects as recordReply: credit the latest unresponded send, and
  // treat a reply from a cold/declined/ignored agent as a warm conversation.
  await markLatestSendResponded(agent.id, message.sentAt);
  if (send?.listingId) {
    await db
      .update(listings)
      .set({ status: "replied", statusChangedAt: message.sentAt })
      .where(and(eq(listings.id, send.listingId), inArray(listings.status, ["new", "saved", "contacted"])));
  }
  if (
    options.warm !== false &&
    (agent.relationshipStatus === "cold" ||
      agent.relationshipStatus === "declined" ||
      agent.relationshipStatus === "ignored")
  ) {
    await setAgentRelationshipStatus(agent.id, "warm");
  }
  return true;
}

/** The fields both the inbox classifier and lib/autoReply/stop.ts provide. */
export interface AutoDeclineInput {
  agentId: string;
  agentName?: string | null;
  relationshipStatus: AgentRelationshipStatus;
  handle: string;
  sentAt: Date;
  body: string | null;
  /** The joined first-reply burst, for the "Auto-declined: …" note. */
  burstText: string;
}

/**
 * A reply classified decline/stop/hostile: mark the agent and their latest
 * send exactly as the app's "Declined" button does — markSendReply, so
 * worked_once/regular clients are not downgraded — but log the interaction as
 * "Auto-declined: <first 80 chars>" rather than a warmed-up conversation.
 *
 * Shared by the inbox's existing reply classifier and the auto-reply pipeline's
 * STOP path, so the two can't drift. Returns whether this call created the
 * interaction (false when an earlier bubble of the burst already did).
 */
export async function autoDeclineInboundReply(input: AutoDeclineInput): Promise<boolean> {
  const existing = await findBurstInteraction(input.agentId, input.handle, input.sentAt, true);
  if (existing) {
    await appendToBurst(existing, input.body?.trim() ?? null, AUTO_DECLINED_PREFIX);
    return false;
  }

  const note = `${AUTO_DECLINED_PREFIX} ${oneLine(input.burstText).slice(0, 80) || "(no text)"}`;
  const send = await latestSendBefore(input.agentId, input.sentAt);

  if (send) {
    const started = new Date();
    const result = await markSendReply(send.id, "declined");
    if (!result.error) {
      // markSendReply's own interaction is the one to keep; rename it to the
      // automated note and date it when the reply arrived, so the next bubble
      // of this burst joins it.
      const [logged] = await db
        .select({ id: agentInteractions.id })
        .from(agentInteractions)
        .where(
          and(
            eq(agentInteractions.agentId, input.agentId),
            eq(agentInteractions.channel, "text"),
            eq(agentInteractions.direction, "inbound"),
            eq(agentInteractions.note, "Replied: not interested."),
            gte(agentInteractions.occurredAt, started)
          )
        )
        .orderBy(desc(agentInteractions.occurredAt))
        .limit(1);
      if (logged) {
        await db
          .update(agentInteractions)
          .set({ note, occurredAt: input.sentAt })
          .where(eq(agentInteractions.id, logged.id));
      }
      return true;
    }
  }

  // No send to credit (or no agent on it): still record the decline.
  await db.insert(agentInteractions).values({
    agentId: input.agentId,
    listingId: send?.listingId ?? null,
    channel: "text",
    direction: "inbound",
    note,
    occurredAt: input.sentAt,
    source: "app",
  });
  await markLatestSendResponded(input.agentId, input.sentAt);
  if (!CLIENT_STATUSES.includes(input.relationshipStatus)) {
    await setAgentRelationshipStatus(input.agentId, "declined");
  }
  return true;
}

async function recordDeclinedReply(
  message: NormalizedMessage,
  agent: HandleAgent,
  burstText: string
): Promise<boolean> {
  return autoDeclineInboundReply({
    agentId: agent.id,
    agentName: agent.name,
    relationshipStatus: agent.relationshipStatus,
    handle: message.handle,
    sentAt: message.sentAt,
    body: message.body,
    burstText,
  });
}

/**
 * An agent who texts their email address back gets it saved when they have
 * none on file (2026-12-08). Never overwrites an address, and skips one that's
 * already another agent's (agents.email is unique). Returns whether it saved.
 */
export async function saveReplyEmail(agentId: string, email: string): Promise<boolean> {
  const address = email.trim().toLowerCase();
  if (!address.includes("@")) return false;
  try {
    const saved = await db
      .update(agents)
      .set({ email: address })
      .where(
        and(
          eq(agents.id, agentId),
          sql`(${agents.email} is null or ${agents.email} = '')`,
          sql`not exists (select 1 from agents other where lower(other.email) = ${address})`
        )
      )
      .returning({ id: agents.id });
    return saved.length > 0;
  } catch (err) {
    // A race with another write of the same address: leave it to Lukas.
    console.error("Saving reply email failed", agentId, err);
    return false;
  }
}

/**
 * Why a reply run is cancelled when the agent texts while it is going out.
 * The same sentence the bridge's interrupted result sets
 * (api/bridge/v1/result), so the two paths read the same in the inbox.
 */
export const INTERRUPTED_REPLY_FLAG =
  "Interrupted: the agent texted while the reply was going out";

/**
 * An inbound text from a handle cancels that line+handle's auto-reply outbox
 * rows the bridge hasn't claimed yet, and the runs they belong to. The bridge
 * stops a job it is already sending on its own (reporting interrupted); this
 * covers the parts still waiting in the queue, so a multi-step reply can never
 * go out after the agent said something new.
 *
 * Returns the run ids it cancelled (already-cancelled runs included in the
 * outbox rows' reply_run_id, for the caller's warm fallback).
 */
async function cancelInterruptedReplyFlow(lineId: string, handle: string): Promise<string[]> {
  const rows = await db
    .select({ id: imessageOutbox.id, replyRunId: imessageOutbox.replyRunId })
    .from(imessageOutbox)
    .where(
      and(
        eq(imessageOutbox.lineId, lineId),
        eq(imessageOutbox.recipientPhone, handle),
        eq(imessageOutbox.status, "pending"),
        isNotNull(imessageOutbox.replyRunId)
      )
    );
  if (rows.length === 0) return [];

  await db
    .update(imessageOutbox)
    .set({ status: "cancelled", error: INTERRUPTED_REPLY_FLAG })
    .where(inArray(imessageOutbox.id, rows.map((row) => row.id)));

  const runIds = [...new Set(rows.map((row) => row.replyRunId).filter((id): id is string => !!id))];
  if (runIds.length > 0) {
    await db
      .update(replyRuns)
      .set({ status: "cancelled", flagReason: INTERRUPTED_REPLY_FLAG, decidedAt: new Date() })
      // Any status but cancelled: dispatch may already have marked the run
      // "sent" when it queued the row, and a row that never left means the run
      // is interrupted, not sent.
      .where(and(inArray(replyRuns.id, runIds), ne(replyRuns.status, "cancelled")));
  }
  return runIds;
}

/**
 * Stores a batch of bridge-reported messages for one line.
 *
 * Upserts on Apple's guid (re-sends only refresh deliveredAt/error), links
 * outbound rows to the outbox row that produced them, and logs the messages
 * that happened outside the outbox: texts Lukas typed on the phone, and
 * inbound replies. Nothing here sends anything.
 */
/** Two Bluetooth copies of one incoming text are at most this far apart. */
const MAP_ECHO_MS = 3_000;

/**
 * The Bluetooth (MAP) bridge sometimes reports one incoming text twice, with
 * timestamps a second apart. Its guid hashes the timestamp, so both copies
 * were stored and the conversation showed (and line chat read) "I do / I do"
 * (2026-12-17). Drops an incoming map-in row whose handle and body match
 * another incoming row on the line — in this batch or already stored — within
 * MAP_ECHO_MS. A real double text that fast is rare enough to lose.
 */
async function dropMapEchoes(lineId: string, rows: NormalizedMessage[]): Promise<NormalizedMessage[]> {
  const isMapIn = (row: NormalizedMessage) => row.direction === "in" && row.guid.startsWith("map-in:");
  const candidates = rows.filter(isMapIn);
  if (candidates.length === 0) return rows;

  const times = candidates.map((row) => row.sentAt.getTime());
  const stored = await db
    .select({ guid: imessageMessages.guid, handle: imessageMessages.handle, body: imessageMessages.body, sentAt: imessageMessages.sentAt })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.direction, "in"),
        inArray(imessageMessages.handle, [...new Set(candidates.map((row) => row.handle))]),
        gte(imessageMessages.sentAt, new Date(Math.min(...times) - MAP_ECHO_MS)),
        lte(imessageMessages.sentAt, new Date(Math.max(...times) + MAP_ECHO_MS))
      )
    );

  const kept: { guid: string; handle: string; body: string | null; at: number }[] = stored.map((row) => ({
    guid: row.guid,
    handle: row.handle,
    body: row.body,
    at: row.sentAt.getTime(),
  }));
  const drop = new Set<string>();
  for (const row of [...candidates].sort((x, y) => x.sentAt.getTime() - y.sentAt.getTime())) {
    const at = row.sentAt.getTime();
    const echo = kept.some(
      (other) =>
        other.guid !== row.guid && other.handle === row.handle && (other.body ?? "") === (row.body ?? "") && Math.abs(other.at - at) <= MAP_ECHO_MS
    );
    if (echo) drop.add(row.guid);
    else kept.push({ guid: row.guid, handle: row.handle, body: row.body, at });
  }
  return drop.size ? rows.filter((row) => !drop.has(row.guid)) : rows;
}

export async function ingestBridgeMessages(
  line: ImessageLine,
  messages: BridgeIncomingMessage[]
): Promise<IngestBridgeResult> {
  // Apple can repeat a row in one poll; the last copy is the freshest.
  const byGuid = new Map<string, NormalizedMessage>();
  for (const message of messages) {
    const normalized = normalizeMessage(message);
    byGuid.set(normalized.guid, normalized);
  }
  const rows = await dropMapEchoes(line.id, [...byGuid.values()]);
  if (rows.length === 0) {
    return { stored: 0, inserted: 0, linkedOutbox: 0, loggedOutbound: 0, loggedInbound: 0, autoReplies: [] };
  }

  const existingRows = await db
    .select({ guid: imessageMessages.guid })
    .from(imessageMessages)
    .where(inArray(imessageMessages.guid, rows.map((row) => row.guid)));
  const alreadyStored = new Set(existingRows.map((row) => row.guid));

  const agentByHandle = await findAgentsByHandle([...new Set(rows.map((row) => row.handle))]);

  const written = await db
    .insert(imessageMessages)
    .values(
      rows.map((row) => ({
        lineId: line.id,
        guid: row.guid,
        handle: row.handle,
        agentId: agentByHandle.get(row.handle)?.id ?? null,
        direction: row.direction,
        body: row.body,
        service: row.service,
        hasAttachments: row.hasAttachments,
        sentAt: row.sentAt,
        deliveredAt: row.deliveredAt,
        error: row.error,
      }))
    )
    // A re-sent row can carry a later delivery timestamp or an error that
    // wasn't there before. Everything else about it is immutable.
    .onConflictDoUpdate({
      target: imessageMessages.guid,
      set: { deliveredAt: sql`excluded.delivered_at`, error: sql`excluded.error` },
    })
    .returning({ id: imessageMessages.id, guid: imessageMessages.guid });
  const idByGuid = new Map(written.map((row) => [row.guid, row.id]));

  let linkedOutbox = 0;
  let loggedOutbound = 0;
  let loggedInbound = 0;
  const autoReplies: PendingAutoReply[] = [];

  // --- Outbound: link what an outbox row sent, log what Lukas typed himself ---
  const outbound = rows.filter((row) => row.direction === "out");
  if (outbound.length > 0) {
    const cutoff = new Date(Date.now() - OUTBOX_LINK_WINDOW_MS);
    const candidates = await db
      .select({
        id: imessageOutbox.id,
        kind: imessageOutbox.kind,
        recipientPhone: imessageOutbox.recipientPhone,
        parts: imessageOutbox.parts,
        agentId: imessageOutbox.agentId,
        listingId: imessageOutbox.listingId,
        presetId: imessageOutbox.presetId,
        variantId: imessageOutbox.variantId,
        automationRunId: imessageOutbox.automationRunId,
        messageSendId: imessageOutbox.messageSendId,
        afterSend: imessageOutbox.afterSend,
        callerRecords: imessageOutbox.callerRecords,
        followUpFeed: imessageOutbox.followUpFeed,
      })
      .from(imessageOutbox)
      .where(
        and(
          eq(imessageOutbox.lineId, line.id),
          // Failed rows are candidates too: their undelivered iMessage/SMS
          // bubble must link back to the attempt instead of looking like a
          // text Lukas typed himself.
          inArray(imessageOutbox.status, ["sending", "sent", "failed"]),
          gte(imessageOutbox.createdAt, cutoff)
        )
      )
      .orderBy(desc(imessageOutbox.createdAt));

    const links = new Map<string, { messageIds: string[]; agentId: string | null }>();
    const manualLog: {
      message: NormalizedMessage;
      agentId: string;
      followUpFeed?: string | null;
      automation?: {
        outboxId: string;
        presetId: string | null;
        variantId: string | null;
        listingId: string | null;
        body: string;
        followUpFeed: string | null;
      };
    }[] = [];

    const loggedOutbox = new Set<string>();
    for (const message of outbound) {
      const messageId = idByGuid.get(message.guid);
      if (!messageId) continue;
      const body = message.body?.trim();
      const matched = body
        ? candidates.find(
            (row) =>
              normalizeHandle(row.recipientPhone) === message.handle &&
              row.parts.some((part) => part === message.body || part.trim() === body)
          )
        : undefined;
      if (matched) {
        const link = links.get(matched.id) ?? { messageIds: [], agentId: matched.agentId };
        link.messageIds.push(messageId);
        links.set(matched.id, link);
        // A linked auto_cold row is worker A's confirmed send
        // (lib/autoOutreach/record.ts); a linked manual row is ours, because
        // nothing else records a text queued from the inbox.
        const agentId = matched.agentId ?? agentByHandle.get(message.handle)?.id ?? null;
        // Already booked elsewhere: a quick action's after_send (on the
        // bridge's result) or the iPhone compose sheet's caller. Otherwise one
        // interaction per outbox row, however many bubbles it went out as.
        const bookedElsewhere = matched.afterSend != null || matched.callerRecords;
        if (
          matched.kind !== "auto_cold" &&
          !bookedElsewhere &&
          !matched.messageSendId &&
          !loggedOutbox.has(matched.id) &&
          agentId &&
          !alreadyStored.has(message.guid) &&
          message.error === 0 &&
          isLive(message.sentAt)
        ) {
          loggedOutbox.add(matched.id);
          if (matched.automationRunId) {
            // An automation send is booked here, once: an outbound interaction
            // crediting its Follow Up feed + one message_sends row for the last
            // template's preset/variant. It never logs an inbound reply.
            manualLog.push({
              message,
              agentId,
              automation: {
                outboxId: matched.id,
                presetId: matched.presetId,
                variantId: matched.variantId,
                listingId: matched.listingId,
                body: matched.parts.join("\n\n"),
                followUpFeed: matched.followUpFeed,
              },
            });
          } else {
            manualLog.push({ message, agentId, followUpFeed: matched.followUpFeed });
          }
        }
      } else {
        const agentId = agentByHandle.get(message.handle)?.id ?? null;
        // A bubble Messages rejected (error 22, sms code 4) never reached
        // anyone, so it must not stamp the agent as contacted. The retry rule
        // (lib/autoOutreach/retry.ts) needs the lead to still look untouched.
        if (agentId && message.error === 0 && !alreadyStored.has(message.guid) && isLive(message.sentAt)) {
          manualLog.push({ message, agentId });
        }
      }
    }

    for (const [outboxId, link] of links) {
      await db
        .update(imessageMessages)
        .set({
          outboxId,
          // An outbox row knows its agent even when the number doesn't match
          // the agents table as stored; use it for the message too.
          ...(link.agentId ? { agentId: link.agentId } : {}),
        })
        .where(inArray(imessageMessages.id, link.messageIds));
    }
    linkedOutbox = [...links.values()].reduce((sum, link) => sum + link.messageIds.length, 0);

    // A row linked to an auto_cold outbox is worker A's bookkeeping
    // (lib/autoOutreach/record.ts). Everything else is a text Lukas wrote —
    // from the inbox or by hand on the line's iPhone — which nobody else
    // would ever record.
    const automationEntries = manualLog.filter((entry) => entry.automation);
    const automationPresetIds = [
      ...new Set(
        automationEntries
          .map((entry) => entry.automation?.presetId)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      ),
    ];
    const automationPresets = new Map<string, { name: string; type: (typeof messagePresets.$inferSelect)["type"] }>();
    if (automationPresetIds.length > 0) {
      const rows = await db
        .select({ id: messagePresets.id, name: messagePresets.name, type: messagePresets.type })
        .from(messagePresets)
        .where(inArray(messagePresets.id, automationPresetIds));
      for (const row of rows) automationPresets.set(row.id, { name: row.name, type: row.type });
    }

    for (const entry of manualLog) {
      try {
        if (entry.automation) {
          const auto = entry.automation;
          const preset = auto.presetId ? automationPresets.get(auto.presetId) : undefined;
          let sendId: string | null = null;
          if (auto.presetId && auto.variantId && preset) {
            const partPicks = await partPicksForMessageSend({
              presetId: auto.presetId,
              variantId: auto.variantId,
              agentId: entry.agentId,
              phone: entry.message.handle,
            });
            const [sent] = await db
              .insert(messageSends)
              .values({
                listingId: auto.listingId,
                agentId: entry.agentId,
                presetId: auto.presetId,
                variantId: auto.variantId,
                type: preset.type,
                channel: "sms",
                sentAt: entry.message.sentAt,
                body: auto.body || entry.message.body,
                recipientName: agentByHandle.get(entry.message.handle)?.name ?? null,
                partPicks,
              })
              .returning({ id: messageSends.id });
            sendId = sent?.id ?? null;
            if (sendId) {
              await db
                .update(imessageOutbox)
                .set({ messageSendId: sendId })
                .where(eq(imessageOutbox.id, auto.outboxId));
            }
          } else {
            console.error("iMessage automation send: preset/variant gone, send not logged in message_sends", auto.outboxId);
          }

          const note = `Sent "${preset?.name ?? "automation message"}".`;
          if (sendId) {
            const interactionId = await startPendingInteraction({
              agentId: entry.agentId,
              listingId: auto.listingId,
              channel: "text",
              messageSendId: sendId,
              followUpFeed: auto.followUpFeed,
            });
            if (interactionId) await resolvePendingInteraction(interactionId, "sent", note);
          } else {
            // No message_sends row to attach (the preset was deleted); still
            // record the one outbound interaction with its feed credit.
            await db.insert(agentInteractions).values({
              agentId: entry.agentId,
              listingId: auto.listingId,
              channel: "text",
              direction: "outbound",
              outcome: "sent",
              occurredAt: entry.message.sentAt,
              followUpFeed: auto.followUpFeed?.slice(0, 40) ?? null,
              note,
              source: "app",
            });
            await db
              .update(agents)
              .set({ lastContactedAt: entry.message.sentAt })
              .where(eq(agents.id, entry.agentId));
          }
        } else {
          await logManualOutbound(entry.agentId, entry.message.body, entry.message.sentAt, entry.followUpFeed ?? null);
        }
        loggedOutbound++;
      } catch (err) {
        console.error("iMessage outbound log failed", line.id, entry.message.guid, err);
      }
    }
  }

  // --- Inbound: one interaction per burst, one push per burst ---
  const inboundNew = rows
    .filter((row) => row.direction === "in" && !alreadyStored.has(row.guid) && isLive(row.sentAt))
    .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
  const inboxUrl = (handle: string) => `/inbox?line=${line.id}&h=${encodeURIComponent(handle)}`;

  // The market's auto_reply_mode decides who owns a cold agent's status. In
  // approve/live the flow does — its `set_status` steps, else the warm
  // fallback — so ingest must not warm or auto-decline the reply. off/shadow
  // keep the old behavior exactly.
  const [marketMode] = line.marketKey
    ? await db
        .select({ mode: markets.autoReplyMode })
        .from(markets)
        .where(eq(markets.key, line.marketKey))
    : [];
  const flowOwnsStatus = marketMode?.mode === "approve" || marketMode?.mode === "live";
  /** Can the auto-reply pipeline decide whether this burst needs a push? */
  const pipelineMode =
    marketMode?.mode === "shadow" || marketMode?.mode === "approve" || marketMode?.mode === "live";

  // Group this poll's new bubbles by conversation: a burst arriving over
  // several rows is logged once, pushed once, and — when the pipeline answers
  // it — never pushed per bubble before that answer is known.
  const byConversation = new Map<string, NormalizedMessage[]>();
  for (const message of inboundNew) {
    const key = conversationKey(line.id, message.handle);
    const list = byConversation.get(key) ?? [];
    list.push(message);
    byConversation.set(key, list);
  }

  for (const bubbles of byConversation.values()) {
    const handle = bubbles[0].handle;
    const agent = agentByHandle.get(handle);
    const newestBubble = bubbles[bubbles.length - 1];

    // Any reply ends every active automation run for this conversation and
    // cancels its pending outbox rows. Best-effort: a failure here must never
    // break ingest of the message itself.
    try {
      const { endRunsOnInbound } = await import("@/lib/automations/runtime");
      await endRunsOnInbound(line.id, handle);
    } catch (err) {
      console.error("iMessage automation run end failed", line.id, handle, err);
    }

    if (agent) {
      // The agent texted again while a reply was queued: cancel the rest and
      // the run it belongs to, then fall back to warm (the flow never set a
      // status). stop.ts re-reads the status first, so a decline/step wins.
      try {
        const cancelledRuns = await cancelInterruptedReplyFlow(line.id, handle);
        if (cancelledRuns.length > 0) await warmIfStillCold(agent.id);
      } catch (err) {
        console.error("iMessage reply-flow cancel failed", line.id, handle, err);
      }

      for (const message of bubbles) {
        try {
          // What the whole burst says (not just this bubble) decides the
          // bookkeeping: a decline is auto-recorded; the auto-reply pipeline
          // reads a cold first reply and (in shadow/approve/live) records a run.
          const burst = await classifyInboundBurst(line.id, message.handle, message.sentAt);
          if (burst.classification.email) await saveReplyEmail(agent.id, burst.classification.email);
          // Auto-decline only answers to cold outreach: the rules were fitted
          // on first replies, and inside a live conversation "I'm good with
          // that price" would read as a decline. A warm agent's "no" is
          // Lukas's call. In approve/live the flow decides (stop → decline, or
          // a rule's reply), so ingest leaves the status alone.
          const coldReply = agent.relationshipStatus === "cold" || agent.relationshipStatus === "ignored";
          const logged =
            burst.classification.intent === "decline" && coldReply && !flowOwnsStatus
              ? await recordDeclinedReply(message, agent, burst.text)
              : await recordInboundReply(line.id, message, agent, {
                  // Approve/live: a cold/ignored agent's reply is warmed only
                  // by the flow (a set_status step, else the same fallback).
                  warm: !flowOwnsStatus || !coldReply,
                });
          if (logged) loggedInbound++;
        } catch (err) {
          console.error("iMessage reply log failed", line.id, message.guid, err);
        }
      }
    }

    // Only the newest bubble of a cold reply is evaluated (lib/autoReply/
    // trigger.ts), and only where a mode can answer. Everything else pushes
    // now, exactly as before; the evaluated burst's push is decided after the
    // run (the route calls pushReplyIfUnseen → one "{name} replied").
    const newestId = idByGuid.get(newestBubble.guid);
    const coldForPush =
      !!agent && (agent.relationshipStatus === "cold" || agent.relationshipStatus === "ignored");
    if (agent && newestId && coldForPush && pipelineMode) {
      autoReplies.push({
        line,
        agentId: agent.id,
        handle,
        messageId: newestId,
        inboundAt: newestBubble.sentAt,
        relationshipBefore: agent.relationshipStatus,
        agentName: agent.name,
        preview: pushBody(newestBubble.body, newestBubble.hasAttachments),
      });
    } else if (agent?.relationshipStatus !== "declined") {
      // Declined agents' later texts stay dot-only in the inbox: no push.
      for (const message of bubbles) {
        try {
          await notifyImessageReply(
            agent?.name || maskedHandle(message.handle),
            pushBody(message.body, message.hasAttachments),
            inboxUrl(message.handle)
          );
        } catch (err) {
          // A missing VAPID key or a dead subscription must not fail the
          // ingest: the message is already stored and the bridge would only
          // resend it.
          console.error("iMessage reply push failed", line.id, message.guid, err);
        }
      }
    }
  }

  return {
    stored: rows.length,
    inserted: rows.length - alreadyStored.size,
    linkedOutbox,
    loggedOutbound,
    loggedInbound,
    autoReplies,
  };
}

/** True when the conversation still has unseen inbound up to `through` (needs attention). */
export async function hasUnseenInboundThrough(lineId: string, handle: string, through: Date): Promise<boolean> {
  const normalized = normalizeHandle(handle);
  if (!normalized) return false;
  const result = await db.execute<{ n: number }>(sql`
    select count(*)::int as n
      from imessage_messages
     where line_id = ${lineId}
       and handle = ${normalized}
       and direction = 'in'
       and seen_at is null
       and sent_at <= ${through.toISOString()}::timestamptz
  `);
  return Number(result.rows[0]?.n ?? 0) > 0;
}

/**
 * The "{name} replied" push for a burst the auto-reply pipeline didn't fully
 * handle (see "Needs attention" in docs/AGENT-GUIDE.md). Pushed at most once
 * per evaluated burst, and only while its messages are still unseen — a run
 * that went out in the meantime marked them seen, so it never pushes for a
 * conversation that no longer needs Lukas. Returns whether it pushed.
 */
export async function pushReplyIfUnseen(pending: PendingAutoReply): Promise<boolean> {
  // Texts from declined agents never push (the dot still shows in-app).
  const [agentRow] = await db
    .select({ relationshipStatus: agents.relationshipStatus })
    .from(agents)
    .where(eq(agents.id, pending.agentId));
  if (agentRow?.relationshipStatus === "declined") return false;
  if (!(await hasUnseenInboundThrough(pending.line.id, pending.handle, pending.inboundAt))) return false;
  await notifyImessageReply(
    pending.agentName || maskedHandle(pending.handle),
    pending.preview,
    `/inbox?line=${pending.line.id}&h=${encodeURIComponent(pending.handle)}`
  );
  return true;
}

// ── Inbox reads and manual texts ────────────────────────────────────────────

export interface ColdConversation {
  /** Present so a cold row can open its thread even when /inbox isn't line-filtered. */
  lineId: string;
  linePhone: string;
  handle: string;
  agentId: string | null;
  agentName: string | null;
  /** The linked agent's relationship status, for the inbox badge. */
  relationshipStatus: AgentRelationshipStatus | null;
  /** The newest message either way (named for when this list was only texts nobody answered). */
  lastSentAt: Date;
  /** First 80 characters of the last message. */
  lastBody: string | null;
  /** They answered at some point: a declined agent's conversation, filed here with the cold ones. */
  replied: boolean;
  /** Unread inbound bubbles (only ever non-zero on a declined conversation). */
  unread: number;
}

export interface InboxConversation {
  lineId: string;
  linePhone: string;
  handle: string;
  agentId: string | null;
  agentName: string | null;
  /** The linked agent's relationship status, for the inbox badge. */
  relationshipStatus: AgentRelationshipStatus | null;
  lastAt: Date;
  /** First 80 characters of the last message. */
  lastBody: string | null;
  lastDirection: string;
  unread: number;
}

export interface InboxConversations {
  /**
   * "Cold & declined agents": every texted-but-never-replied conversation, plus
   * conversations whose agent is declined (since 2026-12-08, so a "no thanks"
   * drops out of the main list once it's recorded).
   */
  cold: {
    /** Every such conversation, not just the recent 50. */
    count: number;
    recent: ColdConversation[];
  };
  /**
   * "Other chats" (since 2026-12-17): conversations with no linked agent —
   * friends, warm-up numbers, Lukas's own lines texting themselves. Filed
   * beneath Cold & declined so they stay out of the agent inbox. A
   * conversation's agent link is the stored messages.agent_id (set at ingest
   * from the handle's agent match, own numbers excluded), so a chat whose
   * number matches an agent only live still counts as agent here only once a
   * message carries the link.
   */
  other: InboxConversation[];
  conversations: InboxConversation[];
}

interface LatestRow {
  line_id: string;
  phone: string;
  handle: string;
  sent_at: string | Date;
  last_body: string | null;
  direction: string;
}

interface CountRow {
  line_id: string;
  handle: string;
  inbound_count: number | string;
  unread: number | string;
  agent_id: string | null;
  agent_name: string | null;
  relationship_status: AgentRelationshipStatus | null;
}

function toDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

function conversationKey(lineId: string, handle: string): string {
  return `${lineId}\u0000${handle}`;
}

/**
 * The inbox's three lists, in three aggregate queries rather than one row per
 * message: a conversation is (line, handle); "other" is one with no linked
 * agent (see InboxConversations.other); of the agent conversations, "cold" is
 * one with no inbound message at all or whose agent is declined, and
 * everything else with a reply is a conversation. Body text is
 * cut to 80 characters in SQL and only the latest row per conversation is
 * fetched, so this never pulls a whole message history into memory.
 */
export async function listConversations(options: { lineId?: string } = {}): Promise<InboxConversations> {
  const lineFilter = options.lineId ? sql`where m.line_id = ${options.lineId}` : sql``;

  const [latestResult, countResult] = await Promise.all([
    db.execute(sql`
      select distinct on (m.line_id, m.handle)
        m.line_id,
        l.phone,
        m.handle,
        m.sent_at,
        case when m.body is null or m.body = '' then null else left(m.body, 80) end as last_body,
        m.direction
      from imessage_messages m
      join imessage_lines l on l.id = m.line_id
      ${lineFilter}
      order by m.line_id, m.handle, m.sent_at desc, m.id desc
    `),
    db.execute(sql`
      select
        c.line_id,
        c.handle,
        c.inbound_count,
        c.unread,
        c.agent_id,
        a.name as agent_name,
        a.relationship_status
      from (
        select
          m.line_id,
          m.handle,
          count(*) filter (where m.direction = 'in')::int as inbound_count,
          count(*) filter (where m.direction = 'in' and m.seen_at is null)::int as unread,
          (array_agg(m.agent_id order by m.sent_at desc) filter (where m.agent_id is not null))[1] as agent_id
        from imessage_messages m
        ${lineFilter}
        group by m.line_id, m.handle
      ) c
      left join agents a on a.id = c.agent_id
    `),
  ]);

  const latestByKey = new Map(
    (latestResult.rows as unknown as LatestRow[]).map((row) => [conversationKey(row.line_id, row.handle), row] as const)
  );

  const cold: ColdConversation[] = [];
  const other: InboxConversation[] = [];
  const conversations: InboxConversation[] = [];

  for (const row of countResult.rows as unknown as CountRow[]) {
    const latest = latestByKey.get(conversationKey(row.line_id, row.handle));
    if (!latest) continue;
    const lastAt = toDate(latest.sent_at);
    const inboundCount = Number(row.inbound_count);

    // No linked agent: a non-agent chat (friend, warm-up number, own lines).
    // Checked first so outbound-only personal chats don't land in Cold either.
    if (!row.agent_id) {
      other.push({
        lineId: row.line_id,
        linePhone: latest.phone,
        handle: row.handle,
        agentId: null,
        agentName: null,
        relationshipStatus: null,
        lastAt,
        lastBody: latest.last_body,
        lastDirection: latest.direction,
        unread: Number(row.unread),
      });
      continue;
    }

    if (inboundCount === 0 || row.relationship_status === "declined") {
      cold.push({
        lineId: row.line_id,
        linePhone: latest.phone,
        handle: row.handle,
        agentId: row.agent_id,
        agentName: row.agent_name,
        relationshipStatus: row.relationship_status,
        lastSentAt: lastAt,
        lastBody: latest.last_body,
        replied: inboundCount > 0,
        unread: Number(row.unread),
      });
      continue;
    }

    conversations.push({
      lineId: row.line_id,
      linePhone: latest.phone,
      handle: row.handle,
      agentId: row.agent_id,
      agentName: row.agent_name,
      relationshipStatus: row.relationship_status,
      lastAt,
      lastBody: latest.last_body,
      lastDirection: latest.direction,
      unread: Number(row.unread),
    });
  }

  cold.sort((a, b) => b.lastSentAt.getTime() - a.lastSentAt.getTime());
  other.sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime());
  conversations.sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime());

  return {
    cold: { count: cold.length, recent: cold.slice(0, 50) },
    other,
    conversations,
  };
}

export interface ThreadBubble {
  id: string;
  direction: "in" | "out";
  body: string | null;
  sentAt: Date;
  deliveredAt: Date | null;
  /** chat.db's error code on a stored row; 0 on a pending outbox bubble. */
  error: number;
  hasAttachments: boolean;
  pending: boolean;
  /** Outbox status for a pending bubble: pending | sending | failed. */
  status?: string;
  /** The outbox row's error text when a pending bubble failed. */
  sendError?: string | null;
  /**
   * Who sent an outbound bubble: the automation (with its template and
   * variant) or Lukas from the inbox. Absent for texts typed on the line's
   * iPhone and for inbound bubbles.
   */
  sentBy?: { kind: "auto" | "inbox"; template: string | null; variant: string | null };
}

export interface ThreadAgent {
  id: string;
  name: string | null;
  /** On file, for prefilling an email quick action's address. */
  email: string | null;
  brokerage: string | null;
  relationshipStatus: AgentRelationshipStatus;
}

/** One text (or one email's subject) that is still to go out, with its instant. */
export interface PendingThreadPart {
  /** The part as it will arrive; a portfolio link sentinel reads "your portfolio link". */
  text: string;
  /** ISO-8601, the exact scheduled send instant for this part. */
  sendAt: string;
  /** True for an email step, where `text` holds the subject line. */
  email?: boolean;
}

/**
 * A message the thread hasn't seen yet: one scheduled auto-reply segment, or
 * one queued outbox row. Its parts go out in order, each at its own `sendAt`.
 */
export interface PendingThreadMessage {
  /** The reply run's id, or the outbox row's id. */
  id: string;
  parts: PendingThreadPart[];
}

export interface InboxThread {
  lineId: string;
  linePhone: string;
  handle: string;
  messages: ThreadBubble[];
  /**
   * Tracked things the agent did outside the texts (opened a portfolio link,
   * saved the contact, opened a gallery), oldest → newest, for the centered
   * notes between bubbles. Same timespan as `messages`.
   */
  activities: ThreadActivity[];
  agent: ThreadAgent | null;
  /**
   * The reply automation's view of this conversation: the latest send's quick
   * actions, and what the newest inbound bubble suggests doing (lib/inboxActions.ts).
   */
  replyTools: ThreadReplyTools;
  /**
   * Scheduled-but-not-yet-sent template messages, oldest send first: the
   * scheduled reply run's current segment and the outbox rows still waiting on
   * the bridge, with the exact instant each part goes out. Empty when nothing
   * is queued.
   */
  pending: PendingThreadMessage[];
}

/**
 * What a stored candidate's text part reads, mirroring lib/autoReply/dispatch.ts
 * stepParts: the rendered `parts` when present, else the older `text` split on
 * blank lines (a pre-multi-message run's body and second text).
 */
function candidateTextParts(step: Extract<RenderedReplyStep, { type: "text" }>): string[] {
  const parts = (step as { parts?: unknown }).parts;
  if (Array.isArray(parts)) {
    const clean = parts.filter((part): part is string => typeof part === "string" && !!part.trim());
    if (clean.length > 0) return clean;
  }
  return step.text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** dispatch.ts parseCandidates, narrowed to what this file needs. */
function candidateList(value: unknown): RenderedCandidate[] {
  if (Array.isArray(value)) return value as RenderedCandidate[];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as RenderedCandidate[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** The sentinel never reaches an agent, so a countdown shows what it stands for. */
function pendingDisplayText(text: string): string {
  return text.split(PORTFOLIO_LINK_PLACEHOLDER).join("your portfolio link");
}

/**
 * A stable stand-in for Math.random while estimating part delays. The bridge's
 * real jitter is decided at send time, but a countdown that moved ±20% on every
 * poll (2.5–10 s) would look broken, so the same seed always gives the same
 * numbers. Shaped exactly like partDelaysMs's `random` option.
 */
function stableRandom(seed: string): () => number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  let state = hash >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Each part's send instant: the base plus the pauses of everything before it. */
function partSendAts(texts: string[], base: Date, delays: number[]): string[] {
  let elapsed = 0;
  return texts.map((_, index) => {
    elapsed += Math.max(0, Math.trunc(delays[index] ?? 0));
    return new Date(base.getTime() + elapsed).toISOString();
  });
}

/**
 * The thread's not-yet-sent template messages, in send order (lib/imessageInbox
 * getThread). Two sources:
 *
 * 1. The newest `scheduled` reply run's current segment — the steps from its
 *    cursor up to the next wait, since the run parks at a wait and only then
 *    (with fresh jitter) does it know when the rest goes out. The clock starts
 *    at `scheduledFor` and steps queue sequentially, exactly like dispatch.ts.
 * 2. Cold outbox rows the bridge hasn't claimed yet (`pending`, and `sending`
 *    ones already on a bridge). Manual rows are excluded: getThread already
 *    renders those as pending bubbles in `messages[]`, and showing them here
 *    too duplicates the same text. Rows a run already shows are skipped.
 */
async function pendingThreadMessages(
  lineId: string,
  handle: string,
  lineNextSendAt: Date | null
): Promise<PendingThreadMessage[]> {
  const [runRows, outboxRows] = await Promise.all([
    db
      .select({
        id: replyRuns.id,
        candidates: replyRuns.candidates,
        chosenIndex: replyRuns.chosenIndex,
        nextStep: replyRuns.nextStep,
        scheduledFor: replyRuns.scheduledFor,
        createdAt: replyRuns.createdAt,
      })
      .from(replyRuns)
      .where(and(eq(replyRuns.lineId, lineId), eq(replyRuns.handle, handle), eq(replyRuns.status, "scheduled")))
      .orderBy(desc(replyRuns.createdAt))
      .limit(1),
    db
      .select({
        id: imessageOutbox.id,
        parts: imessageOutbox.parts,
        partDelaysMs: imessageOutbox.partDelaysMs,
        status: imessageOutbox.status,
        createdAt: imessageOutbox.createdAt,
        claimedAt: imessageOutbox.claimedAt,
        replyRunId: imessageOutbox.replyRunId,
      })
      .from(imessageOutbox)
      .where(
        and(
          eq(imessageOutbox.lineId, lineId),
          eq(imessageOutbox.recipientPhone, handle),
          // Manual rows render as pending bubbles in `messages[]` below;
          // listing them here too would show the same text twice.
          eq(imessageOutbox.kind, "auto_cold"),
          inArray(imessageOutbox.status, ["pending", "sending"]),
          // A row that already produced a message shows as that bubble instead.
          sql`not exists (select 1 from imessage_messages m where m.outbox_id = ${imessageOutbox.id})`
        )
      )
      .orderBy(imessageOutbox.createdAt),
  ]);

  const messages: PendingThreadMessage[] = [];
  const runIds = new Set<string>();

  const run = runRows[0];
  if (run) {
    const candidates = candidateList(run.candidates);
    const chosen = run.chosenIndex == null ? null : candidates[run.chosenIndex] ?? null;
    let clock = run.scheduledFor ?? run.createdAt;
    const parts: PendingThreadPart[] = [];

    if (chosen && chosen.steps.length > 0) {
      // Stops at the next wait: the rest only gets its times when the run parks.
      const segment = nextSegment(chosen.steps, run.nextStep);
      segment.steps.forEach((step, stepIndex) => {
        if (step.type === "text") {
          const texts = candidateTextParts(step);
          if (texts.length === 0) return;
          const delays = partDelaysMs(texts, { random: stableRandom(`${run.id}:${stepIndex}`) });
          const sendAts = partSendAts(texts, clock, delays);
          texts.forEach((text, index) => {
            parts.push({ text: pendingDisplayText(text), sendAt: sendAts[index] });
          });
          // The bridge sends the parts sequentially, so the next step waits too.
          clock = new Date(sendAts[sendAts.length - 1]);
        } else if (step.type === "email") {
          parts.push({ text: pendingDisplayText(step.subject), email: true, sendAt: clock.toISOString() });
        }
      });
    }

    if (parts.length > 0) {
      messages.push({ id: run.id, parts });
      runIds.add(run.id);
    }
  }

  for (const row of outboxRows) {
    // A step this run already shows above, not twice.
    if (row.replyRunId && runIds.has(row.replyRunId)) continue;
    const texts = row.parts.filter((part) => typeof part === "string" && part.trim().length > 0);
    if (texts.length === 0) continue;

    const delays =
      row.partDelaysMs?.length === row.parts.length
        ? row.partDelaysMs
        : partDelaysMs(texts, { random: stableRandom(row.id) });
    // A claimed row is already on a bridge. A still-pending one may be holding
    // for the line's cold-text gap, so it can sit past its createdAt.
    const base =
      row.status === "sending"
        ? row.claimedAt ?? row.createdAt
        : lineNextSendAt && lineNextSendAt.getTime() > row.createdAt.getTime()
          ? lineNextSendAt
          : row.createdAt;
    const sendAts = partSendAts(texts, base, delays);
    messages.push({
      id: row.id,
      parts: texts.map((text, index) => ({ text: pendingDisplayText(text), sendAt: sendAts[index] })),
    });
  }

  return messages.sort((a, b) => Date.parse(a.parts[0].sendAt) - Date.parse(b.parts[0].sendAt));
}

/**
 * One conversation, oldest → newest. Includes the manual outbox rows that
 * haven't produced a message yet, as pending bubbles, so a text queued from
 * the inbox shows up before the bridge's next poll.
 */
export async function getThread(
  lineId: string,
  handle: string,
  options: { before?: string | Date; limit?: number } = {}
): Promise<InboxThread> {
  const normalized = normalizeHandle(handle);
  if (!normalized) throw new InboxError("handle is required");

  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  let before: Date | null = null;
  if (options.before) {
    before = options.before instanceof Date ? options.before : new Date(options.before);
    if (Number.isNaN(before.getTime())) throw new InboxError("before must be an ISO date");
  }

  const [line] = await db
    .select({ id: imessageLines.id, phone: imessageLines.phone, nextSendAt: imessageLines.nextSendAt })
    .from(imessageLines)
    .where(eq(imessageLines.id, lineId));
  if (!line) throw new InboxError("line not found", 404);

  const storedRows = await db
    .select({
      id: imessageMessages.id,
      outboxId: imessageMessages.outboxId,
      agentId: imessageMessages.agentId,
      direction: imessageMessages.direction,
      body: imessageMessages.body,
      sentAt: imessageMessages.sentAt,
      deliveredAt: imessageMessages.deliveredAt,
      error: imessageMessages.error,
      hasAttachments: imessageMessages.hasAttachments,
    })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.handle, normalized),
        before ? lt(imessageMessages.sentAt, before) : undefined
      )
    )
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
    .limit(limit);

  // The bridge tries iMessage first; for a non-iMessage number that attempt
  // fails (error 22) and the same text goes again as SMS. Both rows link to
  // one outbox row — show only the one that went out.
  const deliveredOutbox = new Set(
    storedRows.filter((row) => row.outboxId && row.error === 0).map((row) => row.outboxId)
  );
  const stored = storedRows.filter(
    (row) => !(row.error !== 0 && row.outboxId && deliveredOutbox.has(row.outboxId))
  );

  const outboxIds = [...new Set(stored.map((row) => row.outboxId).filter((id): id is string => !!id))];
  const outboxInfo = new Map<string, NonNullable<ThreadBubble["sentBy"]>>();
  if (outboxIds.length) {
    const rows = await db
      .select({
        id: imessageOutbox.id,
        kind: imessageOutbox.kind,
        template: messagePresets.name,
        variant: messagePresetVariants.label,
      })
      .from(imessageOutbox)
      .leftJoin(messagePresets, eq(messagePresets.id, imessageOutbox.presetId))
      .leftJoin(messagePresetVariants, eq(messagePresetVariants.id, imessageOutbox.variantId))
      .where(inArray(imessageOutbox.id, outboxIds));
    for (const row of rows) {
      outboxInfo.set(row.id, {
        kind: row.kind === "auto_cold" ? "auto" : "inbox",
        template: row.template,
        variant: row.variant,
      });
    }
  }

  const pendingRows = await db
    .select({
      id: imessageOutbox.id,
      parts: imessageOutbox.parts,
      status: imessageOutbox.status,
      error: imessageOutbox.error,
      createdAt: imessageOutbox.createdAt,
      sentAt: imessageOutbox.sentAt,
    })
    .from(imessageOutbox)
    .where(
      and(
        eq(imessageOutbox.lineId, lineId),
        eq(imessageOutbox.recipientPhone, normalized),
        eq(imessageOutbox.kind, "manual"),
        inArray(imessageOutbox.status, ["pending", "sending", "failed"]),
        sql`not exists (select 1 from imessage_messages m where m.outbox_id = ${imessageOutbox.id})`
      )
    )
    .orderBy(imessageOutbox.createdAt);

  const messages: ThreadBubble[] = [
    ...stored.map((row) => ({
      id: row.id,
      direction: row.direction === "in" ? ("in" as const) : ("out" as const),
      // U+FFFC is Messages' placeholder where an attachment sits in the text.
      body: row.body?.replace(/\uFFFC/g, "").trim() || null,
      sentAt: row.sentAt,
      deliveredAt: row.deliveredAt,
      error: row.error,
      hasAttachments: row.hasAttachments,
      pending: false,
      sentBy: row.outboxId ? outboxInfo.get(row.outboxId) : undefined,
    })),
    ...pendingRows.map((row) => ({
      id: row.id,
      direction: "out" as const,
      body: row.parts.join("\n"),
      sentAt: row.createdAt,
      deliveredAt: row.sentAt,
      error: 0,
      hasAttachments: false,
      pending: true,
      sentBy: { kind: "inbox" as const, template: null, variant: null },
      status: row.status,
      sendError: row.error,
    })),
  ].sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime() || a.id.localeCompare(b.id));

  let agent = await findAgentForHandle(normalized);
  if (!agent) {
    // The agent's number may have been edited since the message was stored;
    // the link on the message is still the truth for this conversation.
    const agentId = stored.find((row) => row.agentId)?.agentId;
    if (agentId) {
      const [storedAgent] = await db.select(AGENT_COLUMNS).from(agents).where(eq(agents.id, agentId));
      agent = storedAgent ?? null;
    }
  }
  let summary: ThreadAgent | null = null;
  if (agent) {
    // Typed field first, newest listing's broker otherwise (lib/agentBrokerage.ts).
    const brokerage = await brokerageForAgent(agent.id, agent.brokerage);
    const [onFile] = await db.select({ email: agents.email }).from(agents).where(eq(agents.id, agent.id));
    summary = {
      id: agent.id,
      name: agent.name,
      email: onFile?.email ?? null,
      brokerage,
      relationshipStatus: agent.relationshipStatus,
    };
  }

  // The notes share the bubbles' timespan, so paging back pages them too. With
  // no stored messages (a fresh outbox-only thread) fall back to 90 days.
  const oldest = stored.length ? stored[stored.length - 1].sentAt : null;
  const activitySince = oldest ?? new Date((before?.getTime() ?? Date.now()) - 90 * 24 * 60 * 60 * 1000);
  const activities = summary
    ? await getThreadActivities(summary.id, { since: activitySince, before })
    : [];

  // Imported lazily: inboxActions reads agents/sends through this module, and
  // a static import here would make the two files load each other.
  const { threadReplyTools } = await import("@/lib/inboxActions");
  const replyTools = await threadReplyTools(lineId, normalized);
  const pending = await pendingThreadMessages(lineId, normalized, line.nextSendAt);

  return {
    lineId,
    linePhone: line.phone,
    handle: normalized,
    messages,
    activities,
    agent: summary,
    replyTools,
    pending,
  };
}

/** A file uploaded with a text from the iPhone's LeadFinder compose sheet (base64). */
export interface ManualTextAttachmentInput {
  name: string;
  contentType?: string | null;
  data: string;
}

const MAX_MANUAL_ATTACHMENT_FILES = 5;
/** The send API's cap on a multi-message text. */
const MAX_MANUAL_TEXT_PARTS = 20;
// Vercel caps a request body at ~4.5 MB and base64 adds a third, so the files
// together must stay near 3 MB; the iPhone sheet downsizes photos to fit.
const MAX_MANUAL_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const MAX_MANUAL_ATTACHMENT_TOTAL_BYTES = 3 * 1024 * 1024;

/** Standard base64 (whitespace tolerated) → bytes, or null when it isn't base64. */
function decodeAttachmentBase64(value: string): Buffer | null {
  const cleaned = value.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) return null;
  const padded = cleaned.length % 4 === 0 ? cleaned : `${cleaned}${"=".repeat(4 - (cleaned.length % 4))}`;
  try {
    const bytes = Buffer.from(padded, "base64");
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Queues a text typed in the inbox. Manual texts skip cold-outreach pacing
 * entirely: the line's bridge picks a pending manual row up on its next poll
 * (~10 s). Files the iPhone attached are stored in imessage_files and fetched
 * by the bridge one at a time through /api/bridge/v1/attachment. Returns the
 * outbox row id.
 *
 * `options.parts` is the full rendered message list (first message included):
 * each one goes out as its own text, links are split out the same way every
 * template send path splits them, and the row stores the bridge's typing
 * pauses. `text` is the older single-message shape.
 *
 * The bridge requires at least one non-empty text part (isValidJob in
 * bridge/imessage/bridge.mjs), so a files-only upload is rejected here.
 */
export async function queueManualText(
  lineId: string,
  handle: string,
  text: string,
  agentId?: string,
  attachments: ManualTextAttachmentInput[] = [],
  options: { followUpFeed?: string | null; callerRecords?: boolean; parts?: string[] | null } = {}
): Promise<string> {
  const body = text.trim();
  if (body.length > 2000) throw new InboxError("text must be 2000 characters or fewer");

  const rawParts = options.parts ?? null;
  if (rawParts) {
    if (rawParts.length < 1 || rawParts.length > MAX_MANUAL_TEXT_PARTS) {
      throw new InboxError(`parts must have 1 to ${MAX_MANUAL_TEXT_PARTS} messages`);
    }
    rawParts.forEach((part, index) => {
      if (typeof part !== "string" || !part.trim()) throw new InboxError(`parts[${index}] must not be empty`);
      if (part.trim().length > 2000) throw new InboxError(`parts[${index}] must be 2000 characters or fewer`);
    });
  }
  // `parts` wins over `text`: it is the whole rendered list, so sending the
  // body too would repeat the first text.
  const parts = rawParts
    ? splitLinkMessages(rawParts.map((part) => part.trim()))
    : body
      ? [body]
      : [];
  if (parts.length === 0 && attachments.length === 0) throw new InboxError("text is required");
  if (parts.length === 0) {
    throw new InboxError("text is required when files are attached — the Mac bridge needs at least one text part");
  }
  if (attachments.length > MAX_MANUAL_ATTACHMENT_FILES) {
    throw new InboxError(`at most ${MAX_MANUAL_ATTACHMENT_FILES} files per text`);
  }

  let totalBytes = 0;
  const files = attachments.map((file, index) => {
    const name = typeof file.name === "string" ? file.name.trim() : "";
    if (!name) throw new InboxError(`attachments[${index}].name is required`);
    if (name.length > 200) throw new InboxError(`attachments[${index}].name must be 200 characters or fewer`);
    const contentType =
      typeof file.contentType === "string" && file.contentType.trim()
        ? file.contentType.trim().slice(0, 200)
        : null;
    const bytes = typeof file.data === "string" ? decodeAttachmentBase64(file.data) : null;
    if (!bytes) throw new InboxError(`attachments[${index}].data must be base64`);
    if (bytes.length > MAX_MANUAL_ATTACHMENT_BYTES) {
      throw new InboxError(`attachments[${index}] is larger than 15 MB`);
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_MANUAL_ATTACHMENT_TOTAL_BYTES) {
      throw new InboxError("attachments are larger than 25 MB in total");
    }
    return {
      // Explicit ids let the outbox's jsonb point at them without a second read.
      id: crypto.randomUUID(),
      name,
      contentType,
      size: bytes.length,
      data: bytes,
    };
  });

  const [line] = await db.select({ id: imessageLines.id }).from(imessageLines).where(eq(imessageLines.id, lineId));
  if (!line) throw new InboxError("line not found", 404);

  const recipient = normalizeHandle(handle);
  if (!recipient) throw new InboxError("handle is required");

  let toAgent = agentId ?? null;
  if (toAgent) {
    const [agent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.id, toAgent));
    if (!agent) throw new InboxError("agent not found", 404);
  } else {
    toAgent = (await findAgentForHandle(recipient))?.id ?? null;
  }

  const delays = parts.length > 1 ? partDelaysMs(parts) : null;
  const [row] = await db
    .insert(imessageOutbox)
    .values({
      lineId,
      kind: "manual",
      agentId: toAgent,
      recipientPhone: recipient,
      parts,
      partDelaysMs: delays,
      status: "pending",
      followUpFeed: options.followUpFeed?.trim() || null,
      callerRecords: options.callerRecords === true,
    })
    .returning({ id: imessageOutbox.id });

  if (files.length > 0) {
    try {
      await db.insert(imessageFiles).values(
        files.map((file) => ({
          id: file.id,
          outboxId: row.id,
          name: file.name,
          contentType: file.contentType,
          size: file.size,
          data: file.data,
        }))
      );
      await db
        .update(imessageOutbox)
        .set({
          attachments: files.map((file) => ({
            fileId: file.id,
            name: file.name,
            contentType: file.contentType,
          })),
        })
        .where(eq(imessageOutbox.id, row.id));
    } catch (err) {
      // No transaction on the HTTP driver: remove the queued row (cascading to
      // any files already inserted) so the bridge never claims half a message.
      try {
        await db.delete(imessageOutbox).where(eq(imessageOutbox.id, row.id));
      } catch (cleanupError) {
        console.error("manual attachment cleanup failed", row.id, cleanupError);
      }
      throw err;
    }
  }
  return row.id;
}

/** Marks every inbound message in this conversation seen. Returns how many changed. */
export async function markThreadSeen(lineId: string, handle: string): Promise<number> {
  const normalized = normalizeHandle(handle);
  if (!normalized) throw new InboxError("handle is required");

  const result = await db.execute<{ n: number }>(sql`
    with updated as (
      update imessage_messages
         set seen_at = now()
       where line_id = ${lineId}
         and handle = ${normalized}
         and direction = 'in'
         and seen_at is null
      returning 1
    )
    select count(*)::int as n from updated
  `);
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * Marks this conversation's inbound messages seen up to (and including)
 * `through` — the burst the automation just handled. Bounded so a newer
 * message that arrived while the run was being evaluated still shows its dot.
 * Returns how many changed.
 */
export async function markThreadSeenThrough(lineId: string, handle: string, through: Date): Promise<number> {
  const normalized = normalizeHandle(handle);
  if (!normalized) throw new InboxError("handle is required");

  const result = await db.execute<{ n: number }>(sql`
    with updated as (
      update imessage_messages
         set seen_at = now()
       where line_id = ${lineId}
         and handle = ${normalized}
         and direction = 'in'
         and seen_at is null
         and sent_at <= ${through.toISOString()}::timestamptz
      returning 1
    )
    select count(*)::int as n from updated
  `);
  return Number(result.rows[0]?.n ?? 0);
}
