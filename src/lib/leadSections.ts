// How a new listing is sorted into one of the Leads page's four sections.
//
// Replaces the single photo/price "unlikely" test that used to decide
// everything. That rule demoted anything scoring over 7 under $650k, which on
// real data was 86% of the list — Gemini scores 88 of 163 listings at exactly
// 8, so "score > 7" separated almost nothing. The sections below are the four
// things worth actually texting an agent about, and they partition the list
// exhaustively so no lead silently disappears.
//
// Shared by the Leads page and the AI draft prompt (src/lib/draftMessage.ts),
// so the copy a draft is written for can't disagree with the section the
// listing was found in.

import { and, eq, inArray, max, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  BUILDER_FINGERPRINT,
  DEFAULT_BUILDER_BROKERS,
  DEFAULT_CORPORATE_BROKERS,
  getBuilderBrokerConfig,
  isBuilderBrokerName,
  isCorporateBrokerName,
  matchedBrokerEntry,
  normalizeBrokerName,
  type BuilderBrokerConfig,
} from "@/lib/builderBrokers";
import { getMarkets } from "@/lib/marketsData";
import type { Market, MarketIndex } from "@/lib/markets";
import { agentInteractions, agents, listings, messageSends, type Listing } from "@/db/schema";

export type LeadSection = "photo" | "video" | "backup" | "texted" | "unlikely";

/** "Listed or relisted in the last two weeks, or took a price cut recently." */
export const LEAD_FRESH_DAYS = 14;

/** Under this, a shoot isn't worth the drive. */
export const LEAD_MIN_PRICE = 250_000;
/** Land is a drone-only shoot, and acreage worth flying sits well under the house floor. */
export const LAND_MIN_PRICE = 100_000;

/** Below the floor for its kind: land ("LOT", Zillow's homeType) has its own, lower one. */
export function isUnderPriceFloor(price: number | null | undefined, homeType: string | null | undefined): boolean {
  return price != null && price < (homeType === "LOT" ? LAND_MIN_PRICE : LEAD_MIN_PRICE);
}
/** Over this, a listing wants video rather than a backup-photographer text. */
export const LEAD_VIDEO_PRICE = 750_000;
/**
 * A lead whose agent Lukas texted or called within this many days goes to
 * unlikely, whatever the section — a second text inside a week to someone who
 * hasn't answered the first reads as spam. After a week it comes back, and he
 * checks in again. Emails don't count: nearly everyone got the cold email run.
 */
export const LEAD_RECENT_CONTACT_DAYS = 7;
/** A listing scoring this or better already has photos good enough. */
export const LEAD_GOOD_PHOTO_SCORE = 6;

export const LEAD_SECTION_LABELS: Record<LeadSection, string> = {
  photo: "Photo opportunities",
  video: "Video opportunities",
  backup: "Backup opportunities",
  texted: "Texted before",
  unlikely: "Unlikely matches",
};

/** One line of guidance handed to the AI so its pitch matches the section. */
export const LEAD_SECTION_BRIEFS: Record<LeadSection, string> = {
  photo: "Bad or missing photos — the opening is to offer to shoot the listing properly.",
  video: "High-end listing with good existing photos — the opening is to offer video, not basic photos.",
  backup: "Ordinary listing with photos he's already happy with — do NOT pitch him on photo quality. He's a backup option, and has been: he's busy, his usual person is booked, or he needs a quick turnaround.",
  texted: "He texted or called this agent before, about another listing, and never heard back. Do NOT introduce him again or reuse a first-contact opener — this is a short second touch that picks up from the earlier text, with this new listing as the reason.",
  unlikely: "Do not text this agent about this listing.",
};

