/**
 * The cold queue the automated lines text from. `listColdQueue` is the pool:
 * the market's Leads tab in board order (Photo, then Video, then Backup), with
 * a newly licensed agent every third slot, deduped to one entry per agent and
 * phone number. Since 2026-12-17 the saved queue is the daily plan built from
 * that pool (plan.ts: freshness ranking + template mix).
 *
 * `claimNextCold` walks that queue against `coldEligibility` and renders the
 * first text for the first lead that passes, then writes the outbox row the
 * bridge will pick up. Rendering reuses the exact preset picker the web's Send
 * dialog uses (`getMessageOptions`), so a template edit or rotation applies to
 * automated sends too.
 */

import { and, eq, exists, inArray, lt, ne, not, notExists, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  automationVersions,
  automations,
  bookings,
  imessageLines,
  imessageMessages,
  imessageOutbox,
  listings,
  messageSends,
  queuedMessages,
  type ImessageLine,
} from "@/db/schema";
import { getMessageOptions } from "@/app/messageActions";
import { getLeadsBoard } from "@/app/leads-data";
import { coldQueueFacts, decideColdTemplate, optionForTemplate } from "@/lib/automations/coldQueue";
import { parseSpec, type AutomationSpec } from "@/lib/automations/spec";
import { getAgentLeadOptions, getNewAgentLeads } from "@/lib/newAgents";
import { AI_DRAFT_VARIANT_SENTINEL, checkRenderedText } from "@/lib/messageTemplate";
import { normalizePhone } from "@/lib/normalize";
import { toE164 } from "@/lib/phoneLineType";
import { partDelaysMs, splitLinkMessages } from "@/lib/template/messages";
import { coldEligibility } from "./eligibility";
import { automatedColdTemplate, BAD_PHOTOS_ENABLED, isBadPhotosOption, isBackupOption } from "./mix";
import { RETRYABLE_COLD_FAILURES, RETRY_COOLDOWN_HOURS, retryCutoff } from "./retry";

export type ColdQueueBadge = "Photo" | "Video" | "Backup" | "Near shoot" | "New agent";

export interface ColdQueueEntry {
  kind: "listing" | "new_agent";
  agentId: string;
  agentName: string;
  phone: string;
  listingId: string | null;
  address: string | null;
  city: string | null;
  price: number | null;
  photo: string | null;
  badge: ColdQueueBadge;
  score: number | null;
  // Set by the daily plan (plan.ts); absent on a pre-plan snapshot.
  /** The template the cold_outreach graph picked when the plan was built. */
  template?: string;
  /** The plan's mix bucket (mix.ts). */
  mix?: import("./mix").MixKey;
  /** In today's planned quota (true) or a reserve lead (false). */
  planned?: boolean;
  /** Why this lead and template, for the queue list. */
  reason?: string;
  /** The texts as they'd go out (predicted variant), when rendered. */
  preview?: string[];
  variantLabel?: string;
}

const SECTION_BADGE = { photo: "Photo", video: "Video", backup: "Backup" } as const;

/** How many leads one `next` call may walk before giving up for now. */
const MAX_ELIGIBILITY_CHECKS = 15;

interface RenderedColdText {
  presetId: string;
  variantId: string;
  parts: string[];
}

/**
 * Every rendered message of one template option, links split into their own
 * text. `messages` is the send contract's full list (first message included,
 * already split); an older option shape carries `text` + `secondMessage`
 * instead. Splitting again is a no-op on an already-split list.
 */
function optionParts(option: { text: string }): string[] {
  const carrier = option as { messages?: unknown; secondMessage?: unknown };
  const messages = Array.isArray(carrier.messages)
    ? carrier.messages.filter((message): message is string => typeof message === "string")
    : [
        option.text,
        // The compatibility field joins the extra messages with a blank line.
        ...(typeof carrier.secondMessage === "string" ? carrier.secondMessage.split("\n\n") : []),
      ];
  return splitLinkMessages(messages);
}

/** At least one real template option, never Blank and never the empty AI-draft placeholder. */
function firstRealOption<T extends { recommended: boolean; text: string }>(
  options: T[],
  isReal: (option: T) => boolean
): T | null {
  const real = options.filter((option) => isReal(option) && option.text.trim().length > 0);
  return real.find((option) => option.recommended) ?? real[0] ?? null;
}

/**
 * While Bad Photos is off (mix.ts), the real options without it — and Backup
 * Option in Bad Photos' place when Bad Photos was the recommended pick.
 */
