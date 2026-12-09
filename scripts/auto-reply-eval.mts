/**
 * Read-only replay of real first replies through the auto-reply pipeline.
 *
 *   npx tsx --env-file=.env.local scripts/auto-reply-eval.mts --limit 40
 *   npx tsx --env-file=.env.local scripts/auto-reply-eval.mts --limit 40 --market boise --pick
 *
 * For each recent first reply to a cold text it runs exactly what
 * lib/autoReply/trigger.ts runs — readReply() over the same exchange, the same
 * `facts` object and the same gatherCandidates() walk — and reports which
 * rules/candidates the reply would get, plus (with --pick) what Gemini would
 * choose from the rendered candidates.
 *
 * NOTHING here writes: every statement is a SELECT, no message is sent, and no
 * reply_runs row or do-not-contact mark is left behind. The paid Gemini calls
 * (read always, pick only with --pick) are the only side effect; the
 * orchestrator runs this, not the worker.
 *
 * renderMatchedCandidates (renderDb.ts) was read line by line before use: it
 * only SELECTs (message_presets, message_preset_variants, portfolio_links, and
 * bookings via recentWorkLine) and its {{portfolioLink}} path calls
 * portfolioLinkForAgent → newestPortfolioLinkForAgent, which is a SELECT. It
 * does NOT call createPortfolioLink, so rendering cannot create a portfolio
 * page or write anything.
 *
 * Sources, newest first:
 *   1. imessage_messages threads on market-keyed lines where the agent's first
 *      ever inbound follows our outbound cold text. The exchange is our cold
 *      text(s) + their burst; the burst window matches trigger.ts's 10 minutes.
 *   2. If that yields fewer than --limit rows, older first replies from
 *      agent_interactions inbound text notes, paired with the cold
 *      message_sends text — the same pairing as
 *      exports/send-timing/reply-history.mts.
 *
 * Output masks phone numbers and never prints an agent's name: the agent is a
 * first initial, and a surname inside their own reply is masked too.
 *
 * Replay caveats, by design (the alternative would be writing to the DB):
 *   - The agent's historical relationship status is not re-checked, so a reply
 *     sent while "cold" is evaluated even if the agent is "warm" today.
 *   - The exchange is rebuilt from stored bubbles, not from the burst trigger.
 *   - Interaction-note rows have no line, so line-scoped rules cannot match.
 */

import { config } from "dotenv";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ReplyRead } from "@/lib/autoReply/intents";
import type { ExchangeMessage, RenderedCandidate } from "@/lib/autoReply/types";

// Env first: the db module reads DATABASE_URL, so everything DB-touching is
// imported dynamically below (the same pattern as the other scripts).
config({ path: ".env.local", quiet: true });

const { and, asc, desc, eq, gte, lte, sql } = await import("drizzle-orm");
const { db } = await import("@/db");
const {
  agents,
  imessageLines,
  imessageMessages,
  imessageOutbox,
  listings,
  markets,
  messageSends,
  portfolioLinks,
  replyRules,
} = await import("@/db/schema");
const { brokerageForAgent } = await import("@/lib/agentBrokerage");
const { isBigBrokerage } = await import("@/lib/bigBrokerages");
const { isLowConfidence, shouldDoNotContact } = await import("@/lib/autoReply/intents");
const { localTime } = await import("@/lib/autoReply/modes");
const { pickCandidate } = await import("@/lib/autoReply/pick");
const { readReply } = await import("@/lib/autoReply/read");
const { renderMatchedCandidates } = await import("@/lib/autoReply/renderDb");
const { gatherCandidates } = await import("@/lib/autoReply/rules");

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function argValue(name: string): string | null {
  const at = process.argv.indexOf(name);
  if (at < 0) return null;
  const value = process.argv[at + 1];
  return value && !value.startsWith("--") ? value : null;
}

const limitRaw = Number(argValue("--limit") ?? 40);
const LIMIT = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 40;
const MARKET = argValue("--market");
const PICK_ENABLED = process.argv.includes("--pick");
const OUT_PATH = argValue("--out") ?? "exports/briefs/templates-2026-12-09/eval.md";