/** The listing facts a section decision depends on. */
export interface LeadSectionInput {
  price: number | null;
  homeType?: string | null;
  score: number | null;
  agentId?: string | null;
  agentName?: string | null;
  agentPhone?: string | null;
  brokerName?: string | null;
  /** Where the listing is, for rules that apply in one market only (lib/markets.ts). */
  city?: string | null;
  state?: string | null;
  /**
   * The market key mk.marketFor() placed it in. Markets live in the database
   * now, so this is handed in by whoever has the index; rules that apply in
   * one market only (hasAssignedMediaInMarket) read it and are skipped when
   * it's missing.
   */
  market?: Market | null;
  /** The attached agent's relationship status, when one is resolved. */
  relationshipStatus?: string | null;
  listedAt?: Date | null;
  priceCutAt?: Date | null;
  resurfacedAt?: Date | null;
  /** When Lukas last texted or called the attached agent, if ever (see lastTextByAgent). */
  lastContactedAt?: Date | null;
  /** The attached agent's agents.phone_line_type (lib/phoneLineType.ts), when checked. */
  phoneLineType?: string | null;
  /**
   * The market's `outreach.assignedMediaBrokers` (markets table), when the
   * caller has the index. Empty/missing = the old Portland constant below.
   */
  assignedMediaBrokers?: string[] | null;
  /**
   * Builder-filter facts (builderHardCodes / builderSoftSignals below),
   * handed in by refreshLeadSections from the row. Callers holding only part
   * of a listing (the email-alert card path) pass what they have; a missing
   * fact just means that signal doesn't fire.
   */
  address?: string | null;
  listingUrl?: string | null;
  scoreReasoning?: string | null;
  photoCount?: number | null;
  photos?: string[] | null;
  isComingSoon?: boolean | null;
  /** This agent's listings found in the last BUILDER_AGENT_VOLUME_DAYS, when counted. */
  agentListingCount60d?: number | null;
  /** Active builder/corporate names (lib/builderBrokers.ts); undefined = code defaults. */
  builderBrokers?: string[] | null;
  corporateBrokers?: string[] | null;
}

function daysSince(date: Date | null | undefined): number | null {
  if (!date) return null;
  return Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / (24 * 60 * 60 * 1000)));
}

/**
 * Recently listed, relisted, or repriced. The price-cut arm matters because a
 * cut is exactly when a photographer's offer lands best, and those listings are
 * often weeks old.
 */
export function isLeadFresh(listing: LeadSectionInput): boolean {
  const now = new Date();
  const within = (d: Date | null | undefined) => {
    const age = daysSince(d);
    return age != null && age <= LEAD_FRESH_DAYS && new Date(d!).getTime() <= now.getTime();
  };
  return within(listing.listedAt) || within(listing.resurfacedAt) || within(listing.priceCutAt);
}

/** Nobody to contact: no linked row, and no name or phone on the listing itself. */
export function hasNoAgent(listing: LeadSectionInput): boolean {
  return (
    listing.agentId == null &&
    !(listing.agentName ?? "").trim() &&
    !(listing.agentPhone ?? "").trim()
  );
}

/**
 * Builder & corporate excludes (2026-12-17, from an audit of the 8,507
 * listings found in the previous 60 days). Builders list differently from
 * agents everywhere — community URLs, plan names instead of street
 * addresses, $…990 pricing, rendered photos — and their sales reps don't
 * hire photographers, so anything they touch belongs in Unlikely:
 *
 * Hard, any one sends the listing to Unlikely (builderHardCodes):
 * - listing_url contains /community/ (201 in the audit window)
 * - address contains the word "Plan" (206; "\bplan\b", so "Plantation" and
 *   "Plano" never fire — every hit in the data is a builder plan name)
 * - broker_name is a builder: a name from the editable `builder_brokers`
 *   table (lib/builderBrokers.ts; Lennar, Sekisui House, Pulte, KB Home,
 *   Taylor Morrison, Tri Pointe, K. Hovnanian, Beazer…) or a generic
 *   builder fingerprint ("… Homes, Inc.", "… Construction"). Normalized
 *   before matching, so "SEKISUI HOUSE PNW, INC." and "…, INC" are one.
 * - broker_name is a corporate seller with no agent to win (Opendoor,
 *   Redfin — the table's "corporate" kind; Redfin books its agents' media
 *   centrally, Lukas 2026-10-09, and Opendoor is the same shape).
 *
 * Soft (builderSoftSignals): weaker builder fingerprints that only count
 * together — at least BUILDER_SOFT_SIGNAL_THRESHOLD of them, including at
 * least one strong one (rendering, no house number, address keyword, agent
 * volume), sends the listing to Unlikely. Two weak signals ($…990/999
 * pricing and few-photos-coming-soon) together are not enough: both have
 * high base rates among normal listings (710 and 136 of 8,507 in the audit)
 * and photo_count is a snapshot from when the listing was found that goes
 * stale (16757 SW Rogue River Ter still reads 1 photo / coming soon long
 * after photos landed), so the pair fired on three normal-brokerage
 * listings and no identifiable builder in the audit replay.
 *
 * Which rule fired is stored on the listing (unlikely_reason) so any
 * exclusion can be audited; scripts/builder-filter-audit.mts replays these
 * rules over the last 60 days and prints samples both ways.
 */