function withoutBadPhotos<T extends { presetName?: string; systemKey?: string | null }>(options: T[]): T[] {
  return options.filter((option) => !isBadPhotosOption(option));
}

/** Checks the chosen option's rendered parts the way every cold send does. */
export function renderedFromOption(
  option: { presetId: string; variantId: string; error?: string; text: string }
): RenderedColdText | null {
  const parts = optionParts(option);
  // A template that failed the engine (missing value, leftover tag) is a bug,
  // not a text to send: getMessageOptions marks it with `error`.
  if (option.error) return null;
  if (parts.length === 0 || parts.some((part) => checkRenderedText(part) !== null)) return null;
  return { presetId: option.presetId, variantId: option.variantId, parts };
}

/**
 * The option pick.ts's legacy path chooses from an options list: first
 * recommended real option, else the first real option. Listing options also
 * exclude Blank and the empty AI-draft placeholder. Shared with the
 * equivalence check so it compares against the exact same selection. While
 * Bad Photos is off (mix.ts), a Bad Photos recommendation (or a Bad Photos
 * first real option) is replaced by Backup Option / the first non-Bad-Photos
 * real option, matching the graph path's remap in claimNextCold.
 */
export function firstColdOption<
  T extends { recommended: boolean; text: string; blank?: boolean; variantId: string; presetName?: string; systemKey?: string | null },
>(
  options: T[],
  kind: "listing" | "new_agent"
): T | null {
  const isReal = (option: T) =>
    kind === "listing" ? !option.blank && option.variantId !== AI_DRAFT_VARIANT_SENTINEL : !option.blank;
  if (BAD_PHOTOS_ENABLED) return firstRealOption(options, isReal);
  const real = options.filter((option) => isReal(option) && option.text.trim().length > 0);
  const usable = withoutBadPhotos(real);
  const recommendedWasBadPhotos = real.find((option) => option.recommended && isBadPhotosOption(option));
  const recommended = usable.find((option) => option.recommended);
  if (recommended) return recommended;
  if (recommendedWasBadPhotos) return usable.find((option) => isBackupOption(option)) ?? usable[0] ?? null;
  return usable[0] ?? null;
}

/** Listing text: the Send dialog's recommended template, else its first real one. */
async function renderListingText(listingId: string): Promise<RenderedColdText | null> {
  const { presets } = await getMessageOptions(listingId, "initial_outreach");
  const option = firstColdOption(presets, "listing");
  return option ? renderedFromOption(option) : null;
}

/** New-agent text: the first recommended section template. */
async function renderNewAgentText(agentId: string): Promise<RenderedColdText | null> {
  const options = await getAgentLeadOptions(agentId);
  const option = firstColdOption(options, "new_agent");
  return option ? renderedFromOption(option) : null;
}

/** The legacy text picker, exactly as it worked before the graph existed. */
async function renderLegacyText(entry: ColdQueueEntry): Promise<RenderedColdText | null> {
  return entry.kind === "listing" && entry.listingId
    ? renderListingText(entry.listingId)
    : renderNewAgentText(entry.agentId);
}

const COLD_AUTOMATION_KEY = "cold-outreach";

/**
 * The cold_outreach graph when it exists, the engine is switched on and its
 * current spec parses; null means "use the legacy picker". Loaded fresh once
 * per claimNextCold call — never cached across requests (the mode switch must
 * take effect on the next claim). Any read error is logged and yields legacy,
 * so a graph problem can never stop cold sending.
 */
export async function loadColdOutreachSpec(): Promise<AutomationSpec | null> {
  try {
    const [row] = await db
      .select({
        engineActive: automations.engineActive,
        versionId: automationVersions.id,
        spec: automationVersions.spec,
      })
      .from(automations)
      .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
      .where(and(eq(automations.key, COLD_AUTOMATION_KEY), eq(automations.kind, "cold_outreach")))
      .limit(1);
    if (!row || !row.engineActive) return null;
    if (!row.versionId || !row.spec) {
      console.error("coldOutreach pick: cold_outreach automation has no current version; falling back to legacy");
      return null;
    }
    const parsed = parseSpec(row.spec);
    if (!parsed.ok) {
      console.error("coldOutreach pick: cold_outreach automation spec is invalid; falling back to legacy", parsed.issues);
      return null;
    }
    return parsed.spec;
  } catch (err) {
    console.error("coldOutreach pick: could not load cold_outreach automation; falling back to legacy", err);
    return null;
  }
}

