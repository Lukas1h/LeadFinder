import { db } from "@/db";
import { listings, searchSources, agents, type NewListing } from "@/db/schema";
import { fetchNewListings, fetchAgentInfo, type AgentInfo } from "@/lib/zillapi";
import { fetchCompassAgent } from "@/lib/compass";
import { scorePhotos } from "@/lib/photoScore";
import { notifyNewListings, notifyWarmListings } from "@/lib/push";
import { FEW_PHOTOS_THRESHOLD, WARM_AGENT_STATUSES } from "@/lib/pipeline";
import { linkListingToAgent } from "@/lib/agentIdentity";
import { isUnderPriceFloor, builderHardCodes, refreshLeadSections } from "@/lib/leadSections";
import { getBuilderBrokerConfig } from "@/lib/builderBrokers";
import { dropDuplicateListings } from "@/lib/listingDedupe";
import { geocodeListings } from "@/lib/geocode";
import { isLive } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";

const MAX_ITEMS_PER_SOURCE = 50;
// Kept low deliberately: scorePhotos' vision calls can each run 20k+
// tokens for a photo-heavy listing (see MAX_PHOTOS_TO_SCORE in
// photoScore.ts), and firing too many at once burns through the vision
// API's per-minute budget — a batch of 5 concurrent scores is what caused
// several listings in one Refresh to silently come back with no score.
const ENRICHMENT_CONCURRENCY = 2;

// scorePhotos already retries transient errors internally (see
// MAX_ATTEMPTS there), but a listing that still comes back null after that
// was previously stuck that way forever — fixing it took a one-off manual
// SQL backfill (see the 2026-09-05 commit that introduced
// FEW_PHOTOS_THRESHOLD gating above; the 2026-09-09 OpenAI->Gemini move in
// photoScore.ts hit the same thing again, from what looks like the fresh
// GEMINI_API_KEY needing a few minutes to fully activate right after
// setup — confirmed the integration itself is fine by replaying the exact
// failed request against the real key once it'd had time to settle).
// retryMissingPhotoScores below automates that backfill as a sweep run
// from runSync, so both the daily cron and the manual Refresh button
// self-heal recently-failed scores instead of leaving them null until
// someone notices and fixes it by hand.
//
// Widened on 2026-10-10 after the Gemini account ran out of credit for a day
// and a half: 120 listings came in unscored, and at 20 a day in no particular
// order (and nothing older than three days) most of them would never have been
// picked up. Newest first now, since those are the ones still being worked,
// and also run from the email-alert webhook so a backlog drains through the
// day instead of waiting on the one daily cron.
const SCORE_RETRY_WINDOW_DAYS = 7;
const SCORE_RETRY_LIMIT = 40;

// Same failure mode as the photo-score retry above, for agent info instead:
// insertAndEnrichListings only enriches rows it just inserted (Postgres's
// ON CONFLICT DO NOTHING + .returning() never returns a row that already
// existed), so a listing left with no agentPhone by a sync that ran out of
// Zillapi budget mid-run stayed that way forever — clicking Refresh again
// re-fetched the search results but silently skipped enrichment for
// anything already in the DB. retryMissingAgentInfo sweeps for those and
// retries, same bounded window/limit shape as the score retry so a
// listing whose agent is genuinely unfetchable doesn't burn a credit on
// every single sync run.
const AGENT_RETRY_WINDOW_DAYS = 3;
const AGENT_RETRY_LIMIT = 20;

type AgentLookup = AgentInfo & { agentEmail: string | null };

/**
 * Finds a listing's agent. Zillapi costs a credit and can't name the agent on
 * Oregon Datashare listings (Medford, Grants Pass, Bend: it only has the
 * brokerage), while Compass is free and does — see src/lib/compass.ts. So
 * Compass fills whatever Zillapi leaves blank, and `zillapi` says where the
 * paid lookup goes: "never" when the caller already fetched the full listing,
 * "last" otherwise, so Compass is always tried before spending a credit.
 * ("first" was the default for search results until 2026-10-17, when Zillapi
 * top-ups had reached about $10 a month.)
 */