export function isBuilderListing(
  brokerName: string | null | undefined,
  builderNames?: readonly string[] | null
): boolean {
  return isBuilderBrokerName(brokerName, builderNames);
}

export function hasInHouseMedia(
  brokerName: string | null | undefined,
  corporateNames?: readonly string[] | null
): boolean {
  return isCorporateBrokerName(brokerName, corporateNames);
}

/** Window the builder-agent volume signal counts over. */
export const BUILDER_AGENT_VOLUME_DAYS = 60;
/** Same-agent listings in that window that count as the volume signal (with a builder-ish broker). */
export const BUILDER_AGENT_VOLUME_THRESHOLD = 15;
/** Soft builder signals needed to send a listing to Unlikely. */
export const BUILDER_SOFT_SIGNAL_THRESHOLD = 2;

/**
 * The soft signals strong enough to anchor an exclusion. The other two
 * (price_990_999, few_photos_coming_soon) are weak: common among normal
 * listings, and the photo one rests on a snapshot that goes stale. A weak
 * signal still counts toward the threshold next to a strong one (rendering
 * + $…999 is the classic builder pair) — it just can't be one of two weaks.
 */
export const BUILDER_STRONG_SIGNALS = [
  "rendering",
  "no_house_number",
  "address_keyword",
  "agent_volume_builder_broker",
] as const;

const PLAN_ADDRESS_RE = /\bplan\b/i;
const ADDRESS_KEYWORD_RE = /\b(lots?|phase|residences?|collections?)\b/i;
const RENDERING_RE = /\brender\w*/i;

function builderConfigOf(
  listing: Pick<LeadSectionInput, "builderBrokers" | "corporateBrokers">
): BuilderBrokerConfig {
  return {
    builders: listing.builderBrokers ?? DEFAULT_BUILDER_BROKERS,
    corporates: listing.corporateBrokers ?? DEFAULT_CORPORATE_BROKERS,
  };
}

/** The hard builder/corporate excludes that fire on this listing, as reason codes. */
export function builderHardCodes(listing: LeadSectionInput): string[] {
  const codes: string[] = [];
  if (listing.listingUrl?.includes("/community/")) codes.push("community_url");
  if (PLAN_ADDRESS_RE.test(listing.address ?? "")) codes.push("plan_address");
  const config = builderConfigOf(listing);
  const entry = matchedBrokerEntry(listing.brokerName, config.builders);
  if (entry) codes.push(`builder_broker:${entry}`);
  else if (listing.brokerName && BUILDER_FINGERPRINT.test(listing.brokerName)) codes.push("builder_broker:fingerprint");
  const corporate = matchedBrokerEntry(listing.brokerName, config.corporates);
  if (corporate) codes.push(`corporate_broker:${corporate}`);
  return codes;
}