/**
 * Renders the graph-chosen template through the same options/rotation code
 * the Send dialog uses. Throws on a missing/errored option so claimNextCold's
 * engine wrapper can log and fall back to legacy for that lead.
 */
async function renderGraphText(entry: ColdQueueEntry, templateName: string): Promise<RenderedColdText> {
  const option =
    entry.kind === "listing" && entry.listingId
      ? optionForTemplate((await getMessageOptions(entry.listingId, "initial_outreach")).presets, templateName)
      : optionForTemplate(await getAgentLeadOptions(entry.agentId), templateName);
  if (!option) throw new Error(`template "${templateName}" is not offered for this lead`);
  const rendered = renderedFromOption(option);
  if (!rendered) throw new Error(`template "${templateName}" did not render (${option.error ?? "invalid text"})`);
  return rendered;
}

/**
 * Drops the candidates a cold text can't go to because they were already
 * reached: any outbox row (auto or manual, any status — a failed one is never
 * retried), any SMS send, any outbound interaction that isn't an email, an
 * iMessage thread with the number, still-queued message, or an agent who isn't
 * cold any more.
 *
 * Emails don't count. Nearly every agent got the September cold-email run, and
 * a first text after it is the next touch, not a repeat — the same rule that
 * keeps an emailed-but-never-texted agent out of the Leads page's "Texted
 * before" section (`leadSection()`). Treating the email as contact here is what
 * emptied Portland: every one of its board leads had an email send.
 */
async function removeReached(candidates: ColdQueueEntry[]): Promise<ColdQueueEntry[]> {
  if (candidates.length === 0) return [];
  const agentIds = [...new Set(candidates.map((entry) => entry.agentId))];
  const phones = [
    ...new Set(candidates.map((entry) => toE164(entry.phone)).filter((phone): phone is string => !!phone)),
  ];

  const [taken, contacted, threads, queued] = await Promise.all([
    db
      .select({ agentId: imessageOutbox.agentId, phone: imessageOutbox.recipientPhone })
      .from(imessageOutbox)
      .where(
        and(
          or(
            inArray(imessageOutbox.agentId, agentIds),
            phones.length ? inArray(imessageOutbox.recipientPhone, phones) : sql`false`
          ),
          // A send that never left the bridge is not contact; leave that lead
          // free to be picked again once the line can send.
          not(
            and(
              eq(imessageOutbox.status, "failed"),
              inArray(imessageOutbox.error, [...RETRYABLE_COLD_FAILURES]),
              lt(imessageOutbox.createdAt, retryCutoff())
            )!
          )
        )
      ),
    db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          inArray(agents.id, agentIds),
          or(
            sql`${agents.relationshipStatus} <> 'cold'`,
            exists(
              db
                .select({ one: sql`1` })
                .from(messageSends)
                .where(and(eq(messageSends.agentId, agents.id), ne(messageSends.channel, "email")))
            ),
            exists(
              db
                .select({ one: sql`1` })
                .from(agentInteractions)
                .where(
                  and(
                    eq(agentInteractions.agentId, agents.id),
                    eq(agentInteractions.direction, "outbound"),
                    ne(agentInteractions.channel, "email")
                  )
                )
            )
          )
        )
      ),
    phones.length
      ? db
          .select({ handle: imessageMessages.handle })
          .from(imessageMessages)
          .where(
            and(
              inArray(imessageMessages.handle, phones),
              // An undelivered outbound attempt (our own failed send) is not a
              // conversation; inbound messages and delivered texts still are.
              or(eq(imessageMessages.direction, "in"), eq(imessageMessages.error, 0))
            )
          )
      : Promise.resolve([] as { handle: string }[]),
    db
      .select({ agentId: queuedMessages.agentId })
      .from(queuedMessages)
      .where(and(inArray(queuedMessages.agentId, agentIds), eq(queuedMessages.status, "queued"))),
  ]);

  const takenAgents = new Set(taken.map((row) => row.agentId));
  const takenPhones = new Set(taken.map((row) => row.phone));
  const contactedIds = new Set(contacted.map((row) => row.id));
  const threadPhones = new Set(threads.map((row) => row.handle));
  const queuedIds = new Set(queued.map((row) => row.agentId));

  return candidates.filter((entry) => {
    const phone = toE164(entry.phone);
    return (
      !takenAgents.has(entry.agentId) &&
      !(phone && takenPhones.has(phone)) &&
      !contactedIds.has(entry.agentId) &&
      !(phone && threadPhones.has(phone)) &&
      !queuedIds.has(entry.agentId)
    );
  });
}