async function lookUpAgent(
  row: { zpid: string; address: string | null; city: string | null; state?: string | null; price: number | null },
  zillapi: "first" | "last" | "never"
): Promise<AgentLookup> {
  let result: AgentLookup = { agentName: null, agentPhone: null, brokerName: null, agentEmail: null };
  const merge = (found: Partial<AgentLookup> | null) => {
    if (!found) return;
    for (const [key, value] of Object.entries(found)) {
      if (value) result = { ...result, [key]: value };
    }
  };

  if (zillapi === "first") merge(await fetchAgentInfo(row.zpid));
  if (!result.agentPhone) merge(await fetchCompassAgent(row).catch(() => null));
  if (!result.agentPhone && zillapi === "last") merge(await fetchAgentInfo(row.zpid));
  return result;
}

export interface SyncResult {
  fetched: number;
  inserted: number;
  // Sources whose Zillapi call failed this run (name + error) — the rest of
  // the sync still ran; see runSync.
  failedSources: { name: string; error: string }[];
}

/**
 * Pulls new listings from every enabled search source and enriches
 * newly-inserted ones with agent info + an AI photo score. Shared by the
 * daily cron route and the manual "Refresh" button — same cost either way
 * (1 Zillapi credit per listing *returned* per source, even ones we
 * already have and skip inserting). Each source is its own bbox/filters
 * and its own Zillapi call, run in parallel — see the Settings page for
 * managing sources. Sources tied to a paused or killed market are skipped
 * before any of that, so a market Lukas isn't working costs nothing.
 */
export async function runSync(): Promise<SyncResult> {
  const [allSources, mk] = await Promise.all([
    db.select().from(searchSources).where(eq(searchSources.enabled, true)),
    getMarkets(),
  ]);
  // A paused or killed market's sources are skipped: its listings still land
  // in it (lib/markets.ts), but Lukas isn't working it, so the Zillapi credits
  // would buy leads with no outreach behind them. A source with no market
  // still syncs.
  const sources = allSources.filter((source) => {
    const market = source.market ? mk.get(source.market) : null;
    if (!market || isLive(market)) return true;
    console.warn(`runSync: source "${source.name}" skipped: its market "${market.key}" is ${market.status}.`);
    return false;
  });

  // allSettled, not all: with ~10 sources, one bad call (a Zillapi 5xx, a
  // malformed filter, running out of credits mid-run) used to reject the
  // whole Promise.all and throw away every other source's results too.
  const settled = await Promise.allSettled(
    sources.map(async (source) => {
      // A new market's source fills its tab during the start-up window: while
      // fullUntil is in the future it pulls every listing (not just coming
      // soon), then falls back to comingSoonOnly on its own once the window
      // closes — the Zillow email alerts have warmed up by then (see
      // searchSources.fullUntil in src/db/schema.ts).
      const now = new Date();
      const fullUntil = source.fullUntil;
      const inStartupWindow = fullUntil != null && now < fullUntil;
      if (inStartupWindow) {
        console.info(
          `runSync: source ${source.name} in start-up window until ${fullUntil.toISOString()}: fetching every listing`
        );
      }
      const comingSoonOnly = source.comingSoonOnly && !inStartupWindow;

      const results = await fetchNewListings({
        bbox: source.bbox,
        priceMin: source.priceMin,
        priceMax: source.priceMax,
        homeTypes: source.homeTypes,
        comingSoonOnly,
        keywords: source.keywords,
        maxItems: MAX_ITEMS_PER_SOURCE,
      });
      return results.map((l) => ({ ...l, sourceLabel: source.name }));
    })
  );

  const failedSources: SyncResult["failedSources"] = [];
  const fetched = settled.flatMap((result, i) => {
    if (result.status === "fulfilled") return result.value;
    const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
    console.error(`runSync: source "${sources[i].name}" failed:`, error);
    failedSources.push({ name: sources[i].name, error });
    return [];
  });

  const inserted = await insertAndEnrichListings(fetched);
  await Promise.all([retryMissingAgentInfo(), retryMissingPhotoScores()]);
  return { fetched: fetched.length, inserted, failedSources };
}