/** The soft builder signals present on this listing (see the header comment above). */
export function builderSoftSignals(listing: LeadSectionInput): string[] {
  const signals: string[] = [];
  const address = listing.address ?? "";
  // A street address starts with its house number; builder plan/lot
  // addresses ("The 1609 Plan, Laurel Woods", "Wendling Rd") don't. Only
  // counts when an address is known at all.
  if (address.trim() && !/^\s*\d/.test(address)) signals.push("no_house_number");
  if (RENDERING_RE.test(listing.scoreReasoning ?? "")) signals.push("rendering");
  // Builders price at $709,990; agents do too (710 of 8,507 in the audit),
  // which is why this is only ever one signal of two.
  if (listing.price != null && (listing.price % 1000 === 990 || listing.price % 1000 === 999)) signals.push("price_990_999");
  // A rep moving 15+ builder listings in 60 days is a sales office, not an
  // agent choosing a photographer. The builder-ish broker is required so a
  // busy normal agent (a team lead at 20+ under a regular brokerage) never
  // trips it on volume alone.
  const config = builderConfigOf(listing);
  if (
    (listing.agentListingCount60d ?? 0) >= BUILDER_AGENT_VOLUME_THRESHOLD &&
    isBuilderBrokerName(listing.brokerName, config.builders)
  ) {
    signals.push("agent_volume_builder_broker");
  }
  if (ADDRESS_KEYWORD_RE.test(address)) signals.push("address_keyword");
  const photoCount = listing.photoCount ?? listing.photos?.length ?? null;
  if (photoCount != null && photoCount <= 3 && listing.isComingSoon) signals.push("few_photos_coming_soon");
  return signals;
}

/** Enough soft signals together: at least the threshold count, at least one of them strong. */
export function builderSoftExcluded(listing: LeadSectionInput): boolean {
  const signals = builderSoftSignals(listing);
  return (
    signals.length >= BUILDER_SOFT_SIGNAL_THRESHOLD &&
    signals.some((s) => (BUILDER_STRONG_SIGNALS as readonly string[]).includes(s))
  );
}

/** Excluded as a builder/corporate listing: a hard rule, or enough soft signals together. */
export function isBuilderExcluded(listing: LeadSectionInput): boolean {
  return builderHardCodes(listing).length > 0 || builderSoftExcluded(listing);
}