const FIRST_REPLY = "first_reply";
const BURST_WINDOW_MS = 10 * 60 * 1000;
const MAX_EXCHANGE_MESSAGES = 60;
/** How far back part 1 looks for an agent's first reply. */
const LOOKBACK_DAYS = 90;
/** Notes scanned for the part-2 fallback. */
const INTERACTION_SCAN = 500;
const DEFAULT_TIME_ZONE = "America/Los_Angeles";
const ACTIVE_LISTING_STATUSES = new Set(["new", "saved", "contacted", "replied", "quoted"]);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string" || !value.trim()) return null;
  // Neon's HTTP driver can hand timestamptz back as "2026-12-08 18:00:00+00".
  // …and JS won't parse a bare "+00" offset, so make it "+00:00".
  const iso = (value.includes("T") ? value : value.replace(" ", "T")).replace(/([+-]\d\d)$/, "$1:00");
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Reply text is real message content: never print a phone number. */
function maskPhones(text: string): string {
  return text
    .replace(/(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[phone]")
    .replace(/\b\d{10,}\b/g, "[phone]");
}

/** No agent names: only a first initial is shown, so scrub the surname from
 * the reply text too (the first name is skipped — as a token it collides with
 * ordinary words). */
function maskAgentName(text: string, name: string | null): string {
  const full = name?.trim();
  if (!full) return text;
  let out = maskPhones(text).replace(new RegExp(escapeRegExp(full), "gi"), "[name]");
  for (const part of full.split(/\s+/).slice(1)) {
    if (part.length < 2) continue;
    out = out.replace(new RegExp(`\\b${escapeRegExp(part)}\\b`, "gi"), "[name]");
  }
  return out;
}

function oneLine(text: string | null | undefined, max = 160): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim() || "(empty)";
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function stamp(date: Date, timeZone: string): string {
  const local = localTime(date, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(local.month)}-${pad(local.day)} ${pad(local.hour)}:${pad(local.minute)}`;
}

function tally(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** "iMessage +1415…: text" / "Auto-declined: text" → the agent's words only.
 * (An Auto-declined note keeps only the burst's first 80 characters —
 * imessageInbox.ts — so those reads see a truncated reply.) */
function replyFromNote(note: string): string {
  const trimmed = note.trim();
  const auto = trimmed.match(/^Auto-declined:\s*/i);
  if (auto) return trimmed.slice(auto[0].length).trim();
  const imessage = trimmed.match(/^iMessage\s+[^:\n]{3,60}:\s*/i);
  if (imessage) return trimmed.slice(imessage[0].length).trim();
  return trimmed;
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

type AgentRow = {
  id: string;
  name: string | null;
  email: string | null;
  brokerage: string | null;
  homeCity: string | null;
  licenseState: string | null;
  newAgentAddedAt: Date | null;
  relationshipStatus: string;
};

interface EvalInput {
  source: "imessage" | "interaction";
  exchange: ExchangeMessage[];
  newestInboundAt: Date;
  lastOutboundAt: Date | null;
  lineId: string;
  linePhone: string | null;
  marketKey: string | null;
  marketLabel: string | null;
  timeZone: string;
  coldPresetId: string | null;
  coldVariantId: string | null;
  coldListingId: string | null;
  agent: AgentRow;
}

interface EvalRow {
  when: Date;
  timeZone: string;
  market: string;
  agentInitial: string;
  source: "imessage" | "interaction";
  reply: string;
  intent: string;
  confidence: number | null;
  stopHostile: string;
  ruleNames: string[];
  handoff: boolean;
  candidateLabels: string[];
  droppedCount: number;
  /** false = --pick wasn't passed or trigger.ts would not have picked. */
  pickRan: boolean;
  pickLabel: string | null;
  pickReason: string | null;
  flagReasons: string[];
}

// ---------------------------------------------------------------------------
// DB reads (SELECT only)
// ---------------------------------------------------------------------------

const agentColumns = {
  id: agents.id,
  name: agents.name,
  email: agents.email,
  brokerage: agents.brokerage,
  homeCity: agents.homeCity,
  licenseState: agents.licenseState,
  newAgentAddedAt: agents.newAgentAddedAt,
  relationshipStatus: agents.relationshipStatus,
};

async function loadAgent(agentId: string | null, handle: string): Promise<AgentRow | null> {
  if (agentId) {
    const [row] = await db.select(agentColumns).from(agents).where(eq(agents.id, agentId));
    if (row) return row;
  }
  const digits = handle.replace(/\D/g, "").slice(-10);
  if (digits.length !== 10) return null;
  const [row] = await db
    .select(agentColumns)
    .from(agents)
    .where(sql`right(regexp_replace(coalesce(${agents.phone}, ''), '[^0-9]', '', 'g'), 10) = ${digits}`)
    .limit(1);
  return row ?? null;
}

/** Enabled first_reply rules, in the same order trigger.ts walks them. */
async function loadRules() {
  return db
    .select()
    .from(replyRules)
    .where(and(eq(replyRules.enabled, true), eq(replyRules.flowStep, FIRST_REPLY)))
    .orderBy(asc(replyRules.position), asc(replyRules.createdAt));
}

/** The cold text being answered, resolved like trigger.ts (outbox vs send). */
async function resolveColdSend(lineId: string, handle: string, agentId: string, newestInboundAt: Date) {
  const [coldOutbox] = await db
    .select({
      createdAt: imessageOutbox.createdAt,
      sentAt: imessageOutbox.sentAt,
      presetId: imessageOutbox.presetId,
      variantId: imessageOutbox.variantId,
      listingId: imessageOutbox.listingId,
    })
    .from(imessageOutbox)
    .where(
      and(
        eq(imessageOutbox.lineId, lineId),
        eq(imessageOutbox.recipientPhone, handle),
        eq(imessageOutbox.kind, "auto_cold"),
        sql`${imessageOutbox.status} in ('sent', 'sending')`,
        lte(imessageOutbox.createdAt, newestInboundAt)
      )
    )
    .orderBy(desc(imessageOutbox.createdAt))
    .limit(1);

  const [coldSend] = await db
    .select({
      sentAt: messageSends.sentAt,
      presetId: messageSends.presetId,
      variantId: messageSends.variantId,
      listingId: messageSends.listingId,
    })
    .from(messageSends)
    .where(
      and(
        eq(messageSends.agentId, agentId),
        eq(messageSends.channel, "sms"),
        lte(messageSends.sentAt, newestInboundAt)
      )
    )
    .orderBy(desc(messageSends.sentAt))
    .limit(1);

  const outboxAt = coldOutbox ? coldOutbox.sentAt ?? coldOutbox.createdAt : null;
  const sendAt = coldSend?.sentAt ?? null;
  const useOutbox = outboxAt != null && (sendAt == null || outboxAt.getTime() >= sendAt.getTime());
  return {
    coldAt: useOutbox ? outboxAt : sendAt,
    presetId: useOutbox ? coldOutbox?.presetId ?? null : coldSend?.presetId ?? null,
    variantId: useOutbox ? coldOutbox?.variantId ?? null : coldSend?.variantId ?? null,
    listingId: useOutbox ? coldOutbox?.listingId ?? null : coldSend?.listingId ?? null,
  };
}

// ---------------------------------------------------------------------------
// One evaluation — the parts of trigger.ts this replay copies
// ---------------------------------------------------------------------------

async function evaluate(
  input: EvalInput,
  rules: Awaited<ReturnType<typeof loadRules>>,
  ruleNames: Map<string, string>
): Promise<EvalRow> {
  const agent = input.agent;
  const brokerage = await brokerageForAgent(agent.id, agent.brokerage);

  // trigger.ts: the agent's 20 newest listings; the cold text's listing wins,
  // else the newest one. "Active" = still in the working pipeline.
  const agentListings = await db
    .select({
      id: listings.id,
      address: listings.address,
      city: listings.city,
      state: listings.state,
      status: listings.status,
    })
    .from(listings)
    .where(eq(listings.agentId, agent.id))
    .orderBy(desc(listings.foundAt))
    .limit(20);

  let primaryListing = input.coldListingId
    ? agentListings.find((row) => row.id === input.coldListingId) ?? null
    : null;
  if (!primaryListing && input.coldListingId) {
    const [row] = await db
      .select({
        id: listings.id,
        address: listings.address,
        city: listings.city,
        state: listings.state,
        status: listings.status,
      })
      .from(listings)
      .where(eq(listings.id, input.coldListingId));
    primaryListing = row ?? null;
  }
  primaryListing ??= agentListings[0] ?? null;

  const [portfolioLink] = await db
    .select({ id: portfolioLinks.id })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.agentId, agent.id))
    .limit(1);

  const context = {
    agentName: agent.name,
    brokerage,
    address: primaryListing?.address ?? null,
    city: primaryListing?.city ?? agent.homeCity,
    marketLabel: input.marketLabel,
    linePhone: input.linePhone,
  };

  const read: ReplyRead | null = await readReply(input.exchange, context);

  const local = localTime(input.newestInboundAt, input.timeZone);
  // Exactly the object trigger.ts builds. Copied rather than imported because
  // importing trigger.ts would run its reply_runs insert on this path.
  const facts = {
    intent: read?.intent ?? "other",
    market: input.marketKey,
    lineId: input.lineId,
    coldPresetId: input.coldPresetId,
    coldVariantId: input.coldVariantId,
    bigBrokerage: isBigBrokerage(brokerage),
    hasActiveListing: agentListings.some((row) => ACTIVE_LISTING_STATUSES.has(row.status)),
    newAgent: agent.newAgentAddedAt != null,
    hasPortfolioLink: !!portfolioLink,
    hasEmail: !!agent.email?.trim(),
    messageHasEmail: !!read?.email,
    weekday: local.weekday,
    localMinute: local.minute,
    replyMinutes: input.lastOutboundAt
      ? Math.max(0, Math.round((input.newestInboundAt.getTime() - input.lastOutboundAt.getTime()) / 60000))
      : null,
  };

  const gathered = gatherCandidates(rules, facts);

  const renderContext = {
    agentId: agent.id,
    agentName: agent.name,
    agentEmail: agent.email,
    agentBrokerage: brokerage,
    address: primaryListing?.address ?? null,
    city: primaryListing?.city ?? agent.homeCity,
    state: primaryListing?.state ?? agent.licenseState,
    marketKey: input.marketKey,
    readEmail: read?.email ?? null,
  };
  const rendered = await renderMatchedCandidates(gathered.candidates, renderContext);

  const doNotContact = !!read && shouldDoNotContact(read);

  // --pick is off by default, and even with it on trigger.ts only spends the
  // call when the read is usable, no rule hands off and something rendered.
  const pickAllowed =
    PICK_ENABLED && !!read && !isLowConfidence(read) && !doNotContact && !gathered.handoff && rendered.candidates.length > 0;
  const pick = pickAllowed ? await pickCandidate(input.exchange, rendered.candidates, context) : null;

  const flagReasons: string[] = [];
  if (!read) flagReasons.push("unread");
  else if (doNotContact) flagReasons.push("stop/hostile");
  else if (isLowConfidence(read)) flagReasons.push(`low confidence (${read.intent})`);
  if (gathered.handoff) flagReasons.push("rule hands off");
  if (rendered.candidates.length === 0) flagReasons.push("no candidates");
  if (pickAllowed) {
    if (!pick) flagReasons.push("pick failed");
    else if (pick.choice == null) flagReasons.push("no natural candidate");
    else if (!pick.natural) flagReasons.push("pick not natural");
  }

  const stopHostile = [read?.stop ? "stop" : null, read?.hostile ? "hostile" : null].filter(Boolean).join("+");
  const chosen: RenderedCandidate | null =
    pick?.choice != null ? (rendered.candidates[pick.choice] as RenderedCandidate | undefined) ?? null : null;
  const initial = agent.name?.trim() ? `${agent.name.trim()[0].toUpperCase()}.` : "—";

  return {
    when: input.newestInboundAt,
    timeZone: input.timeZone,
    market: input.marketLabel ?? input.marketKey ?? "—",
    agentInitial: initial,
    source: input.source,
    reply: oneLine(
      maskAgentName(
        input.exchange
          .filter((message) => message.direction === "in")
          .map((message) => message.body)
          .join(" "),
        agent.name
      )
    ),
    intent: read?.intent ?? "—",
    confidence: read?.confidence ?? null,
    stopHostile: stopHostile || "—",
    ruleNames: gathered.ruleIds.map((id) => ruleNames.get(id) ?? id.slice(0, 8)),
    handoff: gathered.handoff,
    candidateLabels: rendered.candidates.map((candidate) => oneLine(candidate.label, 60)),
    droppedCount: rendered.dropped.length,
    pickRan: pickAllowed,
    pickLabel: chosen ? oneLine(chosen.label, 60) : pickAllowed ? "none" : null,
    pickReason: pick?.reason ?? null,
    flagReasons,
  };
}

// ---------------------------------------------------------------------------
// Part 1: recent first replies from imessage_messages
// ---------------------------------------------------------------------------

interface PairRow {
  line_id: string;
  handle: string;
  first_in_at: string | Date;
  agent_id: string | null;
  market_key: string;
  line_phone: string | null;
  time_zone: string;
  market_label: string;
}

async function recentThreads(): Promise<PairRow[]> {
  const result = await db.execute(sql`
    -- The agent's first-ever inbound on the line, over all time, so a thread
    -- with older history is never mistaken for a first reply just because the
    -- window starts later.
    with first_in as (
      select distinct on (m.line_id, m.handle)
             m.line_id, m.handle, m.sent_at, m.agent_id
      from imessage_messages m
      join imessage_lines l on l.id = m.line_id
      where m.direction = 'in'
        and m.body is not null
        and btrim(m.body) <> ''
        and m.handle not like '%@%'
        and l.market_key is not null
        ${MARKET ? sql`and l.market_key = ${MARKET}` : sql``}
      order by m.line_id, m.handle, m.sent_at asc
    )
    select f.line_id, f.handle, f.sent_at as first_in_at, f.agent_id,
           l.market_key, l.phone as line_phone, l.time_zone, mk.label as market_label
    from first_in f
    join imessage_lines l on l.id = f.line_id
    join markets mk on mk.key = l.market_key
    where f.sent_at > now() - make_interval(days => ${LOOKBACK_DAYS})
      and exists (
        select 1 from imessage_messages o
        where o.line_id = f.line_id and o.handle = f.handle
          and o.direction = 'out' and o.sent_at <= f.sent_at
      )
    order by f.sent_at desc
    limit ${LIMIT * 4}
  `);
  return result.rows as unknown as PairRow[];
}

// ---------------------------------------------------------------------------
// Part 2 fallback: inbound text notes from agent_interactions
// ---------------------------------------------------------------------------

interface InteractionRow {
  agent_id: string;
  occurred_at: string | Date;
  note: string;
  phone: string | null;
}

async function olderInteractionReplies(skipAgents: Set<string>): Promise<InteractionRow[]> {
  const result = await db.execute(sql`
    select i.agent_id, i.occurred_at, i.note, a.phone
    from agent_interactions i
    join agents a on a.id = i.agent_id
    where i.channel = 'text' and i.direction = 'inbound'
      and i.note is not null and btrim(i.note) <> ''
      -- Only ingest-written notes carry the agent's own words (imessageInbox.ts);
      -- a hand-typed note is a paraphrase, so it isn't a fair replay.
      and (i.note like 'iMessage %' or i.note like 'Auto-declined:%')
      and a.phone is not null
    order by i.occurred_at desc
    limit ${INTERACTION_SCAN}
  `);
  const seen = new Set(skipAgents);
  const out: InteractionRow[] = [];
  for (const row of result.rows as unknown as InteractionRow[]) {
    if (seen.has(row.agent_id)) continue;
    seen.add(row.agent_id);
    out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const rules = await loadRules();
const ruleNames = new Map<string, string>();
for (const rule of rules) ruleNames.set(rule.id, rule.name);

const rows: EvalRow[] = [];
const skipped: { reason: string }[] = [];
const usedAgents = new Set<string>();

console.log(
  `Auto-reply replay — limit ${LIMIT}${MARKET ? `, market ${MARKET}` : ""}${PICK_ENABLED ? ", with pick" : ""}`
);

for (const pair of await recentThreads()) {
  if (rows.length >= LIMIT) break;
  const firstIn = asDate(pair.first_in_at);
  if (!firstIn) continue;

  const agent = await loadAgent(pair.agent_id, pair.handle);
  if (!agent) {
    skipped.push({ reason: "no agent row" });
    continue;
  }
  if (usedAgents.has(agent.id)) continue;

  // Cold text: outbox/send like trigger.ts, else the last outbound bubble
  // before the burst (a manual cold text — trigger would skip it, but the
  // rules can still be replayed; the preset stays null).
  const cold = await resolveColdSend(pair.line_id, pair.handle, agent.id, firstIn);
  const [lastOutbound] = await db
    .select({ sentAt: imessageMessages.sentAt })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, pair.line_id),
        eq(imessageMessages.handle, pair.handle),
        eq(imessageMessages.direction, "out"),
        lte(imessageMessages.sentAt, firstIn)
      )
    )
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
    .limit(1);
  const coldAt = cold.coldAt ?? lastOutbound?.sentAt ?? null;
  if (!coldAt) {
    skipped.push({ reason: "no cold text" });
    continue;
  }

  // trigger.ts takes the newest 60 rows and reverses them; mirror that.
  const raw = await db
    .select({
      direction: imessageMessages.direction,
      body: imessageMessages.body,
      sentAt: imessageMessages.sentAt,
    })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, pair.line_id),
        eq(imessageMessages.handle, pair.handle),
        gte(imessageMessages.sentAt, coldAt),
        lte(imessageMessages.sentAt, new Date(firstIn.getTime() + BURST_WINDOW_MS))
      )
    )
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
    .limit(MAX_EXCHANGE_MESSAGES);

  // Our cold text(s) up to their first inbound; then their burst, stopping at
  // our next outbound — the same shape trigger.ts hands to Gemini.
  const exchange: ExchangeMessage[] = [];
  let seenInbound = false;
  for (const row of raw.reverse()) {
    const direction = row.direction === "in" ? ("in" as const) : ("out" as const);
    if (direction === "out" && seenInbound) break;
    if (direction === "in") seenInbound = true;
    exchange.push({ direction, body: row.body, sentAt: row.sentAt });
  }
  const inbound = exchange.filter((message) => message.direction === "in");
  if (inbound.length === 0) {
    skipped.push({ reason: "no inbound in exchange" });
    continue;
  }
  const newestInboundAt = inbound[inbound.length - 1].sentAt;

  const evaluated = await evaluate(
    {
      source: "imessage",
      exchange,
      newestInboundAt,
      lastOutboundAt: lastOutbound?.sentAt ?? null,
      lineId: pair.line_id,
      linePhone: pair.line_phone,
      marketKey: pair.market_key,
      marketLabel: pair.market_label,
      timeZone: pair.time_zone,
      coldPresetId: cold.presetId,
      coldVariantId: cold.variantId,
      coldListingId: cold.listingId,
      agent,
    },
    rules,
    ruleNames
  );
  usedAgents.add(agent.id);
  rows.push(evaluated);
  console.log(
    `  ${rows.length}/${LIMIT} ${stamp(evaluated.when, evaluated.timeZone)} ${evaluated.market} ` +
      `${evaluated.agentInitial} → ${evaluated.intent} (${evaluated.flagReasons.join(", ") || "clean"})`
  );
}

if (rows.length < LIMIT) {
  for (const row of await olderInteractionReplies(usedAgents)) {
    if (rows.length >= LIMIT) break;
    const replyAt = asDate(row.occurred_at);
    if (!replyAt) continue;

    const agent = await loadAgent(row.agent_id, row.phone ?? "");
    if (!agent) {
      skipped.push({ reason: "no agent row" });
      continue;
    }

    // The cold text it answered: the latest initial_outreach SMS before it,
    // else the latest SMS (message_sends carries what actually went out).
    const [send] = await db
      .select({
        sentAt: messageSends.sentAt,
        body: messageSends.body,
        presetId: messageSends.presetId,
        variantId: messageSends.variantId,
        listingId: messageSends.listingId,
        type: messageSends.type,
      })
      .from(messageSends)
      .where(
        and(
          eq(messageSends.agentId, agent.id),
          eq(messageSends.channel, "sms"),
          sql`${messageSends.body} is not null and btrim(${messageSends.body}) <> ''`,
          lte(messageSends.sentAt, replyAt)
        )
      )
      .orderBy(sql`case when ${messageSends.type} = 'initial_outreach' then 0 else 1 end`, desc(messageSends.sentAt))
      .limit(1);
    const sendAt = send?.sentAt ?? null;
    if (!sendAt || !send?.body?.trim()) {
      skipped.push({ reason: "no cold send text to pair" });
      continue;
    }

    // A line only if this number ever texted on one: without it the market
    // and line facts stay unknown and line-scoped rules can't match.
    const digits = (row.phone ?? "").replace(/\D/g, "").slice(-10);
    if (digits.length !== 10) {
      skipped.push({ reason: "no usable phone" });
      continue;
    }
    const [thread] = await db
      .select({
        lineId: imessageMessages.lineId,
        marketKey: imessageLines.marketKey,
        timeZone: imessageLines.timeZone,
        linePhone: imessageLines.phone,
      })
      .from(imessageMessages)
      .innerJoin(imessageLines, eq(imessageLines.id, imessageMessages.lineId))
      .where(
        and(
          sql`right(regexp_replace(${imessageMessages.handle}, '[^0-9]', '', 'g'), 10) = ${digits}`,
          sql`${imessageLines.marketKey} is not null`,
          MARKET ? sql`${imessageLines.marketKey} = ${MARKET}` : sql`true`
        )
      )
      .orderBy(desc(imessageMessages.sentAt))
      .limit(1);
    if (MARKET && !thread) continue;

    let marketLabel: string | null = null;
    if (thread?.marketKey) {
      const [market] = await db
        .select({ label: markets.label })
        .from(markets)
        .where(eq(markets.key, thread.marketKey));
      marketLabel = market?.label ?? null;
    }

    const reply = replyFromNote(row.note);
    if (!reply) {
      skipped.push({ reason: "empty note" });
      continue;
    }

    const exchange: ExchangeMessage[] = [
      { direction: "out", body: send.body, sentAt: sendAt },
      { direction: "in", body: reply, sentAt: replyAt },
    ];

    const evaluated = await evaluate(
      {
        source: "interaction",
        exchange,
        newestInboundAt: replyAt,
        lastOutboundAt: sendAt,
        lineId: thread?.lineId ?? "",
        linePhone: thread?.linePhone ?? null,
        marketKey: thread?.marketKey ?? null,
        marketLabel,
        timeZone: thread?.timeZone ?? DEFAULT_TIME_ZONE,
        coldPresetId: send.presetId,
        coldVariantId: send.variantId,
        coldListingId: send.listingId,
        agent,
      },
      rules,
      ruleNames
    );
    usedAgents.add(agent.id);
    rows.push(evaluated);
    console.log(
      `  ${rows.length}/${LIMIT} ${stamp(evaluated.when, evaluated.timeZone)} ${evaluated.market} ` +
        `${evaluated.agentInitial} (note) → ${evaluated.intent} (${evaluated.flagReasons.join(", ") || "clean"})`
    );
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const intentCounts = new Map<string, number>();
const ruleCounts = new Map<string, number>();
const flagCounts = new Map<string, number>();
let pickIssues = 0;

for (const row of rows) {
  tally(intentCounts, row.intent);
  for (const name of row.ruleNames.length ? row.ruleNames : ["(none)"]) tally(ruleCounts, name);
  for (const reason of row.flagReasons) tally(flagCounts, reason.replace(/\s*\(.*\)$/, ""));
  if (row.pickRan && row.flagReasons.some((reason) => reason.startsWith("pick") || reason.startsWith("no natural"))) {
    pickIssues++;
  }
}

// "flag" is the pre-mode pipeline gate (modes.ts's decideRun minus the mode):
// stop/hostile is its own do-not-contact outcome, not a flag.
const flagged = rows.filter((row) => row.flagReasons.some((reason) => reason !== "stop/hostile")).length;
const handoffs = rows.filter((row) => row.handoff).length;
const dnc = rows.filter((row) => row.stopHostile !== "—").length;
const candidatesTotal = rows.reduce((sum, row) => sum + row.candidateLabels.length, 0);
const droppedTotal = rows.reduce((sum, row) => sum + row.droppedCount, 0);
const fromMessages = rows.filter((row) => row.source === "imessage").length;
const fromInteractions = rows.length - fromMessages;

const lines: string[] = [];
lines.push(`# Auto-reply replay — ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`);
lines.push("");
lines.push(
  `Read-only: SELECTs and Gemini read${PICK_ENABLED ? "+pick" : ""} calls only. No reply_runs row, ` +
    `no do-not-contact mark, nothing sent. ${rows.length} first replies` +
    `${MARKET ? ` in \`${MARKET}\`` : ""}, newest first.`
);
lines.push("");
lines.push(
  "| # | when | market | agent | reply | intent | conf | stop/hostile | rules matched | handoff | candidates | pick | flag |"
);
lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
rows.forEach((row, index) => {
  const pickCell = !row.pickRan
    ? "—"
    : row.pickLabel == null
      ? "—"
      : row.pickReason
        ? `${row.pickLabel} — ${row.pickReason}`
        : row.pickLabel;
  const candidates = row.candidateLabels.length
    ? `${row.candidateLabels.join("; ")}${row.droppedCount ? ` (+${row.droppedCount} dropped)` : ""}`
    : row.droppedCount
      ? `none (+${row.droppedCount} dropped)`
      : "none";
  lines.push(
    `| ${index + 1} | ${stamp(row.when, row.timeZone)} | ${cell(row.market)} | ${cell(row.agentInitial)} | ` +
      `${cell(row.reply)} | ${cell(row.intent)} | ${row.confidence == null ? "—" : `${Math.round(row.confidence * 100)}%`} | ` +
      `${cell(row.stopHostile)} | ${cell(row.ruleNames.join("; ") || "—")} | ${row.handoff ? "yes" : "—"} | ` +
      `${cell(candidates)} | ${cell(pickCell)} | ${cell(row.flagReasons.join(", ") || "—")} |`
  );
});
lines.push("");
lines.push("## Summary");
lines.push("");
lines.push(
  `- Evaluated: ${rows.length} (${fromMessages} from imessage_messages, ${fromInteractions} from interaction notes)`
);
lines.push(`- Would flag: ${flagged} of ${rows.length}`);
lines.push(`- Do not contact (stop/hostile): ${dnc}`);
lines.push(`- Rule handoff: ${handoffs}`);
lines.push(`- No rule matched: ${rows.filter((row) => row.ruleNames.length === 0).length}`);
lines.push(`- Candidates: ${candidatesTotal} rendered, ${droppedTotal} dropped by the strict renderer`);
lines.push(`- Pick: ${PICK_ENABLED ? `ran on ${rows.filter((row) => row.pickRan).length}, problems ${pickIssues}` : "off (pass --pick)"}`);
lines.push("");
lines.push("### By intent");
lines.push("");
lines.push("| intent | count |");
lines.push("|---|---|");
for (const [intent, count] of [...intentCounts].sort((a, b) => b[1] - a[1])) lines.push(`| ${intent} | ${count} |`);
lines.push("");
lines.push("### By rule");
lines.push("");
lines.push("| rule | matched |");
lines.push("|---|---|");
for (const rule of rules) lines.push(`| ${cell(rule.name)} | ${ruleCounts.get(rule.name) ?? 0} |`);
lines.push("");
lines.push("### Flag reasons");
lines.push("");
lines.push("| reason | count |");
lines.push("|---|---|");
for (const [reason, count] of [...flagCounts].sort((a, b) => b[1] - a[1])) lines.push(`| ${reason} | ${count} |`);
if (skipped.length) {
  lines.push("");
  lines.push(`### Skipped (${skipped.length})`);
  lines.push("");
  const reasons = new Map<string, number>();
  for (const item of skipped) tally(reasons, item.reason);
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) lines.push(`- ${reason}: ${count}`);
}
lines.push("");
lines.push(
  "Replay caveats: historical relationship status is not re-checked; an interaction-note row has no line, so " +
    "line-scoped rules can't match it; phone numbers are masked and agent names are reduced to an initial."
);

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, `${lines.join("\n")}\n`);

console.log(
  `\n${rows.length} replies · ${flagged} would flag · ${handoffs} handoff · ${dnc} stop/hostile · ` +
    `${candidatesTotal} candidates (${droppedTotal} dropped)`
);
console.log(`Wrote ${OUT_PATH}`);
process.exit(0);