/**
 * Re-attempts fetchAgentInfo for recently-found listings that still have no
 * agentPhone — see the comment on AGENT_RETRY_WINDOW_DAYS above for why
 * this exists.
 */
async function retryMissingAgentInfo(): Promise<number> {
  const cutoff = new Date(Date.now() - AGENT_RETRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const brokerConfig = await getBuilderBrokerConfig();
  const candidates = await db
    .select({
      id: listings.id,
      zpid: listings.zpid,
      address: listings.address,
      listingUrl: listings.listingUrl,
      city: listings.city,
      state: listings.state,
      price: listings.price,
      homeType: listings.homeType,
      brokerName: listings.brokerName,
    })
    .from(listings)
    .where(and(isNull(listings.agentPhone), gte(listings.foundAt, cutoff)));

  // Unlikely whoever the agent turns out to be (under the price floor, a
  // builder/corporate hard exclude — community URL, plan address, builder
  // or Opendoor/Redfin broker): not worth a credit. The email-alert path
  // saves these without an agent on purpose.
  const eligible = candidates
    .filter(
      (r) =>
        !isUnderPriceFloor(r.price, r.homeType) &&
        builderHardCodes({ ...r, score: null, builderBrokers: brokerConfig.builders, corporateBrokers: brokerConfig.corporates }).length === 0
    )
    .slice(0, AGENT_RETRY_LIMIT);
  if (eligible.length === 0) return 0;

  let updated = 0;
  for (let i = 0; i < eligible.length; i += ENRICHMENT_CONCURRENCY) {
    const batch = eligible.slice(i, i + ENRICHMENT_CONCURRENCY);
    await Promise.all(
      batch.map(async (row) => {
        const agent = await lookUpAgent(row, "last");
        if (!agent.agentName && !agent.agentPhone && !agent.brokerName) return;

        const update: Record<string, unknown> = {};
        if (agent.agentName) update.agentName = agent.agentName;
        if (agent.agentPhone) update.agentPhone = agent.agentPhone;
        if (agent.brokerName) update.brokerName = agent.brokerName;

        await db.update(listings).set(update).where(eq(listings.id, row.id));
        // Same as the insert path: the agent only just became known, so link
        // the listing to a record now rather than leaving it phone-derived.
        await linkListingToAgent(row.id, agent.agentPhone, agent.agentName, agent.agentEmail);
        updated++;
      })
    );
  }

  if (updated > 0) {
    revalidatePath("/", "layout");
  }

  return updated;
}

/**
 * Re-attempts scorePhotos for recently-found listings that have enough
 * photos to score but still have a null score — see the comment on
 * SCORE_RETRY_WINDOW_DAYS above for why this exists. Bounded to a recent
 * window and a small candidate cap so a listing whose photos are
 * permanently unscoreable (a dead/broken image URL, say) doesn't burn an
 * OpenAI/Gemini call on every single sync run forever.
 */
export async function retryMissingPhotoScores(limit = SCORE_RETRY_LIMIT): Promise<number> {
  const cutoff = new Date(Date.now() - SCORE_RETRY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const candidates = await db
    .select({ id: listings.id, photos: listings.photos })
    .from(listings)
    .where(and(isNull(listings.score), gte(listings.foundAt, cutoff)))
    .orderBy(desc(listings.foundAt));

  const eligible = candidates
    .filter((row) => (row.photos?.length ?? 0) >= FEW_PHOTOS_THRESHOLD)
    .slice(0, limit);
  if (eligible.length === 0) return 0;

  let rescored = 0;
  for (let i = 0; i < eligible.length; i += ENRICHMENT_CONCURRENCY) {
    const batch = eligible.slice(i, i + ENRICHMENT_CONCURRENCY);
    const before = rescored;
    await Promise.all(
      batch.map(async (row) => {
        const result = await scorePhotos(row.photos);
        if (result.score == null) return;
        await db
          .update(listings)
          .set({
            score: result.score,
            scoreReasoning: result.reasoning,
            ...(result.vacant != null ? { photosVacant: result.vacant } : {}),
            ...(result.hasDrone != null ? { photosHaveDrone: result.hasDrone } : {}),
          })
          .where(eq(listings.id, row.id));
        rescored++;
      })
    );
    // A whole batch coming back empty means scoring itself is down (out of
    // credit, a bad key), and the rest would only download photos to fail the
    // same way.
    if (rescored === before) break;
  }

  if (rescored > 0) {
    // A fresh score is the input most likely to move a listing between
    // sections — an unscored one coming back at 8 leaves "photo" entirely — so
    // the stored section is refreshed here rather than going stale until
    // something else happened to touch the row.
    await refreshLeadSections(eligible.map((r) => r.id));
    revalidatePath("/", "layout");
  }

  return rescored;
}

/**
 * Inserts new listings (deduped by zpid via onConflictDoNothing) and, for
 * ones actually new, enriches with agent info + an AI photo score. Shared
 * by the bbox sync above and the AgentMail email-alert webhook — same
 * enrichment either way, only the source of the listing rows differs.
 * Rows that already have agent info (from fetchFullListing, used by the
 * email path) skip the extra fetchAgentInfo lookup rather than paying for
 * a redundant Zillapi credit.
 *
 * notificationUrl overrides where the resulting push notification links to
 * — see the comment on notifyNewListings. Everything defaults to "/".
 */
export async function insertAndEnrichListings(
  candidates: NewListing[],
  options?: {
    notificationUrl?: string;
    /** The rows came from a full listing fetch, so Zillapi has nothing more to say about the agent. */
    agentAlreadyFetched?: boolean;
    /** Agent emails found alongside the rows (Compass has them), by zpid, for the agent record. */
    agentEmails?: Map<string, string>;
  }
): Promise<number> {
  candidates = await dropDuplicateListings(candidates);
  if (candidates.length === 0) return 0;

  const insertedRows = await db
    .insert(listings)
    .values(candidates)
    .onConflictDoNothing({ target: listings.zpid })
    .returning({
      id: listings.id,
      zpid: listings.zpid,
      photos: listings.photos,
      agentPhone: listings.agentPhone,
      agentName: listings.agentName,
      address: listings.address,
      city: listings.city,
      state: listings.state,
      price: listings.price,
    });

  // Which inserted listing ended up attached to which agent record — the same
  // link linkListingToAgent writes below, captured here so the warm-agent
  // check right after is one agents lookup instead of one per listing.
  const agentIdByListing = new Map<string, string>();

  for (let i = 0; i < insertedRows.length; i += ENRICHMENT_CONCURRENCY) {
    const batch = insertedRows.slice(i, i + ENRICHMENT_CONCURRENCY);
    await Promise.all(
      batch.map(async (row) => {
        // Fewer than FEW_PHOTOS_THRESHOLD photos already gets its own
        // "only N photos" badge (see FewPhotosBadge) regardless of score —
        // there's nothing a photo-technique judgment adds for a gallery
        // this thin, so skip the vision call entirely rather than pay for
        // a score nobody needs.
        const enoughPhotosToScore = (row.photos?.length ?? 0) >= FEW_PHOTOS_THRESHOLD;
        const [agent, photoScore] = await Promise.all([
          row.agentPhone ? null : lookUpAgent(row, options?.agentAlreadyFetched ? "never" : "last"),
          enoughPhotosToScore ? scorePhotos(row.photos) : Promise.resolve({ score: null, reasoning: null }),
        ]);

        const update: Record<string, unknown> = {};
        if (agent?.agentName) update.agentName = agent.agentName;
        if (agent?.agentPhone) update.agentPhone = agent.agentPhone;
        if (agent?.brokerName) update.brokerName = agent.brokerName;
        if (photoScore.score != null) update.score = photoScore.score;
        if (photoScore.reasoning) update.scoreReasoning = photoScore.reasoning;
        if ("vacant" in photoScore && photoScore.vacant != null) update.photosVacant = photoScore.vacant;
        if ("hasDrone" in photoScore && photoScore.hasDrone != null) update.photosHaveDrone = photoScore.hasDrone;

        if (Object.keys(update).length > 0) {
          await db.update(listings).set(update).where(eq(listings.id, row.id));
        }

        // Attach the listing to an agent record at import time, so the link
        // exists before anyone tries to message them. resolveAgentId matches an
        // existing contact by name as well as phone, which is what stops a
        // realtor already on file from an email-only import being duplicated
        // here as a brand-new phone-only row.
        const agentId = await linkListingToAgent(
          row.id,
          agent?.agentPhone ?? row.agentPhone,
          agent?.agentName ?? row.agentName,
          agent?.agentEmail ?? options?.agentEmails?.get(row.zpid)
        );
        if (agentId) agentIdByListing.set(row.id, agentId);
      })
    );
  }

  // A new listing from an agent we already have a relationship with is the
  // notification that actually matters (a warm agent just listed something) —
  // push that specifically, and skip the generic "n new leads" count when this
  // fires, since the warm one IS the "go look now" signal.
  const warmNotices: Array<{ agentName: string; relationshipStatus: string; address: string; city: string; url?: string }> = [];
  if (agentIdByListing.size > 0) {
    const warmAgents = await db
      .select({ id: agents.id, name: agents.name, relationshipStatus: agents.relationshipStatus })
      .from(agents)
      .where(
        and(
          inArray(agents.id, [...agentIdByListing.values()]),
          inArray(agents.relationshipStatus, [...WARM_AGENT_STATUSES]),
          isNull(agents.declinedAt),
          isNull(agents.ignoredAt)
        )
      );
    const warmById = new Map(warmAgents.map((a) => [a.id, a]));
    for (const row of insertedRows) {
      const agent = warmById.get(agentIdByListing.get(row.id) ?? "");
      if (!agent) continue;
      warmNotices.push({
        agentName: agent.name ?? row.agentName ?? "",
        relationshipStatus: agent.relationshipStatus,
        address: row.address ?? "",
        city: row.city ?? "",
        url: options?.notificationUrl,
      });
    }
  }

  if (warmNotices.length > 0) {
    await notifyWarmListings(warmNotices);
  } else {
    await notifyNewListings(insertedRows.length, options?.notificationUrl);
  }

  // Map positions for "Shot one near you". Last, so the map lookups don't
  // delay the enrichment, notifications or the response; a geocode that fails
  // (services down, no match) must never break the sync.
  try {
    await geocodeListings(insertedRows.map((row) => row.id));
  } catch (err) {
    console.warn("sync: geocoding the new listings failed:", err);
  }

  if (insertedRows.length > 0) {
    // The cron route and the AgentMail webhook both land here with no
    // Server Action of their own to revalidate on the way out. Pages
    // themselves render fresh on every request now (see the comment in
    // src/app/page.tsx), but the CLIENT-side router cache doesn't
    // know that — 'layout' (not per-page) purges it, so an already-open PWA
    // session doesn't keep serving an older client-cached copy of a page
    // after the server-side data is fresh, which is what made a list page
    // look stale after a Shortcut import before this was added.
    revalidatePath("/", "layout");
  }

  return insertedRows.length;
}