/**
 * The ordered candidate list for a market: cold Photo, Video and Backup cards
 * (never Agents you know, Texted before or Unlikely), merged with newly
 * licensed agents so every third slot is a new agent while both lists have
 * items. One entry per agent and per normalized phone.
 *
 * Already-reached agents are removed *before* the `limit` cut. The board still
 * lists people who were only emailed, and it can briefly list someone texted
 * since the last rebuild; cutting first let those names fill the saved queue,
 * which `getColdQueue` then filtered away — leaving the line with nothing to
 * send while real untexted leads sat just past slot 60.
 */
export async function listColdQueue(
  marketKey: string,
  limit = 60,
  options?: { readOnly?: boolean }
): Promise<ColdQueueEntry[]> {
  const [board, newAgents] = await Promise.all([
    getLeadsBoard({ market: marketKey, cardPhotosOnly: true, readOnly: options?.readOnly }),
    getNewAgentLeads(marketKey, { readOnly: options?.readOnly }),
  ]);

  const listings: ColdQueueEntry[] = [];
  for (const section of ["photo", "video", "backup"] as const) {
    for (const group of board.sections[section]) {
      const agent = group.agent;
      // The agent row is what eligibility checks (and what gets texted), so a
      // listing whose phone only exists on the listing row isn't a candidate.
      if (!agent?.id || !agent.phone) continue;
      listings.push({
        kind: "listing",
        agentId: agent.id,
        agentName: agent.name ?? group.best.agentName ?? "",
        phone: agent.phone,
        listingId: group.best.id,
        address: group.best.address,
        city: group.best.city,
        price: group.best.price,
        photo: group.best.photos?.[0] ?? null,
        badge: board.near.has(group.key) ? "Near shoot" : SECTION_BADGE[section],
        score: group.best.score,
      });
    }
  }

  const freshAgents: ColdQueueEntry[] = newAgents
    .filter((lead) => lead.agent.id && lead.agent.phone)
    .map((lead) => ({
      kind: "new_agent",
      agentId: lead.agent.id,
      agentName: lead.agent.name ?? "",
      phone: lead.agent.phone as string,
      listingId: null,
      address: null,
      city: lead.agent.homeCity,
      price: null,
      photo: null,
      badge: "New agent",
      score: null,
    }));

  const seenAgentIds = new Set<string>();
  const seenPhones = new Set<string>();
  const queue: ColdQueueEntry[] = [];
  let listingIndex = 0;
  let newAgentIndex = 0;
  let slot = 0;

  while (listingIndex < listings.length || newAgentIndex < freshAgents.length) {
    // Slots 3, 6, 9… (zero-based 2, 5, 8…) are new agents while both lists have
    // something left; then the remaining list fills in.
    const takeNewAgent =
      newAgentIndex < freshAgents.length &&
      (listingIndex >= listings.length || slot % 3 === 2);
    const candidate = takeNewAgent ? freshAgents[newAgentIndex++] : listings[listingIndex++];

    const phoneKey = normalizePhone(candidate.phone);
    if (seenAgentIds.has(candidate.agentId) || seenPhones.has(phoneKey)) continue;

    seenAgentIds.add(candidate.agentId);
    seenPhones.add(phoneKey);
    queue.push(candidate);
    slot++;
  }

  return (await removeReached(queue)).slice(0, limit);
}

/** Rebuild a line's saved queue once it's this old (the board read is ~3 MB). */
const SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The line's cold queue, from its saved snapshot when that's under an hour
 * old, else rebuilt from the leads board and saved. Already-reached entries
 * (texted or called, never emailed) are dropped, so a stale snapshot never
 * offers the same person twice and dead entries don't block the head of the
 * queue.
 */
export async function getColdQueue(
  line: ImessageLine,
  options?: { forceRefresh?: boolean; now?: Date }
): Promise<ColdQueueEntry[]> {
  if (!line.marketKey) return [];
  const now = options?.now ?? new Date();
  let queue = line.queueSnapshot as ColdQueueEntry[] | null;
  const fresh =
    queue && line.queueSnapshotAt && now.getTime() - line.queueSnapshotAt.getTime() < SNAPSHOT_MAX_AGE_MS;
  if (!fresh || options?.forceRefresh) {
    // The daily plan (plan.ts): template mix + freshness ranking. Dynamic
    // import: plan.ts imports this module.
    const { buildColdPlan } = await import("./plan");
    queue = await buildColdPlan(line, now);
    await db
      .update(imessageLines)
      .set({ queueSnapshot: queue, queueSnapshotAt: now })
      .where(eq(imessageLines.id, line.id));
  }
  if (!queue || queue.length === 0) return [];

  return removeReached(queue);
}