/** Broker/agent-name key for the volume counts: case- and spacing-insensitive. */
export function agentNameKey(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * How many listings found in the last BUILDER_AGENT_VOLUME_DAYS carry each of
 * the given agent names (normalized like agentNameKey). One grouped query for
 * the names a refresh batch actually contains.
 */
export async function agentListingCounts60d(
  names: (string | null | undefined)[]
): Promise<Map<string, number>> {
  const wanted = [...new Set(names.map(agentNameKey).filter(Boolean))];
  if (wanted.length === 0) return new Map();
  const since = new Date(Date.now() - BUILDER_AGENT_VOLUME_DAYS * 24 * 60 * 60 * 1000);
  const keySql = sql`lower(regexp_replace(trim(${listings.agentName}), '[[:space:]]+', ' ', 'g'))`;
  const rows = await db.execute<{ key: string; c: number }>(sql`
    select ${keySql} as key, count(*)::int as c
    from ${listings}
    where ${listings.foundAt} >= ${since}
      and ${listings.agentName} is not null
      and ${keySql} in (${sql.join(wanted.map((w) => sql`${w}`), sql`, `)})
    group by 1`);
  return new Map(rows.rows.map((r) => [r.key, r.c]));
}

/**
 * Berkshire Hathaway HomeServices NW Real Estate in Portland assigns its
 * agents a photographer from the main office (Lukas, 2026-11-12, after
 * texting Tim Sellers), so its Portland-market listings are Unlikely. Only
 * the Portland market: the same company's coast office (Netarts) and other
 * Berkshire Hathaway franchises aren't known to work that way. Unlike
 * hasInHouseMedia, these still sync in; they just aren't pitched.
 *
 * The list lives on the market row now (`markets.outreach.assignedMediaBrokers`,
 * backfilled for Portland by scripts/backfill-markets.mts); the constant below
 * is the fallback while that column is empty. The market key comes from
 * mk.marketFor() on the caller's side; a fresh section decision without one
 * skips the rule rather than guessing.
 */
const PORTLAND_ASSIGNED_MEDIA_BROKER = /\bberkshire hathaway home\s?services (nw|northwest)\b/i;

export function hasAssignedMediaInMarket(
  listing: Pick<LeadSectionInput, "brokerName">,
  market: Market | null | undefined,
  assignedMediaBrokers?: string[] | null
): boolean {
  const broker = listing.brokerName?.trim();
  if (!broker) return false;
  const configured = (assignedMediaBrokers ?? []).map(normalizeBrokerName).filter(Boolean);
  if (configured.length > 0) {
    const normalized = normalizeBrokerName(broker);
    return configured.some((b) => normalized.includes(b));
  }
  return PORTLAND_ASSIGNED_MEDIA_BROKER.test(broker) && market === "portland";
}

/**
 * Twilio line types that aren't a person's cell (Lukas, 2026-11-30): in
 * Sacramento every reply came from a "mobile" number and none from these
 * (toll-free switchboards, Salesforce / RingCentral / Twilio texting lines).
 * "unknown" isn't here: several of those took iMessage, so they're phones.
 */
const NOT_CELL_LINE_TYPES = new Set([
  "landline", "fixedVoip", "nonFixedVoip", "tollFree", "invalid", "premium", "sharedCost", "uan", "voicemail", "pager",
]);

export function isNotCellLine(type: string | null | undefined): boolean {
  return !!type && NOT_CELL_LINE_TYPES.has(type);
}

/** Texted or called inside the last LEAD_RECENT_CONTACT_DAYS. */
export function isRecentlyTexted(lastTextedAt: Date | null | undefined): boolean {
  const age = daysSince(lastTextedAt);
  return age != null && age < LEAD_RECENT_CONTACT_DAYS;
}

/**
 * Every unlikely rule that fires on this listing, as reason codes (stored on
 * listings.unlikely_reason by refreshLeadSections). Empty = not unlikely.
 * Under the floor, land, unreachable, a builder/corporate listing (hard
 * rules, or soft signals in combination — builderHardCodes /
 * builderSoftSignals above), a brokerage that handles its own media, or the
 * agent already turned us down / never replied.
 */
export function unlikelyReasons(listing: LeadSectionInput): string[] {
  const reasons: string[] = [];
  // All land ("LOT") is Unlikely for now (Lukas, 2026-11-13), whatever the price.
  if (listing.homeType === "LOT") reasons.push("lot");
  if (isUnderPriceFloor(listing.price, listing.homeType)) reasons.push("under_price_floor");
  if (hasNoAgent(listing)) reasons.push("no_agent");
  reasons.push(...builderHardCodes(listing));
  if (builderSoftExcluded(listing)) reasons.push(`soft_builder:${builderSoftSignals(listing).join("+")}`);
  if (hasAssignedMediaInMarket(listing, listing.market, listing.assignedMediaBrokers)) reasons.push("assigned_media_broker");
  // The number on file isn't a cell (a switchboard, a brokerage texting line):
  // a cold text there reaches nobody. Cold agents only — someone he knows is
  // reached some other way.
  if ((listing.relationshipStatus ?? "cold") === "cold" && isNotCellLine(listing.phoneLineType)) reasons.push("not_cell_line");
  // "ignored" is a dead end for outreach exactly like "declined" (they never
  // answered either text), but it is not a no: a reply still warms them up.
  if (listing.relationshipStatus === "declined") reasons.push("declined");
  else if (listing.relationshipStatus === "ignored") reasons.push("ignored");
  return reasons;
}

/** Under the floor, unreachable, a builder, a brokerage that handles its own media, or the agent already turned us down / never replied. */
export function isLeadUnlikely(listing: LeadSectionInput): boolean {
  return unlikelyReasons(listing).length > 0;
}

/**
 * The one place a lead is assigned to a section. Order is the whole design:
 * unlikely is checked first so nothing expensive-looking sneaks past it, and
 * video outranks photo so a $900k listing with a middling score is pitched as
 * video rather than as a rescue job.
 *
 * Unscored listings (score still null because photo scoring hasn't run) are
 * treated as weak photos, which puts them in the photo section — they're fresh
 * by definition if we only just found them, and a "good photos, no evidence"
 * assumption is the riskier one to make in a cold text.
 *
 * The photo boundary is 6: a score of 6 or better counts as photos being fine
 * and belongs in backup/video, and only 5 or below (or unscored) is a photo
 * opportunity.
 *
 * "Texted before" sits between the two contact rules: inside a week the lead
 * waits in unlikely, and after that a still-cold agent's listings collect in
 * texted rather than going back among the people who've never heard from him. A matching floor of 6 is what the preset targeting uses, so the
 * two can never disagree about where the line sits.
 */
/** A listing's section plus, for Unlikely, which rule(s) fired (stored as listings.unlikely_reason). */
export interface LeadSectionDecision {
  section: LeadSection;
  reason: string | null;
}

export function decideLeadSection(listing: LeadSectionInput): LeadSectionDecision {
  const reasons = unlikelyReasons(listing);
  if (reasons.length > 0) return { section: "unlikely", reason: reasons.join(";") };
  const price = listing.price;
  const score = listing.score;
  const fresh = isLeadFresh(listing);
  const goodPhotos = score != null && score >= LEAD_GOOD_PHOTO_SCORE;

  if (isRecentlyTexted(listing.lastContactedAt)) return { section: "unlikely", reason: "recently_texted" };
  // A stranger he has already texted can't get an opener again — every template
  // starts "Hey there, I'm Lukas" and they've had that one. They get their own
  // section whatever the listing looks like. People who answered are warm or
  // better by now and keep the section the listing earns.
  //
  // HARD RULE (Lukas, 2026-11-10): texted-before leads go in "Texted before"
  // and nowhere else. Nothing built on top of the sections may pull them into
  // another one: no new Leads-page grouping (like "Near your shoots"), and no
  // template targeting another section. See docs/AGENT-GUIDE.md, hard rule 5.
  if (listing.lastContactedAt && (listing.relationshipStatus ?? "cold") === "cold") return { section: "texted", reason: null };
  if (!goodPhotos && fresh) return { section: "photo", reason: null };
  if (price != null && price > LEAD_VIDEO_PRICE && goodPhotos && fresh) return { section: "video", reason: null };
  return { section: "backup", reason: null };
}

export function leadSection(listing: LeadSectionInput): LeadSection {
  return decideLeadSection(listing).section;
}

/** Convenience for a full listings row plus its resolved agent. */
export function leadSectionForListing(
  listing: Listing,
  relationshipStatus?: string | null,
  market?: Market | null
): LeadSection {
  return leadSection({ ...listing, relationshipStatus, market });
}

/** Display order on the Leads page, most actionable first. */
export const LEAD_SECTION_ORDER: LeadSection[] = ["photo", "video", "backup", "texted", "unlikely"];

/**
 * Recomputes and stores listings.leadSection (and listings.unlikelyReason,
 * which rule fired) for the given ids, and returns how many actually moved.
 * Called wherever the inputs that decide a section
 * change — a price cut, a photo score landing, an agent being linked or
 * declined — because a stored column is only useful if it's kept honest, and a
 * section that silently went stale would mis-route every message
 * recommendation built on it.
 *
 * Bulk by design: the whole point is to avoid one write per listing on the
 * leads page, so callers hand over every id they just touched. Returns every
 * listing's settled section, so the Leads page can bucket straight from it.
 */
export async function refreshLeadSections(
  ids: string[],
  mk?: MarketIndex,
  options?: { readOnly?: boolean; brokerConfig?: BuilderBrokerConfig }
): Promise<Map<string, LeadSection>> {
  if (ids.length === 0) return new Map();
  // The index is passed in when the caller already has one (the Leads page);
  // otherwise read it here. getMarkets() is React-cached, so this is one read
  // per request however many callers ask.
  const index = mk ?? (await getMarkets());
  const brokerConfig = options?.brokerConfig ?? (await getBuilderBrokerConfig());
  const rows = await db
    .select({
      id: listings.id,
      leadSection: listings.leadSection,
      unlikelyReason: listings.unlikelyReason,
      price: listings.price,
      homeType: listings.homeType,
      score: listings.score,
      agentId: listings.agentId,
      agentName: listings.agentName,
      agentPhone: listings.agentPhone,
      brokerName: listings.brokerName,
      address: listings.address,
      listingUrl: listings.listingUrl,
      scoreReasoning: listings.scoreReasoning,
      photoCount: listings.photoCount,
      photos: listings.photos,
      isComingSoon: listings.isComingSoon,
      city: listings.city,
      state: listings.state,
      listedAt: listings.listedAt,
      priceCutAt: listings.priceCutAt,
      resurfacedAt: listings.resurfacedAt,
      relationshipStatus: agents.relationshipStatus,
      phoneLineType: agents.phoneLineType,
    })
    .from(listings)
    .leftJoin(agents, eq(listings.agentId, agents.id))
    .where(inArray(listings.id, ids));

  const [lastContact, agentCounts] = await Promise.all([
    lastTextByAgent(rows.map((r) => r.agentId).filter((id): id is string => id != null)),
    agentListingCounts60d(rows.map((r) => r.agentName)),
  ]);

  // decideLeadSection() rather than leadSectionForListing(): this is a projected
  // row, not a full Listing, and the section rules only ever read these fields.
  const decided = rows.map((r) => {
    const market = index.marketFor({ city: r.city, state: r.state });
    const decision = decideLeadSection({
      ...r,
      market,
      assignedMediaBrokers: index.get(market)?.outreach.assignedMediaBrokers ?? null,
      relationshipStatus: r.relationshipStatus,
      lastContactedAt: r.agentId ? lastContact.get(r.agentId) ?? null : null,
      agentListingCount60d: agentCounts.get(agentNameKey(r.agentName)) ?? null,
      builderBrokers: brokerConfig.builders,
      corporateBrokers: brokerConfig.corporates,
    });
    return { id: r.id, section: decision.section, reason: decision.reason };
  });
  if (options?.readOnly) return new Map(decided.map((r) => [r.id, r.section]));
  const changed = decided.filter((r) => {
    const stored = rows.find((x) => x.id === r.id);
    return (stored?.leadSection ?? null) !== r.section || (stored?.unlikelyReason ?? null) !== r.reason;
  });
  // Sequential rather than a batched transaction: the counts involved are tens
  // per sync, and this keeps the write obviously correct.
  for (const row of changed) {
    await db
      .update(listings)
      .set({ leadSection: row.section, unlikelyReason: row.reason })
      .where(eq(listings.id, row.id));
  }
  return new Map(decided.map((r) => [r.id, r.section]));
}

/**
 * When Lukas last texted or called each agent: SMS sends plus outbound text and
 * call interactions (including ones still pending confirmation, since the text
 * most likely went). Emails and their replies don't count — see
 * LEAD_RECENT_CONTACT_DAYS.
 */
export async function lastTextByAgent(agentIds: string[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return out;
  const [sends, interactions] = await Promise.all([
    db
      .select({ agentId: messageSends.agentId, at: max(messageSends.sentAt) })
      .from(messageSends)
      .where(and(inArray(messageSends.agentId, ids), eq(messageSends.channel, "sms")))
      .groupBy(messageSends.agentId),
    db
      .select({ agentId: agentInteractions.agentId, at: max(agentInteractions.occurredAt) })
      .from(agentInteractions)
      .where(
        and(
          inArray(agentInteractions.agentId, ids),
          eq(agentInteractions.direction, "outbound"),
          inArray(agentInteractions.channel, ["text", "call"])
        )
      )
      .groupBy(agentInteractions.agentId),
  ]);
  for (const row of [...sends, ...interactions]) {
    if (!row.agentId || !row.at) continue;
    const at = new Date(row.at);
    const current = out.get(row.agentId);
    if (!current || at > current) out.set(row.agentId, at);
  }
  return out;
}