/** The listing is still an open lead: status "new" and not booked. */
async function listingStillOpen(listingId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: listings.id })
    .from(listings)
    .where(
      and(
        eq(listings.id, listingId),
        eq(listings.status, "new"),
        notExists(db.select({ one: sql`1` }).from(bookings).where(eq(bookings.listingId, listings.id)))
      )
    );
  return !!row;
}

/**
 * Claims the first eligible lead in the line's market and writes its outbox
 * row as `sending`. The insert re-checks that no outbox row exists for the
 * agent or phone (`INSERT … SELECT … WHERE NOT EXISTS`), so two lines can't
 * claim the same person between the eligibility read and the write. A
 * multi-text template stores its per-part typing pauses on the row.
 */
export async function claimNextCold(
  line: ImessageLine
): Promise<{ id: string; to: string; parts: string[]; delays: number[] } | null> {
  if (!line.marketKey) return null;

  const queue = await getColdQueue(line);
  const graph = await loadColdOutreachSpec();
  const now = new Date();
  let checks = 0;

  for (const entry of queue) {
    if (checks >= MAX_ELIGIBILITY_CHECKS) break;
    const to = toE164(entry.phone);
    if (!to) continue;

    checks++;
    if (entry.kind === "listing" && entry.listingId && !(await listingStillOpen(entry.listingId))) continue;
    const eligibility = await coldEligibility(entry.agentId, to);
    if (!eligibility.ok) continue;

    let rendered: RenderedColdText | null = null;
    if (graph) {
      let skipped = false;
      try {
        const facts = await coldQueueFacts(entry);
        const decision = decideColdTemplate(graph, facts, now);
        if ("skip" in decision) skipped = true;
        // Bad Photos is off for automated sends (mix.ts): Backup Option instead.
        // Also covers snapshots saved before the plan remapped it.
        else rendered = await renderGraphText(entry, automatedColdTemplate(decision.template));
      } catch (err) {
        // Never stop cold sending because of the graph: this lead falls back
        // to the legacy picker exactly as if the engine were off.
        console.error(
          `coldOutreach pick: cold_outreach graph failed for ${entry.kind} lead ${entry.agentId}; falling back to legacy`,
          err
        );
        rendered = await renderLegacyText(entry);
      }
      // A deliberate graph skip moves on to the next lead and has already
      // counted toward MAX_ELIGIBILITY_CHECKS like an ineligible lead.
      if (skipped) continue;
    } else {
      rendered = await renderLegacyText(entry);
    }
    if (!rendered) continue;

    const delays = partDelaysMs(rendered.parts);
    const inserted = await db.execute<{
      id: string;
      recipient_phone: string;
      parts: string[];
      part_delays_ms: number[] | null;
      [key: string]: unknown;
    }>(sql`
      insert into ${imessageOutbox}
        (line_id, kind, agent_id, listing_id, preset_id, variant_id, recipient_phone, parts, part_delays_ms, status, claimed_at, attempts)
      select
        ${line.id}::uuid,
        'auto_cold',
        ${entry.agentId}::uuid,
        ${entry.listingId}::uuid,
        ${rendered.presetId}::uuid,
        ${rendered.variantId}::uuid,
        ${to},
        array[${sql.join(rendered.parts.map((part) => sql`${part}`), sql`, `)}]::text[],
        array[${sql.join(delays.map((delay) => sql`${delay}`), sql`, `)}]::integer[],
        'sending',
        now(),
        1
      where not exists (
        select 1 from ${imessageOutbox} o
         where (o.agent_id = ${entry.agentId}::uuid
            or o.recipient_phone = ${to})
           and not (o.status = 'failed' and o.error in (${sql.join(
             RETRYABLE_COLD_FAILURES.map((error) => sql`${error}`),
             sql`, `
           )}) and o.created_at < now() - make_interval(hours => ${RETRY_COOLDOWN_HOURS}))
      )
      returning id, recipient_phone, parts, part_delays_ms`);

    const row = inserted.rows[0];
    if (!row) continue;
    return { id: row.id, to: row.recipient_phone, parts: row.parts, delays: row.part_delays_ms ?? delays };
  }

  return null;
}
