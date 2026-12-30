import type { PortfolioPrices } from "@/lib/portfolioPrices";
import type { PricingMenu } from "@/lib/pricingMenu";
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  integer,
  bigint,
  numeric,
  real,
  doublePrecision,
  timestamp,
  date,
  boolean,
  jsonb,
  primaryKey,
  customType,
  uniqueIndex,
  index,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { BookingStage } from "@/lib/bookingStages";

// "passed" and "declined" are both dead ends, but they mean opposite things and
// conflating them cost real signal: until 2026-09-22 a single "declined" status
// covered both "Lukas isn't shooting this property" (lead triage, which is the
// overwhelming majority — 468 of the first 501 listings) and "the agent turned
// Lukas down". Because touchAgentDeclined stamped agents.declinedAt off that one
// status, triaging a listing silently marked its agent as a rejection, which is
// how genuinely warm contacts ended up flagged as having said no. Keep them
// distinct: "passed" is Lukas's own call about a property and says nothing about
// the agent; "declined" is the agent's answer and is the only real rejection
// signal in the system.
export const LEAD_STATUSES = [
  "new",
  "saved",
  "contacted",
  "replied",
  "quoted",
  "booked",
  "passed",
  "declined",
  // Texted the agent about themselves, not this property (a "backup
  // photographer" text from a template with pitchesListing off). The listing
  // was only the reason to reach out: it leaves Leads so it isn't texted
  // about twice, but stays out of the Pipeline, and replies move the agent,
  // not the listing.
  "outreach",
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const leadStatusEnum = pgEnum("lead_status", LEAD_STATUSES);

export const listings = pgTable("listings", {
  id: uuid("id").primaryKey().defaultRandom(),
  zpid: text("zpid").notNull().unique(),
  // Other zpids Zillow has used for this same house — from merged duplicate
  // rows and from src/lib/listingDedupe.ts, which recognizes a second zpid by
  // address and folds it in here instead of inserting a twin row.
  altZpids: text("alt_zpids").array(),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  zipcode: text("zipcode"),
  // Map position of the address, for "near" matching (the Shot one near you
  // feed). From the US Census geocoder, OpenStreetMap as fallback
  // (src/lib/geocode.ts). geocodedAt set with lat null = looked up, no match.
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  geocodedAt: timestamp("geocoded_at", { withTimezone: true }),
  geocodeSource: text("geocode_source"),
  price: integer("price"),
  bedrooms: numeric("bedrooms"),
  bathrooms: numeric("bathrooms"),
  livingArea: integer("living_area"),
  homeType: text("home_type"),
  listingUrl: text("listing_url"),
  listedAt: timestamp("listed_at", { withTimezone: true }),
  foundAt: timestamp("found_at", { withTimezone: true }).notNull().defaultNow(),
  photos: text("photos").array(),
  photoCount: integer("photo_count"),
  isComingSoon: boolean("is_coming_soon").notNull().default(false),
  // Zillow search results' has3DModel — an agent with a 3D tour already paid
  // for a media package. Null for rows from before this was captured and for
  // email/manual imports (the /properties detail shape doesn't carry it).
  // Zillow's matching hasVideo flag isn't stored: it came back false on all
  // 20 $2.5M+ Portland listings checked 2026-09-27, so it can't be trusted.
  has3dTour: boolean("has_3d_tour"),
  // Price-cut history for the current time on market — from Zillow price-cut
  // alert emails (free, and the only source for listings already in the DB)
  // and from the /properties priceHistory fetched for new email listings.
  // A cut on a weak-photo listing is the "relaunch with new photos" pitch, so
  // src/lib/priceCuts.ts can put a passed listing back in the leads queue
  // (resurfacedAt) when one arrives. originalPrice is the price at the
  // latest "Listed for sale" event; priceCutCount counts cuts since then
  // (a lower bound when only emails have been seen).
  priceCutAt: timestamp("price_cut_at", { withTimezone: true }),
  priceCutAmount: integer("price_cut_amount"),
  priceCutCount: integer("price_cut_count"),
  originalPrice: integer("original_price"),
  resurfacedAt: timestamp("resurfaced_at", { withTimezone: true }),
  brokerName: text("broker_name"),

  // From Zillapi's GET /v1/properties/{zpid} full details — 1 credit per
  // call (verified via the x-credits-charged response header, even on a
  // repeat call for the same zpid minutes later — the docs' "0 credits on
  // a cache hit" claim didn't hold up). NOT the dedicated /agent
  // sub-resource, which also costs 1 credit and, verified against real
  // listings, never actually returns a phone number despite its docs
  // claiming it does. Fetched once per newly-inserted lead. This is a snapshot
  // of what the source returned, NOT the link to the agent record — agentId
  // below is that.
  agentName: text("agent_name"),
  agentPhone: text("agent_phone"),

  // The authoritative listing -> agent link. Everything used to join these two
  // tables by matching agentPhone against agents.phone, which is a string join
  // on a mutable, optional field: a realtor who changes numbers silently
  // detaches from their own history, 1,111 agents on file have no phone at all
  // (they arrived email-first from a cold-email import) and so could never be
  // reached from a listing, and exact-string matching drifted enough to need
  // digits-only fallbacks in two places. It also made the duplicate-agent bug
  // possible: a listing could not see an email-only contact, so a second row
  // got created for someone already mid-conversation.
  //
  // message_sends.agentId exists for the same reason (see its comment) — this
  // applies that fix to listings. agentName/agentPhone stay for display and as
  // a record of what the source actually returned.
  agentId: uuid("agent_id").references((): AnyPgColumn => agents.id, { onDelete: "set null" }),

  // Lead pipeline: new -> saved -> contacted -> replied -> quoted -> booked,
  // with declined reachable from anywhere (quoted is optional — replied can
  // go straight to booked for an instant close). contactedAt drives
  // follow-up flagging (see getFollowUpAfterDays in src/lib/settings.ts).
  // statusChangedAt updates on every transition (contactedAt only on ones
  // into "contacted") — used to sort the pipeline page by how long a
  // listing has sat in its current state.
  status: leadStatusEnum("status").notNull().default("new"),
  contactedAt: timestamp("contacted_at", { withTimezone: true }),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }),

  // Points at this listing's current/most-recent bookings row (see below) —
  // a listing can be booked more than once over time (reshoots), so this is
  // a pointer to the latest one, not the source of history. bookings.listingId
  // is the reverse FK that gives the full history. Set together with
  // status="booked" whenever a booking is created for this listing.
  bookingId: uuid("booking_id").references((): AnyPgColumn => bookings.id),

  // Manual "come back to this on a specific date" reminder — distinct from
  // the automatic contactedAt-driven follow-up flagging in
  // src/lib/settings.ts, which only fires after Lukas has messaged someone
  // and gone quiet. This is for cases like "the agent said check back
  // Thursday once the house doesn't sell." Surfaced as its own Pipeline
  // section once followUpAt has arrived; followUpNote is optional context
  // shown alongside it.
  followUpAt: timestamp("follow_up_at", { withTimezone: true }),
  followUpNote: text("follow_up_note"),

  // AI photo-quality score (1-10, higher = more clearly professional
  // photography) from Gemini 3.5 Flash-Lite vision, scored once per
  // newly-inserted lead in the sync route. See src/lib/photoScore.ts for
  // the rubric. A
  // LOW score is the valuable lead here — it means the listing likely
  // doesn't have a pro photographer yet.
  // Which Leads-page section this listing sorts into (see lib/leadSections.ts
  // for the rules). Stored rather than derived on every read so preset
  // targeting can filter on it the way it filters score and price, and so the
  // message dialog can recommend a template without recomputing the rules.
  // Recomputed by refreshLeadSections whenever the inputs that decide it
  // change — the price, the photo score, the agent.
  leadSection: text("lead_section"),

  // Which unlikely rule(s) fired, as codes joined by ";", written together
  // with leadSection by refreshLeadSections (lib/leadSections.ts): hard
  // builder excludes ("community_url", "plan_address",
  // "builder_broker:lennar", "corporate_broker:opendoor"), soft builder
  // signals ("soft_builder:price_990_999+rendering"), and the older rules
  // ("lot", "under_price_floor", "no_agent", "assigned_media_broker",
  // "not_cell_line", "declined", "ignored", "recently_texted"). Null when
  // the listing is not unlikely. This is the audit trail for why a listing
  // sits in Unlikely matches — see scripts/builder-filter-audit.mts.
  unlikelyReason: text("unlikely_reason"),

  score: integer("score"),
  scoreReasoning: text("score_reasoning"),
  // Asked in the same photo-scoring call (lib/photoScore.ts), so free: is the
  // home empty (the Virtual staging feed), and is there an aerial in the
  // sampled photos (the Drone shots feed). Null for listings scored before
  // 2026-10-22, which aren't re-scored for this.
  photosVacant: boolean("photos_vacant"),
  photosHaveDrone: boolean("photos_have_drone"),

  // Free-text, edited from the listing detail modal.
  notes: text("notes"),

  // Which source found this listing — a search source's name (e.g.
  // "Eugene") or "Zillow email alert". Set once at insert time, shown in
  // the listing detail modal.
  sourceLabel: text("source_label"),

  // Resolved once via Tavily (see findListingSourceUrl in src/app/actions.ts)
  // and cached here so the "Realtor.com"/"Redfin" buttons on the listing
  // detail modal don't re-spend a credit (and re-pay the lookup latency) on
  // every click — a listing's address never changes, so the result is good
  // forever once found. Null means "not looked up yet, try Tavily"; a
  // failed/no-match lookup is deliberately left null too rather than cached,
  // so a later retry (e.g. once Redfin indexes the listing) can still
  // succeed instead of being stuck on a stale miss.
  realtorUrl: text("realtor_url"),
  redfinUrl: text("redfin_url"),

  // What the MLS says about the listing now ("Pending", "Sold"…), read off
  // its Compass page by the nightly market check (lib/marketStatus.ts) for
  // listings whose agent Lukas knows. Separate from `status` above, which is
  // where the listing sits in his own pipeline. marketStatusAt is when that
  // status took effect (the contract or closing date), not when it was
  // noticed, and going under contract or closing is what puts the agent on
  // the Follow up page as someone to congratulate.
  // When the nightly check saw it go from under contract / pending back to
  // for sale: the deal fell through (lib/marketStatus.ts). The relaunch moment.
  backOnMarketAt: timestamp("back_on_market_at", { withTimezone: true }),
  marketStatus: text("market_status"),
  marketStatusAt: timestamp("market_status_at", { withTimezone: true }),
  // When the check first saw the listing under contract or sold. Follow up
  // compares his last contact against this rather than marketStatusAt: a text
  // sent after the contract date but before anyone here knew about it wasn't
  // a congratulation.
  marketNoticedAt: timestamp("market_noticed_at", { withTimezone: true }),
  marketCheckedAt: timestamp("market_checked_at", { withTimezone: true }),
});

export type Listing = typeof listings.$inferSelect;
export type NewListing = typeof listings.$inferInsert;

// Standalone agent profiles — both for warning when about to message an agent
// already contacted about a different listing, and as the Agents tab's core
// entity so a relationship can be tracked across multiple
// listings/interactions over time, independent of any one listing.
// Backfilled from every unique phone number seen in listings (see
// ensureAgentsBackfilled in src/app/agents/actions.ts); also created/updated
// lazily whenever a listing's status changes to "contacted" or "declined".
//
// Phone was long treated as the identity here, which it isn't: it's unique
// where present but it's nullable (1,111 of these rows came from a cold-email
// import and have only an email) and it changes. Identity is the id, which
// listings.agentId and message_sends.agentId both point at. Phone and email
// stay UNIQUE as contact details, not as the join key.
export const AGENT_RELATIONSHIP_STATUSES = [
  "cold",
  "warm",
  "interested",
  "worked_once",
  "regular",
  "declined",
  // Never answered the first cold text or the one cold follow-up after it
  // (Lukas, 2026-11-15). Like declined, but silent: they never said no. Set
  // nightly by markIgnoredAgents (src/lib/coldFollowUp/ignore.ts); a reply
  // later bumps them to interested like any cold agent.
  "ignored",
] as const;
export type AgentRelationshipStatus = (typeof AGENT_RELATIONSHIP_STATUSES)[number];
export const agentRelationshipStatusEnum = pgEnum(
  "agent_relationship_status",
  AGENT_RELATIONSHIP_STATUSES
);

export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Nullable as of the cold-email feature — an agent found on an external
  // realtor list and emailed cold has no phone at all. At least one of
  // phone/email is enforced at the application layer (importAgent,
  // sendComposeEmail), not by a DB constraint.
  phone: text("phone").unique(),
  email: text("email").unique(),
  // Normalized Instagram handle (lowercase, no @) for the Instagram DM
  // outreach track. Set by src/lib/instagramDm.ts (POST
  // /api/app/v1/agents/instagram-dm) and used first when dedupe-matching a
  // handle from the follow scrape. Unique when present.
  instagramHandle: text("instagram_handle").unique(),
  name: text("name"),
  lastContactedAt: timestamp("last_contacted_at", { withTimezone: true }),
  lastContactedListingId: uuid("last_contacted_listing_id").references((): AnyPgColumn => listings.id),

  // Manually set/edited by Lukas on the Agents tab — not auto-calculated.
  relationshipStatus: agentRelationshipStatusEnum("relationship_status").notNull().default("cold"),

  // Set when an agent responded and declined/wasn't interested (see
  // touchAgentDeclined in src/app/actions.ts). Drives the Agents tab's
  // separate "declined" section and its 30-day resurface logic — null
  // means the agent isn't currently in that bucket.
  declinedAt: timestamp("declined_at", { withTimezone: true }),

  // When the agent went "ignored" (see AGENT_RELATIONSHIP_STATUSES). Cleared
  // when a reply or booking moves them on.
  ignoredAt: timestamp("ignored_at", { withTimezone: true }),

  // Set when the agent used the List-Unsubscribe link in a cold email. Kept
  // deliberately separate from relationshipStatus: declining a listing is a
  // fact about one property, whereas this is "stop emailing me", and folding
  // the two together would let a single no-suppress a contact Lukas still
  // wants to text. Enforced in sendEmail itself rather than at each send site,
  // so no future caller can forget to check it.
  emailUnsubscribedAt: timestamp("email_unsubscribed_at", { withTimezone: true }),

  // Set when Lukas dismisses an agent from the Agents tab's "Follow up"
  // section — resurfacing them there only after ~28 days, independent of
  // the real contact facts. Null means never dismissed / always eligible
  // based on the rest of the criteria.
  followUpDismissedAt: timestamp("follow_up_dismissed_at", { withTimezone: true }),
  // How long that snooze lasts: he picks one, two or four weeks. Null on a
  // snooze from before 2026-10-11, which was always four weeks.
  followUpSnoozedUntil: timestamp("follow_up_snoozed_until", { withTimezone: true }),

  // Free-text, edited from the agent detail dialog — same pattern as
  // listings.notes above.
  notes: text("notes"),

  // Resolved once via Tavily (see findAgentProfileUrl in
  // src/app/agents/actions.ts) and cached here so "Find agent profile"
  // doesn't re-spend a credit/re-pay the lookup latency on every click — an
  // agent's name doesn't change, so the result is good forever once found.
  // Same "leave a miss uncached, only cache a real hit" reasoning as
  // listings.realtorUrl above.
  realtorProfileUrl: text("realtor_profile_url"),

  // Business-volume stats from outside our own data (public realtor
  // history, MLS sites) — entered by hand from the agent edit form, by an
  // MCP call, or backfilled by a separate lookup process. Whole-dollar
  // average, same convention as listings.price.
  avgListingsPerYear: integer("avg_listings_per_year"),
  avgListingPrice: integer("avg_listing_price"),

  // An override for the days-between-listings figure, which is otherwise
  // derived on the fly from our own tracked listings (see
  // averageDaysBetweenListings in src/app/agents/stats.ts) and is null below
  // three of them. Our tracked listings are only the ones a search happened to
  // catch, so for an agent we've seen once or twice the computed number is
  // either missing or misleading while their real cadence is a lookup away on
  // their public profile. A value here is a deliberate statement and wins over
  // the computed one; leave it null to keep using observed data.
  avgDaysBetweenListings: integer("avg_days_between_listings"),

  // Filled by the homes.com profile capture (lib/homesProfile.ts, POST
  // /api/agent-profile-capture): Lukas's Tampermonkey userscript posts the
  // page whenever he visits an agent's homes.com profile (Akamai blocks
  // server-side fetches of the page, so this rides along with his own
  // browsing instead). When present, homesListingsPerYear/homesAvgSalePrice
  // feed avgListingsPerYear/avgListingPrice the same way a hand-entered
  // value would (see resolveAgentVolume in lib/agentBadge.ts) rather than
  // overwrite them, so a deliberate manual entry still wins.
  homesUrl: text("homes_url"),
  homesLicenseId: text("homes_license_id"),
  homesListingsPerYear: integer("homes_listings_per_year"),
  homesAvgSalePrice: integer("homes_avg_sale_price"),
  homesCapturedAt: timestamp("homes_captured_at", { withTimezone: true }),
  // The daily refresh (lib/homesRefresh.ts) stamps every attempt, found or
  // not, so an agent homes.com doesn't list is retried monthly rather than
  // paid for every day. The note says how the last attempt went: "captured",
  // "not found", "ambiguous", or the error. A blocked or failed fetch leaves
  // both alone so it's retried the next day.
  homesCheckedAt: timestamp("homes_checked_at", { withTimezone: true }),
  homesCheckNote: text("homes_check_note"),

  // Where they mostly list: the most common city among their tracked
  // listings, refreshed daily for agents he knows (refreshAgentHomeCities in
  // lib/agentBadge.ts). The location third of the volume/price/location
  // priority, since an agent row has no address of its own.
  homeCity: text("home_city"),

  // The agent's office, typed in by hand. Listings carry their own broker
  // name and that's used when this is empty, but a client met off-Zillow has
  // no listing on file, and their office is what makes "I shot for someone at
  // your brokerage" work (see lib/clientOffices.ts).
  brokerage: text("brokerage"),
  // The agent's headshot (an image URL), shown as the profile picture on the
  // launch-kit portfolio page's sample Instagram posts. Null = a generic icon.
  // To be filled by a profile scrape later (2026-12-28).
  headshotUrl: text("headshot_url"),

  // What kind of line `phone` is, from Twilio Lookup's line type
  // intelligence (lib/phoneLineType.ts): mobile, landline, fixedVoip,
  // nonFixedVoip, tollFree, personal, … Anything but "mobile" is probably an
  // office line or a switchboard, so the agent needs a real cell number
  // (2026-11-30). Checked automatically for agents about to be cold-texted
  // (/api/cron/phone-lines); `phone_line_checked_number` is the number that
  // was checked, so a changed phone gets checked again. Null = not checked.
  phoneLineType: text("phone_line_type"),
  phoneCarrier: text("phone_carrier"),
  phoneLineCheckedAt: timestamp("phone_line_checked_at", { withTimezone: true }),
  phoneLineCheckedNumber: text("phone_line_checked_number"),

  // Newly licensed agents (2026-11-30): brand-new licensees pulled from the
  // state rosters (California DRE, Oregon OREA), skip-traced for a cell with
  // Tracerfy, and shown on the Leads page's "Newly licensed" section with no
  // listing behind them (src/lib/newAgents.ts). licenseState is the issuing
  // state ("CA" / "OR"), licensedOn the first-license date, licenseAddress
  // the address of record the phone was traced from ("street, city, ST zip").
  // newAgentAddedAt set = imported as a new-agent lead; newAgentPassedAt =
  // Lukas passed on the card. Texting them takes them off the section (it
  // only shows never-contacted cold agents).
  licenseNumber: text("license_number"),
  licenseState: text("license_state"),
  licensedOn: date("licensed_on"),
  licenseAddress: text("license_address"),
  newAgentAddedAt: timestamp("new_agent_added_at", { withTimezone: true }),
  newAgentPassedAt: timestamp("new_agent_passed_at", { withTimezone: true }),

  // When they saved Lukas's contact card. Set automatically the first time
  // they tap "Save my contact" on their portfolio page (a save_contact
  // portfolio_event, in /api/portfolio/[slug]/track), or by hand from the
  // agent dialog / MCP when they saved it some other way. Null = not known to
  // have saved it. Drives the "Saved your contact" badge and the "Saved your
  // contact, quiet 3 weeks" Follow Up feed.
  savedContactAt: timestamp("saved_contact_at", { withTimezone: true }),

  // "Listed without you": a warm or interested agent who put up another
  // listing after Lukas first contacted them and didn't book him for it — a
  // sign they're less keen than their status says. Recomputed nightly by
  // refreshRelistedAfterContact (src/lib/relistedAfterContact.ts) from
  // listings + agent_interactions, so it clears itself once they book (status
  // moves to worked_once) and is null for every other status. At = the newest
  // such listing's listed date, count = how many, listing = the newest one.
  relistedAfterContactAt: timestamp("relisted_after_contact_at", { withTimezone: true }),
  relistedCount: integer("relisted_count").notNull().default(0),
  relistedListingId: uuid("relisted_listing_id").references((): AnyPgColumn => listings.id, { onDelete: "set null" }),

  // How they took their portfolio page, across all their links and visits:
  // null = never opened, "bounced" = opened but barely looked (see
  // isPortfolioBounce in src/lib/portfolioEngagement.ts), "viewed" = really
  // looked. Updated on every tracker report, so a bounce turns into "viewed"
  // if they come back and look properly.
  portfolioEngagement: text("portfolio_engagement").$type<"bounced" | "viewed">(),

  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Agent = typeof agents.$inferSelect;
export type NewAgent = typeof agents.$inferInsert;

// An actual job on the calendar — distinct from a listing (which is just
// property info) because a booking carries logistics a property doesn't
// have: when Lukas needs to be there, who the on-site contact is, what
// services were sold, the lockbox code. listingId is nullable because a
// realtor sometimes books him directly with only partial info (city, date,
// agent, notes) and no tracked Zillow listing at all — address/city/state
// below are only used in that case; when listingId is set, those come from
// the listing instead. A listing can be booked more than once over time
// (reshoots), so this is the many side of a one-to-many with listings — see
// listings.bookingId for the "current" pointer.
export const bookings = pgTable("bookings", {
  id: uuid("id").primaryKey().defaultRandom(),
  listingId: uuid("listing_id").references((): AnyPgColumn => listings.id, { onDelete: "set null" }),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  // Map position of the address, for "near" matching (the Shot one near you
  // feed). From the US Census geocoder, OpenStreetMap as fallback
  // (src/lib/geocode.ts). geocodedAt set with lat null = looked up, no match.
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  geocodedAt: timestamp("geocoded_at", { withTimezone: true }),
  geocodeSource: text("geocode_source"),
  contactAgentId: uuid("contact_agent_id").references(() => agents.id, { onDelete: "set null" }),

  // The outreach this job traces back to, so a preset variant can be credited
  // with the work it actually won.
  //
  // Revenue attribution previously ran listing -> booking, which only works for
  // a job booked against a tracked property. Every booking so far has been
  // booked directly with an agent and carries no listing, so none of them could
  // be credited to anything — the messaging page's per-variant revenue was
  // structurally always zero. Nullable because plenty of work arrives with no
  // outreach behind it (a referral, a repeat client).
  messageSendId: uuid("message_send_id").references((): AnyPgColumn => messageSends.id, { onDelete: "set null" }),

  jobDate: timestamp("job_date", { withTimezone: true }),
  // The agent has said yes to the job but not to a day: jobDate is a
  // placeholder, or empty. These get their own section on the Booked page so
  // they don't read as scheduled and don't get forgotten. Used to live only as
  // "TENTATIVE" typed into the notes.
  dateTentative: boolean("date_tentative").notNull().default(false),
  // Where the job is, one state at a time: tentative → scheduled → editing →
  // invoice_sent → completed (paid). The source of truth for the Booked page;
  // the timestamps below are history, stamped by src/lib/bookingStage.ts,
  // which is the only thing that should write this.
  stage: text("stage").$type<BookingStage>().notNull().default("scheduled"),
  lockboxCode: text("lockbox_code"),
  // Who shoots it when it isn't Lukas (Portland jobs go to a subcontracted
  // photographer; Lukas still edits), and what he agreed to pay them, in whole
  // dollars like line items. Paid = shooterExpenseId is set: "Paid <name>"
  // logs the pay as a Subcontractors expense on the job (src/lib/shooters.ts),
  // which takes it off the job's profit, off Profit First's real revenue and
  // onto the shooter's year total for the 1099.
  shooterId: uuid("shooter_id").references((): AnyPgColumn => shooters.id, { onDelete: "set null" }),
  shooterPay: integer("shooter_pay"),
  // What Lukas paid (or will pay) the photo editor for this contracted job,
  // whole dollars; null = the default (HDR_EDITOR_COST for an HDR shooter,
  // 0 for flambient). Usually $15-18, set once the edits are ordered.
  editorCost: integer("editor_cost"),
  // Who edited it ("Pixlmob"); null = not named yet. Free text, suggestions
  // come from past bookings.
  editorName: text("editor_name"),
  // Paid = set: the "Subcontractors" expense that paid the editor, like
  // shooterExpenseId for the shooter.
  editorExpenseId: uuid("editor_expense_id").references((): AnyPgColumn => expenses.id, { onDelete: "set null" }),
  // The exact editor cost in cents (Pixlmob charges e.g. $4.02). When set it
  // wins over editorCost (which keeps the rounded dollars for older readers);
  // null = use editorCost / the default. Written by setBookingEditor and the
  // balance payment below.
  editorCostCents: integer("editor_cost_cents"),
  // When the editor was marked paid and how: "expense" (the Paid button logged
  // editorExpenseId) or "balance" (paid from the prepaid Pixlmob balance: the
  // top-ups are the expenses, so no expense here; the cost still comes off the
  // job's real revenue and profit). editorPaidReference = the Pixlmob order id.
  editorPaidAt: timestamp("editor_paid_at", { withTimezone: true }),
  editorPaidVia: text("editor_paid_via"),
  editorPaidReference: text("editor_paid_reference"),
  shooterExpenseId: uuid("shooter_expense_id").references((): AnyPgColumn => expenses.id, { onDelete: "set null" }),
  // Internal notes — shown in the app and calendar, never on the invoice.
  notes: text("notes"),
  // Client-facing note printed on the invoice (e.g. "Thanks Kristi!",
  // "25% first-time discount"). Kept separate so internal context can't leak.
  invoiceNote: text("invoice_note"),
  // When it reached the completed (paid) stage. History only: `stage` is the
  // state, and src/lib/bookingStage.ts stamps this and the two below.
  completedAt: timestamp("completed_at", { withTimezone: true }),
  // Shot, but the photos aren't edited and delivered yet. Set via "Mark shot";
  // the booking sits in "Editing" until the invoice goes out.
  shotAt: timestamp("shot_at", { withTimezone: true }),
  // Set via a "Mark invoice sent" action once the invoice has actually gone
  // out to the client — the booking then sits in "Waiting for payment" until
  // completedAt is set. Distinct from invoicedAt below, which only records
  // that the invoice was generated/viewed in the app, not that it was sent.
  invoiceSentAt: timestamp("invoice_sent_at", { withTimezone: true }),

  // Recorded when a booking is marked completed (see CompleteBookingDialog),
  // so each job's real time is on file for later pricing decisions. All null
  // until then; hours are decimals. Drive time and costs aren't here: they
  // come from the job's trips and expenses (see src/lib/finance), which
  // replaced a typed-in drive_hours and a lump "additional_costs" on
  // 2026-10-16.
  editingHours: real("editing_hours"),
  shootingHours: real("shooting_hours"),
  logisticsHours: real("logistics_hours"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),

  // Assigned once, the first time "Create invoice" is clicked (see
  // getOrAssignInvoiceNumber in src/app/api/bookings/[id]/invoice/route.ts)
  // — null until then. Never reassigned after that, so re-opening/
  // re-printing the same booking's invoice always shows the same number
  // instead of incrementing on every view. Numbering picks up after 105 —
  // everything at or below that was sent by hand, outside the app, and
  // isn't tracked here (106 itself is meant to be recreated as this app's
  // first tracked invoice, not skipped).
  invoiceNumber: integer("invoice_number").unique(),
  invoicedAt: timestamp("invoiced_at", { withTimezone: true }),

  // The Dropbox folder Lukas already drops a shoot's delivered photos into
  // (a normal Dropbox shared-folder link) — set from the booking's detail
  // view. See src/lib/dropbox.ts for how this becomes a live photo grid
  // instead of a bare "here's a Dropbox link" message.
  dropboxFolderLink: text("dropbox_folder_link"),

  // The Dropbox folder a subcontracted photographer uploads the shoot's raw
  // photos and video into. New jobs get `<DROPBOX_JOBS_ROOT>/<address>/1
  // Shooter Upload` (default `/Subcontracted Jobs`) made the first time a
  // shooter is put on the job (src/lib/mediaUploads.ts); the value stored here
  // is that "1 Shooter Upload" path, so its parent is the job folder the
  // editor workflow uses. Older jobs keep their `/Media Uploads/<address>`
  // path. Shared as a plain view link for Flambient, ready to copy or text
  // from the booking dialog. Kept when the shooter is cleared: the files are
  // already in it.
  dropboxUploadLink: text("dropbox_upload_link"),
  // The shooter's upload page: <GALLERY_ORIGIN>/upload/<upload_token>
  // (src/app/upload/[token]), which uploads straight into the job's Dropbox
  // folder at dropbox_upload_path. Assigned when a shooter is first put on the
  // job and never re-made. The page replaced texting dropbox_upload_link
  // (an editor link Dropbox makes people sign in to use); older jobs' folder
  // path is read back from that link (src/lib/mediaUploads.ts).
  uploadToken: text("upload_token").unique(),
  dropboxUploadPath: text("dropbox_upload_path"),
  // Some shooters already have the raw files in Dropbox or Google Drive and
  // would rather paste a share link than upload through the page. The latest
  // link they sent from <GALLERY_ORIGIN>/upload/<upload_token>; null until
  // then. The booking dialog shows it as "Sent a Google Drive link".
  mediaShareLink: text("media_share_link"),
  mediaShareLinkAt: timestamp("media_share_link_at", { withTimezone: true }),

  // Assigned once, the first time "Get client gallery link" is clicked (see
  // getOrAssignGalleryToken in src/app/booked/actions.ts) — same
  // assign-lazily-never-reassign shape as invoiceNumber above, so
  // re-generating the link never breaks one already sent to a client. An
  // unguessable random string rather than this row's own id, so the
  // client-facing /gallery/[token] URL can't also be used to look up the
  // rest of the booking (line items, lockbox code, notes).
  galleryToken: text("gallery_token").unique(),
  // A second link to the same gallery for people who aren't the client
  // (showing a listing off): no invoice, no payment, no greeting, the first
  // photo as a hero. Its own token so its visits log separately (share_view)
  // and it can't be used to reach the invoice. Assigned on first use.
  shareToken: text("share_token").unique(),
  // The delivered photos (file names in the Dropbox folder, in order) its
  // "Recent listings" card shows on agent pages and the main website, picked
  // under "Highlight photos" on the booking. Null/empty = spread evenly
  // across the gallery (lib/listingCardPhotos.ts).
  highlightPhotos: text("highlight_photos").array(),
  // A shoot Lukas is proud of and happy to show other agents (2026-11-15).
  // Cold follow-ups near it pitch "can I share a few pics from it and what I
  // charged?" and the reply gets a portfolio page built around it; a shoot
  // that isn't showcase still works as the excuse, with the soft pitch.
  showcase: boolean("showcase").notNull().default(false),
  // Shows "Request virtual staging" on the client gallery — off unless
  // Lukas turns it on for this booking (BookingDetailDialog).
  stagingRequestsEnabled: boolean("staging_requests_enabled").notNull().default(false),
  // Leaves "Pay online" off the gallery and invoice (paid some other way, or
  // not asking yet). "Paid, thank you!" still shows once it's paid.
  hidePayOnline: boolean("hide_pay_online").notNull().default(false),

  // The Square copy of this booking's invoice (lib/squareInvoice.ts): same
  // number, line items and note, made when the invoice is created and shown
  // to the client as "Pay Online". squareInvoiceSync fingerprints what it was
  // made from, so a change to the line items or note replaces it before
  // anyone can pay a stale amount.
  squareInvoiceId: text("square_invoice_id"),
  squareInvoiceUrl: text("square_invoice_url"),
  squareInvoiceSync: text("square_invoice_sync"),
  // When the client paid it: from Square (webhook, or the invoice's status
  // when its page is opened), or "Mark paid" for cash/check. Paid = the
  // completed stage (src/lib/bookingStage.ts keeps the two together).
  paidAt: timestamp("paid_at", { withTimezone: true }),
  // How it got paid: "square" (webhook or sync), "titus" (a verified Titus
  // pay-at-close checkout), "manual" ("Mark paid": cash, check, $0). Null on
  // unpaid bookings and on ones paid before 2026-12-30.
  paidVia: text("paid_via").$type<PaidVia>(),

  // Titus pay at close (src/lib/titus): the hosted checkout made when the
  // agent clicks "Pay at close" on their dashboard. titusStatus mirrors the
  // checkout's status from verified webhooks / API reads (requires-payment,
  // processing, succeeded, canceled); titusApplication is the pay-at-close
  // application (under_review, approved, denied), which never changes the
  // checkout status. Paid only on a verified "succeeded", never on a redirect.
  titusCheckoutId: text("titus_checkout_id"),
  titusCheckoutUrl: text("titus_checkout_url"),
  titusIdempotencyKey: text("titus_idempotency_key"),
  titusStatus: text("titus_status").$type<TitusCheckoutStatus>(),
  titusApplication: text("titus_application").$type<TitusApplicationState>(),
  titusRefundedAmount: real("titus_refunded_amount"),
  titusUpdatedAt: timestamp("titus_updated_at", { withTimezone: true }),

  // Where the home he shot stands on the market — the same nightly check and
  // the same four fields as on listings (see there). Kept on the booking too
  // because a job often has only an address and no tracked listing, and a home
  // going under contract days after his photos went up is the one a client
  // most wants to hear from him about.
  marketStatus: text("market_status"),
  marketStatusAt: timestamp("market_status_at", { withTimezone: true }),
  marketNoticedAt: timestamp("market_noticed_at", { withTimezone: true }),
  marketCheckedAt: timestamp("market_checked_at", { withTimezone: true }),

  // Whether the drone can fly at the address without ATC authorization:
  // Class B/C/D or a Class E surface area needs LAANC or DroneZone first
  // (see src/lib/airspace.ts). Checked after a booking is saved and whenever
  // its address changes. Checked-at set with no result = the check failed.
  airspace: jsonb("airspace").$type<AirspaceCheck>(),
  airspaceCheckedAt: timestamp("airspace_checked_at", { withTimezone: true }),
});

export type Booking = typeof bookings.$inferSelect;
export type NewBooking = typeof bookings.$inferInsert;

/** A booking's drone airspace check — see checkAirspace in src/lib/airspace.ts. */
export interface AirspaceCheck {
  status: "uncontrolled" | "controlled";
  /** The surface airspace the spot is in, highest class first: "Klamath Falls Class D", class "D". Empty when uncontrolled. */
  airspaces: { name: string; class: string }[];
  /** The facility map's ceiling in feet AGL, the most LAANC can approve here. 0 = only through DroneZone. Null outside the grid. */
  ceilingFt: number | null;
  /** Whether the airport takes LAANC requests. Null outside the grid. */
  laanc: boolean | null;
  airport: { name: string; id: string } | null;
  lat: number;
  lng: number;
  /** The street wasn't on the map, so this is the town's center, not the house. */
  approximate: boolean;
  /** The address that was checked, so a later save can tell whether it changed. */
  place: string;
  summary: string;
}

// Every time a client's gallery link is opened or something is downloaded
// from it — shown in the booking's detail dialog. Location comes from
// Vercel's IP geolocation headers, so it's city-level and approximate.
export const GALLERY_EVENTS = ["view", "download_all", "download_video", "invoice_view", "staging_request", "share_view"] as const;
// staging_request: detail is the picked filenames (+ the client note).
export type GalleryEvent = (typeof GALLERY_EVENTS)[number];

export const galleryViews = pgTable("gallery_views", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  event: text("event").$type<GalleryEvent>().notNull().default("view"),
  // The video's filename, for download_video.
  detail: text("detail"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  ip: text("ip"),
  city: text("city"),
  region: text("region"),
  country: text("country"),
  userAgent: text("user_agent"),
  referer: text("referer"),
});

export type GalleryView = typeof galleryViews.$inferSelect;

/** One of Lukas's own jobs shown as a "Recent listings" card — prefilled from the booking, then hand-edited. */
export interface PortfolioListing {
  bookingId: string;
  /** "Sold", "Pending", "Just listed" — the badge on the photo. */
  status: string;
  price: string;
  beds: string;
  baths: string;
  sqft: string;
  type: string;
  address: string;
  city: string;
  /** The listing agent and brokerage line under the card. */
  agent: string;
  brokerage: string;
  // Its photos aren't stored: lib/listingCardPhotos.ts picks them from the gallery on each view.
}

/**
 * The settings of one agent page (src/app/portfolio/[slug]) — the portfolio
 * photos, videos and pricing are fixed (lib/agentPage.ts). Every field is
 * optional so older rows still render.
 */
export interface PortfolioContent {
  /** "Eugene", "Roseburg" — the hero's "Real estate photo & video in {area}" and the listings heading. */
  area?: string | null;
  /** Agent's first name for the "Thanks for taking a look, ___" sign-off; blank hides it. */
  agentFirstName?: string | null;
  /** Only used in the prefilled "Book a shoot" text ("this is Sarah with ___"). */
  brokerage?: string | null;
  /** A key of AGENT_PAGE_VIDEOS. */
  video?: string | null;
  /** A key of AGENT_PAGE_PHOTOS, moved to the front of the grid. */
  leadPhoto?: string | null;
  showTourOfHomes?: boolean;
  showOffer?: boolean;
  /**
   * Listing cards name only the street ("McMillan St"), titled "Recent work";
   * the full address is stripped server-side. Set per link, from its area
   * template when made (the Sacramento template turns it on, 2026-11-29).
   * Absent = off.
   */
  streetOnly?: boolean;
  /** The testimonial shows the reviewer's name without their brokerage. Set like streetOnly (Sacramento template, 2026-11-29). Absent = off. */
  testimonialNameOnly?: boolean;
  /** The 2026-11-12 layout: listings first, outcome tiles, no hero discount or sound button, pricing last. Off = the original page, unchanged. */
  newStyle?: boolean;
  /** Before/after split at the top (video becomes the second hero). With no beforeSrc, the after photo is shown dulled as a fake "before". */
  beforeAfter?: boolean;
  /** /api/portfolio-image/<id> (an upload) or any image URL. */
  beforeSrc?: string | null;
  afterSrc?: string | null;
  listings?: PortfolioListing[];
  /** The link preview image (og:image), from an area template; none = the launch-kit card on launch-kit links, else the lead portfolio photo. */
  ogImage?: string | null;
  /**
   * Prices locked on this one page (dollars), over its area template's. Set on
   * already-opened Portland links when Portland prices went up (2026-11-14), so
   * an agent who has seen a price keeps seeing it. Kept across builder saves.
   */
  prices?: Partial<PortfolioPrices>;
  /**
   * The shoot the page leads with ("featured shoot", 2026-11-15): its photos,
   * address and what he charged, before the usual sections. Prefilled from the
   * showcase booking the agent's latest text was about
   * (message_sends.featured_booking_id); lib/portfolioFeatured.ts reads it and
   * /api/portfolio/[slug]/listing-photo serves its photos. Kept across builder
   * saves. Null = the usual page.
   */
  featuredBookingId?: string | null;
  /**
   * Which of Lukas's numbers the page, its "Book a shoot" text and its "Save
   * my contact" card use (E.164, one of LUKAS_PHONES in lib/lukasPhones.ts).
   * Null/absent = Auto: by the agent's area code, else the page's market.
   */
  myPhone?: string | null;
  /**
   * The "launch kit" design (2026-12-28 test, portfolio/[slug]/launch-kit.tsx):
   * sells time saved — one booking, flyers + a social kit (free posts with the
   * agent's own name/brokerage, a reel) done for them. Absent = the usual page.
   */
  launchKit?: boolean;
  /**
   * The agent's listing (listings.id) the launch kit's sample posts are made
   * from, picked in the builder. Null/absent = no listing: the posts use our
   * own portfolio photos.
   */
  kitListingId?: string | null;
  /** Optional second listing (listings.id) for the launch kit's "Pending" sample post; absent = another photo of the first. */
  kitListingId2?: string | null;
  /**
   * The photo (URL) each launch-kit sample post uses, picked by Gemini when the
   * listing is chosen in the builder (lib/kitPhotoPick.ts) and swappable there.
   * `pending` comes from the second listing when there is one. Absent = the
   * listing's photos in their own order.
   */
  kitPhotos?: KitPhotoPicks | null;
}

/** Launch-kit photo slots — see PortfolioContent.kitPhotos. */
export interface KitPhotoPicks {
  /** Listed cover: front exterior with sky room above the roof. */
  cover: string;
  /** "Just listed in…" slide: the best wide interior. */
  page: string;
  /** Collage main photo: kitchen or the standout room. */
  figure: string;
  /** Collage inset: a detail / second interior, different room from `figure`. */
  inset: string;
  /** Pending post: another exterior / backyard (from listing 2 when set). */
  pending: string;
}

/** What an area template presets in the builder; every field optional = leave the builder's default. */
export type PortfolioTemplateContent = Pick<PortfolioContent, "listings" | "showTourOfHomes" | "showOffer" | "streetOnly" | "testimonialNameOnly" | "video" | "leadPhoto" | "ogImage"> & {
  /** Agent-page prices for this area (dollars); a missing key = the default in src/lib/portfolioPrices.ts. */
  prices?: Partial<PortfolioPrices>;
};

// A personalized agent page (/portfolio/[slug], served bare on
// r.lukashahn.media — see proxy.ts) sent in place of the samples email's
// attachment, mainly for cold outreach. agentId is for Lukas's own tracking
// (which push notification to send, and whose name to show him); the page
// only shows the first name he typed into the content, if any.
export const portfolioLinks = pgTable("portfolio_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Short and unrelated to any token format elsewhere (bookings.galleryToken
  // is 32 chars) so the two can be told apart by length alone where that
  // matters (proxy.ts tries this table only when a bare path is too short
  // to be a gallery token).
  slug: text("slug").notNull().unique(),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  content: jsonb("content").$type<PortfolioContent>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  viewCount: integer("view_count").notNull().default(0),
  firstViewedAt: timestamp("first_viewed_at", { withTimezone: true }),
  lastViewedAt: timestamp("last_viewed_at", { withTimezone: true }),
});

// Sent as Postgres hex text ("\\x89504e..."): the neon-http driver posts
// parameters as JSON, where a raw Buffer wouldn't survive.
const bytea = customType<{ data: Buffer; driverData: string }>({
  dataType: () => "bytea",
  toDriver: (value) => `\\x${value.toString("hex")}`,
  fromDriver: (value: unknown) =>
    typeof value === "string"
      ? Buffer.from(value.startsWith("\\x") ? value.slice(2) : value, "hex")
      : Buffer.from(value as Uint8Array),
});

// Before/after photos uploaded in the agent page builder, served publicly by
// id at /api/portfolio-image/[id]. Shrunk in the browser before upload. In
// the database like receipts, since there's no blob store in this app.
export const portfolioImages = pgTable("portfolio_images", {
  id: uuid("id").primaryKey().defaultRandom(),
  mimeType: text("mime_type").notNull(),
  data: bytea("data").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// One visit to an agent page: a page load, keyed by an id the browser makes
// up, so its running totals (time, scroll, sections) can be re-sent and
// overwritten as the visit goes on. Location from Vercel's IP headers,
// city-level, same as galleryViews.
export const portfolioSessions = pgTable("portfolio_sessions", {
  id: uuid("id").primaryKey(),
  linkId: uuid("link_id")
    .notNull()
    .references(() => portfolioLinks.id, { onDelete: "cascade" }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  // Seconds the tab was actually visible, not wall time since opening.
  activeSeconds: integer("active_seconds").notNull().default(0),
  maxScrollPct: integer("max_scroll_pct").notNull().default(0),
  // Seconds each section (hero, video, pricing, …) spent in the middle of the screen.
  sectionSeconds: jsonb("section_seconds").$type<Record<string, number>>().notNull().default({}),
  // "390x844" — tells a phone from a laptop when the user agent doesn't.
  screen: text("screen"),
  ip: text("ip"),
  city: text("city"),
  region: text("region"),
  country: text("country"),
  userAgent: text("user_agent"),
  referer: text("referer"),
});

export type PortfolioSession = typeof portfolioSessions.$inferSelect;

// Every tap on an agent page: Save contact, Book a shoot, Sound on, a listing
// carousel arrow… event is the PORTFOLIO_EVENTS key, detail says which one
// (where on the page, which listing).
export const PORTFOLIO_EVENTS = [
  "save_contact",
  "book_shoot",
  "sound_on",
  "sound_off",
  "listing_prev",
  "listing_next",
  "reviews",
  "reviews_scroll",
  "feed_carousel",
  "feed_reel_play",
  "feed_reel_watch",
  "kit_posts_scroll",
  "kit_stories_scroll",
  "gallery_scroll",
  "pricing_more",
] as const;
export type PortfolioEvent = (typeof PORTFOLIO_EVENTS)[number];

export const portfolioEvents = pgTable("portfolio_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  sessionId: uuid("session_id")
    .notNull()
    .references(() => portfolioSessions.id, { onDelete: "cascade" }),
  linkId: uuid("link_id")
    .notNull()
    .references(() => portfolioLinks.id, { onDelete: "cascade" }),
  event: text("event").$type<PortfolioEvent>().notNull(),
  detail: text("detail"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

// A photo of a town (a drone shot of Roseburg…) used as an agent page's link
// preview when the page has no before/after of its own: matched on the page's
// area, case-insensitively. Set on /portfolio-links/settings.
export const portfolioTownImages = pgTable("portfolio_town_images", {
  // Lowercased and trimmed, the way it's matched.
  town: text("town").primaryKey(),
  // As typed, for showing.
  label: text("label").notNull(),
  // /api/portfolio-image/<id>, like a before/after.
  imageSrc: text("image_src").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Area defaults for the portfolio link builder: when the picked agent's area
// is one of `towns` (lowercased, trimmed), the builder starts from this
// template's listings, toggles and preview image instead of its own defaults.
// Set on /portfolio-links/settings.
export const portfolioTemplates = pgTable("portfolio_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  towns: text("towns").array().notNull().default(sql`'{}'::text[]`),
  content: jsonb("content").$type<PortfolioTemplateContent>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type PortfolioTemplate = typeof portfolioTemplates.$inferSelect;

export type PortfolioLink = typeof portfolioLinks.$inferSelect;
export type NewPortfolioLink = typeof portfolioLinks.$inferInsert;

// Price/services as line items rather than a flat number, so this can
// eventually generate real invoices — a line item like "Twilight shoot —
// $100" answers both "what did I charge" and "what did I do" at once. A
// booking's total is sum(amount), computed on read, never stored.
export const bookingLineItems = pgTable("booking_line_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  description: text("description").notNull(),
  amount: integer("amount").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type BookingLineItem = typeof bookingLineItems.$inferSelect;
export type NewBookingLineItem = typeof bookingLineItems.$inferInsert;

// The agent dashboard (2026-12-28, src/app/a/[token]): one private link per
// agent showing every booking they've done with us and its media — MLS
// photos, video/reel, flyers and the social kit (editable, downloadable). Will
// eventually replace the client gallery and portfolio links; for now it runs
// alongside both. `details` = the agent's own edits to how they appear on
// their posts (name, phone, brokerage, license line, headshot, logo URLs);
// null fields fall back to the agents row.
export const agentDashboards = pgTable("agent_dashboards", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id")
    .notNull()
    .unique()
    .references(() => agents.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  details: jsonb("details").$type<DashboardAgentDetails>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastViewedAt: timestamp("last_viewed_at", { withTimezone: true }),
});

export interface DashboardAgentDetails {
  name?: string | null;
  phone?: string | null;
  brokerage?: string | null;
  license?: string | null;
  headshot?: string | null;
  logo?: string | null;
}

export type AgentDashboard = typeof agentDashboards.$inferSelect;

/**
 * Listing media beyond the Dropbox photos, per booking. `kind`:
 * social_kit — `blob_prefix` holds ReVideo's `social/` export (rendered
 *   images at the prefix, the HTML templates under `templates/` with
 *   assets/, fonts/, kit.json); `data` is the kit.json snapshot; `edits` the
 *   agent's per-post changes { [postKey]: { text?: {...}, caption?: string } }.
 * reel | video — `data.url` (+ `data.poster`).
 * flyer — `data.files`: [{ url, name }].
 * `status`: draft (Lukas reviews) → approved (on the agent's dashboard).
 */
export const bookingMedia = pgTable("booking_media", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  kind: text("kind").$type<BookingMediaKind>().notNull(),
  status: text("status").$type<"draft" | "approved">().notNull().default("draft"),
  blobPrefix: text("blob_prefix"),
  data: jsonb("data").$type<Record<string, unknown>>(),
  edits: jsonb("edits").$type<
    Record<string, { text?: Record<string, string>; caption?: string; imageUrl?: string }>
  >(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
});

export type BookingMediaKind = "social_kit" | "reel" | "video" | "flyer";
export type BookingMedia = typeof bookingMedia.$inferSelect;

/**
 * YouTube auto-upload (2026-12-30, src/lib/youtube): one row per video file
 * in a booking's delivered Dropbox gallery folder (bookings.dropbox_folder_link)
 * and per version of it (content_hash), so the same file is never uploaded
 * twice and a re-exported edit uploads as a new video. Lifecycle (`status`):
 *   pending   — found in the folder, waiting for the uploader
 *   uploading — a resumable upload session is open (`session_url`, bytes in
 *               `uploaded_bytes`); a run that dies resumes there
 *   uploaded  — `youtube_video_id` / `youtube_url` set; never uploaded again
 *   failed    — gave up (`error_kind`: auth | quota | too_large | missing |
 *               rejected | other, message in `last_error`); "Retry" sends it
 *               back to pending, and resumes its session when one is open
 *   ignored   — Lukas skipped it, or an older version replaced before upload
 * `youtube_privacy` is what YouTube reports back; until it matches the
 * requested privacy (an unaudited API project locks uploads private), agents
 * aren't shown the link.
 */
export type PaidVia = "square" | "titus" | "manual";
export type TitusCheckoutStatus = "requires-payment" | "processing" | "succeeded" | "canceled";
export type TitusApplicationState = "under_review" | "approved" | "denied";

// Every verified Titus webhook delivery (src/lib/titus/webhook.ts), keyed by
// Titus's event id so a retried delivery is applied once. booking_id is the
// booking it matched (by orderId, else by checkout id), null when none did.
export const titusEvents = pgTable(
  "titus_events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    checkoutId: text("checkout_id"),
    orderId: text("order_id"),
    bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
    status: text("status"),
    payload: jsonb("payload"),
    eventCreatedAt: timestamp("event_created_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("titus_events_booking_idx").on(t.bookingId), index("titus_events_checkout_idx").on(t.checkoutId)],
);
export type TitusEvent = typeof titusEvents.$inferSelect;

export const YOUTUBE_UPLOAD_STATUSES = ["pending", "uploading", "uploaded", "failed", "ignored"] as const;
export type YouTubeUploadStatus = (typeof YOUTUBE_UPLOAD_STATUSES)[number];
export type YouTubePrivacy = "unlisted" | "public" | "private";
export type YouTubeErrorKind = "auth" | "quota" | "too_large" | "missing" | "rejected" | "other";

export const youtubeUploads = pgTable(
  "youtube_uploads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    /** Dropbox's stable file id ("id:…"): survives renames and moves inside the account. */
    dropboxFileId: text("dropbox_file_id").notNull(),
    /** Dropbox's content_hash of the version found; a new hash = a new version. */
    contentHash: text("content_hash").notNull(),
    /** File name in the gallery folder when found ("Video.mov"). */
    fileName: text("file_name").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    status: text("status").$type<YouTubeUploadStatus>().notNull().default("pending"),
    /** Privacy asked for at upload (app_settings.youtube_privacy then). */
    requestedPrivacy: text("requested_privacy").$type<YouTubePrivacy>(),
    title: text("title"),
    /** The resumable upload session (a capability URL, valid about a week). Cleared once uploaded. */
    sessionUrl: text("session_url"),
    sessionStartedAt: timestamp("session_started_at", { withTimezone: true }),
    uploadedBytes: bigint("uploaded_bytes", { mode: "number" }).notNull().default(0),
    youtubeVideoId: text("youtube_video_id"),
    youtubeUrl: text("youtube_url"),
    /** Privacy YouTube reports for the video (see the table comment). */
    youtubePrivacy: text("youtube_privacy").$type<YouTubePrivacy>(),
    /** null = not tried yet, "set", "skipped" (no hero photo), "failed". */
    thumbnailStatus: text("thumbnail_status"),
    /** Tries that ended in an error (transient ones are retried automatically up to a cap). */
    attempts: integer("attempts").notNull().default(0),
    errorKind: text("error_kind").$type<YouTubeErrorKind>(),
    lastError: text("last_error"),
    /** Don't touch before this (quota reset, backoff, a file still settling). */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    /** A run's claim: another run leaves the row alone until this passes. */
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    /** Pasted by Lukas instead of uploaded (a video he'd already put up by hand). */
    manual: boolean("manual").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
    privacyCheckedAt: timestamp("privacy_checked_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("youtube_uploads_version").on(t.bookingId, t.dropboxFileId, t.contentHash),
    uniqueIndex("youtube_uploads_video_id").on(t.youtubeVideoId),
    index("youtube_uploads_status").on(t.status),
  ],
);

export type YouTubeUpload = typeof youtubeUploads.$inferSelect;
export type NewYouTubeUpload = typeof youtubeUploads.$inferInsert;

// Things for Lukas to do on a given day — "they said call Tuesday" — shown
// on the Schedule page alongside bookings (jobDate) and listing follow-ups
// (listings.followUpAt). date/time are plain wall-clock Pacific values
// ("2026-09-30", "14:30"), not timestamps: a reminder is "Tuesday", not an
// instant, so storing it as a calendar day keeps it from sliding a day when
// rendered on a UTC server. time null = an all-day item.
export const reminders = pgTable("reminders", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  date: date("date", { mode: "string" }).notNull(),
  time: text("time"),
  durationMinutes: integer("duration_minutes"),
  notes: text("notes"),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  // Optional job this reminder is about — "call the photographer about the
  // 3pm shoot" is really about a booking. Set null rather than cascading so
  // deleting a booking can't silently delete the reminder, and so a reminder
  // can be about a booking that no longer exists without the text in it
  // (title/notes) going away.
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Reminder = typeof reminders.$inferSelect;
export type NewReminder = typeof reminders.$inferInsert;

// One row per search area — each is fetched independently on every
// sync/refresh (its own Zillapi call, its own bbox/filters). Lets Lukas
// search e.g. Eugene and Roseburg at once instead of being locked to one
// area via env vars. Disabled sources are skipped by the sync but kept
// around instead of deleted.
export const searchSources = pgTable("search_sources", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  // "west,south,east,north" decimal lon/lat — same format as the old
  // SEARCH_BBOX env var, and what fetchNewListings sends straight to
  // Zillapi's bbox query param.
  bbox: text("bbox").notNull(),
  priceMin: integer("price_min"),
  priceMax: integer("price_max"),
  // Comma-separated Zillapi home_types values (house,condo,townhouse,
  // multi_family,manufactured,lot,apartment), null = no filter.
  homeTypes: text("home_types"),
  // Only Zillow "Coming soon" listings — not a Zillapi filter, so a source
  // with this (or keywords) is fetched through a built zillow.com search URL
  // instead; see fetchNewListings. Lets a far/busy market like Portland be
  // searched just for the listings that haven't been photographed yet.
  comingSoonOnly: boolean("coming_soon_only").notNull().default(false),
  // Zillow's listing-description keyword filter. Semicolon-separated phrases,
  // each its own search (e.g. "photos coming; more photos"); within a phrase
  // every word must appear, anywhere in the description.
  keywords: text("keywords"),
  // The market it searches (markets.key); a paused or killed market's sources are skipped by the sync.
  market: text("market"),
  // Start-up window for a new market: until this moment the source pulls every
  // listing (not just coming soon) so the tab fills while the Zillow email
  // alerts warm up; after it, the sync treats it as coming_soon_only.
  fullUntil: timestamp("full_until", { withTimezone: true }),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type SearchSource = typeof searchSources.$inferSelect;

// One Zillow saved-search email as it arrived (the AgentMail webhook), for
// watching the alerts' health: Zillow's daily digest shows at most 10 items
// (new listings, price cuts and open houses mixed) and hides the rest behind
// "View all updates", so a search whose digests keep coming back truncated
// is losing new listings and needs splitting (2026-11-25: Lane, Multnomah,
// Clackamas, Washington and Clark were losing 70–80% of theirs).
export const alertEmails = pgTable("alert_emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  // The saved search's name, as the email gives it; null when it doesn't.
  searchName: text("search_name"),
  // Zillow's X-CID header: instantsearchdigest, instantsavedsearch, …
  kind: text("kind"),
  subject: text("subject"),
  // From the digest's summary line ("3 New listings | 2 Price cuts | 5 Open houses").
  newListings: integer("new_listings"),
  itemsTotal: integer("items_total"),
  // Listing cards actually in the email (before the recommendations).
  cardsShown: integer("cards_shown"),
  truncated: boolean("truncated").notNull().default(false),
  zpidsFound: integer("zpids_found").notNull().default(0),
  inserted: integer("inserted").notNull().default(0),
});
export type NewSearchSource = typeof searchSources.$inferInsert;

// Single-row table of user-editable app settings — always read/written
// against the fixed "singleton" id instead of tracking a row id elsewhere.
// See src/lib/settings.ts.
export const appSettings = pgTable("app_settings", {
  id: text("id").primaryKey().default("singleton"),
  followUpAfterDays: integer("follow_up_after_days").notNull().default(3),

  // Where drive-time estimates on the Booked page start from (see
  // src/lib/driveTime.ts) — a free, no-API haversine-distance guess against
  // a hardcoded table of Oregon city coordinates, not real routing.
  homeCity: text("home_city").notNull().default("Winston"),
  homeState: text("home_state").notNull().default("OR"),

  // Finances (see src/lib/finance). The car's average fuel economy, for a
  // trip's gas cost, and what the other jobs pay a month, which sets the tax
  // bracket the business's profit lands in.
  vehicleMpg: real("vehicle_mpg").notNull().default(20),
  otherWagesMonthly: integer("other_wages_monthly").notNull().default(0),

  // Profit First (src/lib/finance/profitFirst.ts): the share of every dollar
  // collected that goes to each account. Whole percents, summing to 100.
  pfProfitPct: real("pf_profit_pct").notNull().default(5),
  pfOwnerPayPct: real("pf_owner_pay_pct").notNull().default(50),
  pfTaxPct: real("pf_tax_pct").notNull().default(15),
  pfOpexPct: real("pf_opex_pct").notNull().default(30),

  // The jobs shown as "Recent listings" on the main website (lukashahn.media),
  // picked on /portfolio-links/settings and served by /api/site-listings. Only
  // the ids: each card is built live (status, price) like the builder's.
  // Null or empty = the three newest finished jobs (lib/siteListings.ts).
  siteListingIds: uuid("site_listing_ids").array(),

  // YouTube auto-upload (src/lib/youtube): the privacy every new upload asks
  // for. "unlisted" (default) keeps MLS links working without listing the
  // video on the channel; "public" or "private" are the other choices.
  youtubePrivacy: text("youtube_privacy").$type<YouTubePrivacy>().notNull().default("unlisted"),

  // Titus pay at close: the business's Financing link
  // (https://www.gotitus.com/pay/<short code>). Not a secret. Set = the
  // dashboard's "Pay at close" falls back to it (?amount=) when the API isn't
  // configured, and pay-at-close prompts show on Oregon agent/area pages.
  // Env TITUS_PAY_LINK wins over it. Null = Titus hidden everywhere.
  titusPayLink: text("titus_pay_link"),
});

export type AppSettings = typeof appSettings.$inferSelect;

// Brokerages that are home builders (or corporate sellers with no individual
// agent to win) — their listings go to Unlikely matches (lib/leadSections.ts
// → lib/builderBrokers.ts). One row per name so a builder can be added or
// disabled from Settings without a deploy; the code defaults in
// lib/builderBrokers.ts are the fallback while this table is empty. `name`
// is display text; matching normalizes it (`normalized_name`, case and
// punctuation stripped) and checks whether the listing's brokerage contains
// it, so "SEKISUI HOUSE PNW, INC." and "SEKISUI HOUSE PNW, INC" are the same
// entry. kind "corporate" = Opendoor/Redfin: not builders, same problem.
export const BUILDER_BROKER_KINDS = ["builder", "corporate"] as const;
export type BuilderBrokerKind = (typeof BUILDER_BROKER_KINDS)[number];

export const builderBrokers = pgTable("builder_brokers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  normalizedName: text("normalized_name").notNull().unique(),
  kind: text("kind").notNull().default("builder"),
  active: boolean("active").notNull().default(true),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type BuilderBroker = typeof builderBrokers.$inferSelect;

// Sending accounts for outbound email. The app sends from exactly one of these
// at a time (isDefault), but old ones stay configured rather than being
// deleted: switching is a single click, and a provider that starts getting our
// cold email flagged isn't a fire drill. Add Gmail, flip the switch, and iCloud
// is still there for the days a separate domain is the better sender.
//
// Until the first row exists, lib/emailAccounts.ts falls back to the old
// ICLOUD_EMAIL/ICLOUD_APP_PASSWORD env vars, so this table can be empty in an
// environment that still sends fine.
export const emailAccounts = pgTable("email_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  // What the settings list shows — "Gmail", "iCloud", not the bare address.
  label: text("label").notNull(),
  // The From address. Both providers require From == the authenticated
  // account (Apple rejects it outright; Gmail rejects unverified aliases), so
  // this is the login and the visible sender.
  email: text("email").notNull(),
  // The person's name to put in front of the address in the From header —
  // "Lukas Hahn <lukas@lukashahn.media>". Without it a recipient's mail app
  // shows the bare address, which reads as no-reply to an agent deciding
  // whether to engage. Null = bare address.
  fromName: text("from_name"),
  smtpHost: text("smtp_host").notNull(),
  smtpPort: integer("smtp_port").notNull().default(587),
  // Implicit TLS on the connection (port 465) rather than STARTTLS (587).
  smtpSecure: boolean("smtp_secure").notNull().default(false),
  // AES-256-GCM ciphertext, never plaintext — the app password is a live
  // credential for a real mailbox. See src/lib/secretBox.ts.
  passwordEnc: text("password_enc").notNull(),
  // Optional. SMTP only transmits, it never touches the mailbox, so without an
  // IMAP append a message sent from here never appears in the provider's own
  // Sent folder. Null = skip the Sent copy (mail still sends).
  imapHost: text("imap_host"),
  imapPort: integer("imap_port"),
  // Overridable only because a few providers authenticate IMAP as a different
  // address than SMTP; null means "same as email".
  imapUser: text("imap_user"),
  isDefault: boolean("is_default").notNull().default(false),
  // Last result of the settings page's "Send test" — a wrong app password is
  // only discoverable by trying it, and the failure text is the whole answer.
  lastTestedAt: timestamp("last_tested_at", { withTimezone: true }),
  lastTestError: text("last_test_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type EmailAccount = typeof emailAccounts.$inferSelect;
export type NewEmailAccount = typeof emailAccounts.$inferInsert;

// Which send-moment a preset applies to — mirrors the initial-outreach vs.
// follow-up split that already exists in the LeadActions/PipelineActions UI.
export const PRESET_TYPES = ["initial_outreach", "follow_up"] as const;
export type PresetType = (typeof PRESET_TYPES)[number];
export const presetTypeEnum = pgEnum("preset_type", PRESET_TYPES);

// SMS (texted, tied to a listing) vs email (sent via SMTP, often to a
// realtor with no listing at all — see the cold-email Compose flow). Lives
// on the preset rather than the variant since a preset is one coherent
// channel — mixing sms/email variants within one preset would break the
// existing "one preset = one thing being A/B tested" shape.
export const MESSAGE_CHANNELS = ["sms", "email"] as const;
export type MessageChannel = (typeof MESSAGE_CHANNELS)[number];
export const messageChannelEnum = pgEnum("message_channel", MESSAGE_CHANNELS);

export const MESSAGE_RESULTS = ["pending", "quoted", "booked", "declined"] as const;
export type MessageResult = (typeof MESSAGE_RESULTS)[number];
export const messageResultEnum = pgEnum("message_result", MESSAGE_RESULTS);

// How the Messaging page and the iPhone's templates list group a template
// (2026-12-09), replacing name prefixes ("Feed: …", "Cold pitch: …", "Auto: …"):
// outreach = the first cold text; outreach_follow_up = the cold follow-ups and
// their pitches; reply = what goes out after an agent answers (portfolio link,
// samples email, the auto-reply texts); follow_up = the Follow up page's feeds.
// `type` stays (initial_outreach for outreach, follow_up for the rest) because
// every send path filters on it. Null = derived from type (presetCategory()).
export const PRESET_CATEGORIES = ["outreach", "outreach_follow_up", "reply", "follow_up"] as const;
export type PresetCategory = (typeof PRESET_CATEGORIES)[number];

export const messagePresets = pgTable("message_presets", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  type: presetTypeEnum("type").notNull(),
  category: text("category").$type<PresetCategory>(),
  // Stable id for templates code looks up (the Follow up feeds' presets, the
  // cold follow-ups): set to the template's old name on 2026-12-09, so the
  // name itself can be edited freely. Never shown. See lib/feedTemplates.ts.
  systemKey: text("system_key").unique(),
  channel: messageChannelEnum("channel").notNull().default("sms"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),

  // Set when a preset with send history is "deleted" from the Messaging
  // page. It's hidden there instead of removed, because its message_sends
  // rows are often the only record that those agents were contacted —
  // deleting them would let the app treat those agents as never contacted.
  archivedAt: timestamp("archived_at", { withTimezone: true }),

  // Targeting criteria for auto-recommending this preset in the Send
  // message dialog — all nullable, null meaning "no constraint on this
  // dimension". A listing must satisfy every criterion a preset actually
  // sets to be eligible; among eligible presets the one with the most
  // criteria set (most specific) is recommended. See scorePresetMatch in
  // src/app/messageActions.ts.
  minScore: integer("min_score"),
  maxScore: integer("max_score"),
  minPrice: integer("min_price"),
  maxPrice: integer("max_price"),
  maxListingAgeDays: integer("max_listing_age_days"),
  minPhotoCount: integer("min_photo_count"),
  maxPhotoCount: integer("max_photo_count"),
  // Restrict to one Leads-page section (photo / video / backup / unlikely).
  // The only criterion that can talk about intent rather than measurements,
  // and the reason the AI-draft preset can be recommended for exactly the
  // listings whose photos are weak.
  leadSection: text("lead_section"),
  // true = only coming soon listings, false = only ones already on the
  // market, null = either. Lets a "Coming Soon" template outrank a general
  // photo-section one for the listings it was written for.
  comingSoon: boolean("coming_soon"),
  // true = only listings that are "sitting" (a price cut in the last 30 days,
  // or 30+ days on the market), false = only fresh ones, null = either. The
  // AI draft takes the sitting ones, since it can mention the cut or the time
  // on market and a fixed template can't.
  sitting: boolean("sitting"),
  // A template written around a client in the agent's office ("I recently did
  // some work for {{officeClient}}"). Only offered, and always recommended,
  // for a lead whose agent is in the same office as a client (see
  // lib/clientOffices.ts); never for anyone else, since the line would be false.
  sameOffice: boolean("same_office").notNull().default(false),
  // A same-office template written for one office only (RE/MAX Integrity in
  // Roseburg, where he shoots for several agents: "I do photography for a few
  // of the agents at your office"). Matched by officeKey and sameArea in
  // lib/clientOffices.ts; for that office it replaces the general one.
  officeBrokerage: text("office_brokerage"),
  officeCity: text("office_city"),

  // Marks the one system preset per type whose "variants" aren't
  // hand-written — each is drafted live per listing by draftMessage() (see
  // src/lib/draftMessage.ts), using that listing's photo score, details,
  // and the agent's profile/relationship status, then only persisted (as a
  // real messagePresetVariants row) at the moment it's actually sent. Not
  // user-creatable; ignored by the criteria-matching recommendation logic
  // since it's always the recommended default when enabled. See
  // ensureAiDraftPresets in src/app/messageActions.ts.
  aiGenerated: boolean("ai_generated").notNull().default(false),

  // Files sent with every message from this preset: a pricing sheet or
  // portfolio samples on an email, a vCard or photos on a text. A text's only
  // go out from the iPhone app, since the web can do no more than open an
  // sms: link, which can't carry a file. The
  // bytes live right here (base64, see encodeAttachment in
  // src/lib/attachments.ts), not in external storage — every send (bulk or
  // single) reads this same row, so nothing ever re-fetches the file over
  // the network. That used to go through Vercel Blob keyed by URL, which
  // meant nodemailer's per-recipient href fetch re-downloaded the same file
  // from Blob on every single send; storing the bytes inline removes that
  // entirely. Uploaded/removed from the preset's own management UI rather
  // than re-attached per send, since the whole point of the Compose flow is
  // ~2 seconds per realtor.
  attachments: jsonb("attachments").$type<PresetAttachment[]>().notNull().default([]),

  // Marks a preset the delete button refuses to touch regardless of send
  // history — used for the seeded "Blank" email preset (see
  // ensureBlankEmailPreset in composeEmailActions.ts), which should always
  // be available as a scaffold even with zero sends. Unlike aiGenerated,
  // the variant body/subject stays fully user-editable.
  protected: boolean("protected").notNull().default(false),

  // Whether a send from this preset pursues the listing itself (Coming Soon,
  // Bad Photos, video: the listing goes to the Pipeline as "contacted") or
  // just uses it as the reason to text the agent about Lukas (Backup Option:
  // the listing goes to "outreach" and stays out of the Pipeline).
  pitchesListing: boolean("pitches_listing").notNull().default(true),

  // SMS only. A short second text sent right after this one, by hand: tapping
  // Send copies it to the clipboard on the way into Messages, so it's one
  // paste. "Mind if I send over a few samples…" on the outreach templates.
  secondMessage: text("second_message"),
  // SMS only. The email the message detail's "Send samples" button sends when
  // someone replies to a text from this preset (see
  // src/app/messaging/replyActions.ts).
  //
  // Superseded on 2026-10-10 by quickActionPresetIds below, which was filled
  // from it. No longer read; kept so a schema push doesn't drop the column.
  followUpEmailPresetId: uuid("follow_up_email_preset_id").references((): AnyPgColumn => messagePresets.id, {
    onDelete: "set null",
  }),

  // The templates offered as one-tap buttons on a message sent from this one,
  // in the order shown: "Send samples" (an email), "Photo samples" and "Send
  // contact" (texts with attachments). An email one is sent by the server; a
  // text one opens Messages on the phone, attachments and all. Ids of other
  // presets, kept as a list rather than a join table because the order matters
  // and there are only ever a handful. See lib/quickActions.ts.
  quickActionPresetIds: jsonb("quick_action_preset_ids").$type<string[]>().notNull().default([]),
  // A template that exists only to be one of those buttons (the vCard, the
  // photo samples): left out of the send dialogs, where it would never be the
  // right first thing to say.
  quickActionOnly: boolean("quick_action_only").notNull().default(false),
});

export interface PresetAttachment {
  id: string;
  filename: string;
  content: string; // base64-encoded file bytes
  /** Set on upload since 2026-10-10; older ones are worked out from the filename. */
  contentType?: string;
  /**
   * Only for this market (lib/markets.ts), sent with the template's variant
   * for that market in place of the untagged file of the same name, and
   * never with any other variant (attachmentsForMarket). The Portland pricing
   * sheet, 2026-11-14. Unset = every market.
   */
  market?: string | null;
}

/**
 * What an email variant does with the photos attached to its template:
 * "inline" shows them in the body where it says {{photos}}, "omit" leaves them
 * off (the plain version of the same email). `dropAttachments` are other files
 * on the template to leave off, by filename. A variant with none of this
 * attaches everything, photos included, like any email.
 */
export interface VariantInlinePhotos {
  place: "inline" | "omit";
  dropAttachments?: string[];
}

export type MessagePreset = typeof messagePresets.$inferSelect;
export type NewMessagePreset = typeof messagePresets.$inferInsert;

// A/B variants of a preset. body supports {{firstName}} / {{street}}
// placeholders — see renderMessageBody in src/lib/messageTemplate.ts.
export const messagePresetVariants = pgTable("message_preset_variants", {
  id: uuid("id").primaryKey().defaultRandom(),
  presetId: uuid("preset_id")
    .notNull()
    .references(() => messagePresets.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  // Only used (and required, enforced in createVariant/updateVariant) when
  // the parent preset's channel is "email" — sms has no subject line.
  subject: text("subject"),
  body: text("body").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  // The market this variant is written for (lib/markets.ts: local, regional,
  // portland); null = the template's regular wording. A listing in a market
  // that has enabled variants of its own rotates through only those; every
  // other listing rotates through the regular ones. Lets Portland say "I do
  // real estate photography in the Portland area" while stats stay per template.
  market: text("market"),
  // Texts only: leave off the template's secondMessage ("Would it be okay if
  // I sent over a few samples…") for this variant, because its own body
  // already asks. Lets one variant test a single-text opener (2026-12-01).
  skipSecondMessage: boolean("skip_second_message").notNull().default(false),
  // Texts only (2026-12-09): the messages sent after `body`, each its own
  // text, in order. Replaced the preset's secondMessage + skipSecondMessage
  // (filled from them, no longer read). A link is always its own message
  // (splitLinkMessages in lib/template/messages.ts enforces it at render).
  moreMessages: text("more_messages").array().notNull().default(sql`'{}'::text[]`),
  // Share of the A/B rotation relative to the other enabled variants of the
  // same template + market: four at 0.25 together go out as often as one at 1
  // (lib/variantRotation.ts). Always above 0; disable a variant to stop it.
  weight: doublePrecision("weight").notNull().default(1),
  // When the variant was last restored or its weight/market changed, which
  // restarts its group's rotation counts. Null = created_at.
  rotationSince: timestamp("rotation_since", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Hidden from the Messaging page's variant lists (shown only under
  // "Archived") and never rotated. Kept, not deleted: message_sends point here.
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  // Email only, and the one case where an email isn't plain text: see
  // VariantInlinePhotos and lib/emailPhotos.ts. Null for every other variant.
  inlinePhotos: jsonb("inline_photos").$type<VariantInlinePhotos>(),
});

export type MessagePresetVariant = typeof messagePresetVariants.$inferSelect;

// Interchangeable message parts (2026-12-21). A template body can say
// {{> greeting}}; each send picks one enabled version of that part (weighted,
// deterministic per agent + template, lib/template/parts.ts) so first texts
// don't all open with the same words (carrier/iMessage filters flag repeated
// openers — exports/warmup-research/REPORT.md). Shared across templates.
export const messageParts = pgTable("message_parts", {
  id: uuid("id").primaryKey().defaultRandom(),
  // What templates write between {{> and }}: letters, digits, underscore.
  name: text("name").notNull().unique(),
  // What the part is for, shown on the Messaging page.
  description: text("description"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
});

export type MessagePart = typeof messageParts.$inferSelect;

export const messagePartVersions = pgTable("message_part_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  partId: uuid("part_id")
    .notNull()
    .references(() => messageParts.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  // Template text: variables and {{#if}} allowed, no {{> part}} inside a part.
  // May be empty (a part that is sometimes left out).
  body: text("body").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  // Relative share of picks among the part's enabled versions (above 0).
  weight: doublePrecision("weight").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Kept, not deleted, once a send used it: message_sends.part_picks point here.
  archivedAt: timestamp("archived_at", { withTimezone: true }),
});

export type MessagePartVersion = typeof messagePartVersions.$inferSelect;
export type NewMessagePresetVariant = typeof messagePresetVariants.$inferInsert;

// One row per actual text sent — the append-only log the A/B stats are
// built from. respondedAt and result are independent: respondedAt is a
// fact set once, the first time the agent replies; result reflects the
// send's current outcome and is always overwritable (so "replied, then
// declined" — or "replied, then booked" — is captured correctly instead of
// getting stuck on whichever transition happened first). See
// resolveSendOutcome in src/app/actions.ts.
export const messageSends = pgTable("message_sends", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Nullable as of the cold-email feature — a cold-emailed realtor found on
  // an external list has no listing at all. Which agent got the message is
  // tracked via agentId below instead (previously only derivable by joining
  // through listingId -> listings.agentPhone, which breaks once listingId
  // can be null).
  listingId: uuid("listing_id").references(() => listings.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").references((): AnyPgColumn => agents.id, { onDelete: "set null" }),
  // The shoot a cold follow-up was about ("I just shot one down the road"),
  // so the portfolio page built for the reply leads with it (2026-11-15).
  featuredBookingId: uuid("featured_booking_id").references((): AnyPgColumn => bookings.id, { onDelete: "set null" }),
  presetId: uuid("preset_id")
    .notNull()
    .references(() => messagePresets.id),
  variantId: uuid("variant_id")
    .notNull()
    .references(() => messagePresetVariants.id),
  type: presetTypeEnum("type").notNull(),
  // Denormalized from the preset, same pattern `type` already uses.
  channel: messageChannelEnum("channel").notNull().default("sms"),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  respondedAt: timestamp("responded_at", { withTimezone: true }),
  result: messageResultEnum("result").notNull().default("pending"),
  // What actually went out, edits included, and the name it greeted. The
  // linked agent can be someone else on the same number (a team line), so
  // re-rendering the template with agents.name could show the wrong person.
  // Null on rows from before 2026-10-19, which fall back to re-rendering.
  body: text("body"),
  recipientName: text("recipient_name"),
  // Which version of each {{> part}} this send used: { partName: versionId }.
  // Null when the template has no parts. The per-part-version stats source.
  partPicks: jsonb("part_picks").$type<Record<string, string>>(),
});

export type MessageSend = typeof messageSends.$inferSelect;
export type NewMessageSend = typeof messageSends.$inferInsert;

// One row per subscribed device (the iOS PWA install, a desktop browser,
// etc) — endpoint is the browser-assigned push URL and is unique per
// device/install, so re-subscribing (e.g. after reinstalling the PWA)
// just upserts. See src/lib/push.ts for how these get used.
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscription = typeof pushSubscriptions.$inferInsert;

// Every touch with an agent that isn't a templated send: calls either way,
// texts and emails that happened outside the app, someone getting back to you.
//
// Deliberately separate from messageSends rather than folded into it.
// messageSends requires presetId/variantId because its whole job is per-variant
// A/B attribution; a "they called me" has no preset, so putting it there would
// mean nullable attribution columns (weakening the stats) or inventing preset
// rows. The two are merged at read time into one timeline instead — see
// getAgentTimeline.
export const INTERACTION_CHANNELS = ["call", "text", "email", "in_person", "other", "instagram_dm"] as const;
export type InteractionChannel = (typeof INTERACTION_CHANNELS)[number];
export const interactionChannelEnum = pgEnum("interaction_channel", INTERACTION_CHANNELS);

export const INTERACTION_DIRECTIONS = ["outbound", "inbound"] as const;
export type InteractionDirection = (typeof INTERACTION_DIRECTIONS)[number];
export const interactionDirectionEnum = pgEnum("interaction_direction", INTERACTION_DIRECTIONS);

// Stored as channel x direction x outcome rather than a flat list of a dozen
// values ("called them, no answer"), so a question like "how many calls did I
// make this month" is a filter instead of string-matching enum names. The UI
// still offers the flat phrasing.
export const INTERACTION_OUTCOMES = ["answered", "no_answer", "voicemail", "sent", "not_sent"] as const;
export type InteractionOutcome = (typeof INTERACTION_OUTCOMES)[number];
export const interactionOutcomeEnum = pgEnum("interaction_outcome", INTERACTION_OUTCOMES);

export const agentInteractions = pgTable("agent_interactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  // Which property the touch was about, when it was about one at all — a call
  // out of the blue isn't tied to a listing.
  listingId: uuid("listing_id").references((): AnyPgColumn => listings.id, { onDelete: "set null" }),

  channel: interactionChannelEnum("channel").notNull(),
  direction: interactionDirectionEnum("direction").notNull(),
  // Null means unknown or not applicable — an email doesn't have an outcome the
  // way a call does.
  outcome: interactionOutcomeEnum("outcome"),
  // Which Follow up feed the text or call was started from ("relaunch",
  // "twilight_gift", …; FollowUpFeedKey), so each feed's reply rate can be
  // measured and the ones that don't work cut. Null when it wasn't one.
  followUpFeed: text("follow_up_feed"),
  note: text("note"),

  // When it actually happened, which is not necessarily when it was recorded:
  // the Add-interaction form can backdate a call from yesterday.
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),

  // Set when the app started this interaction but can't know how it went. The
  // Call button hands off to the phone dialer and the text button to Messages,
  // so at tap time there's no way to tell whether they picked up or whether the
  // text was ever actually sent. Rather than assert an outcome that might be
  // false, the row is parked here and the app asks on the way back in. Cleared
  // once answered or skipped.
  pendingSince: timestamp("pending_since", { withTimezone: true }),

  // The optimistic send this interaction is asking about, so resolving a text
  // as "didn't send" can remove a send that never happened instead of leaving
  // it inflating the variant's numbers.
  messageSendId: uuid("message_send_id").references(() => messageSends.id, { onDelete: "set null" }),

  // The listing status at the moment this interaction was started, captured
  // before the app optimistically advanced it. A "no, I didn't send it" answer
  // has to put the listing back exactly where it came from: an
  // initial_outreach can be sent from "new" (the leads page) or "saved" (the
  // pipeline's saved row), and restoring a hardcoded "new" dropped a triaged
  // lead back onto the leads queue as if it had never been touched.
  listingStatusBefore: text("listing_status_before"),

  // "app" = recorded automatically from an action in the app, "manual" = typed
  // in afterwards, "backfill" = reconstructed in bulk from older evidence
  // (inbox replies, an agent's notes) by scripts/backfill-interactions.mjs,
  // "instagram" = synced from the Instagram DM outreach job
  // (POST /api/app/v1/agents/instagram-dm).
  // Worth distinguishing: one is observed, the others are remembered or
  // inferred, and a backfilled row is the weakest of the three.
  source: text("source").notNull().default("manual"),

  // Stable idempotency key for externally synced interactions (Instagram DM
  // job) so retrying the same send doesn't duplicate history. Unique when
  // present; null for app/manual rows.
  sourceKey: text("source_key").unique(),

  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type AgentInteraction = typeof agentInteractions.$inferSelect;
export type NewAgentInteraction = typeof agentInteractions.$inferInsert;

// Every change to an agent's relationshipStatus, with what most likely caused
// it. Written only by a database trigger (drizzle/0006_agent_status_changes.sql),
// so a change from any path (web, iPhone, MCP, a script) is caught and no app
// code writes here. Started 2026-11-09; nothing before then is recorded.
//
// Attribution is the outreach in the ATTRIBUTION window before the change:
// the latest outbound text/call/email (its Follow Up feed, if from one), the
// latest templated send (its preset), and the latest reply. `attribution` is
// the one-line verdict: "feed:drone_booking", "template:Free drone with
// booking", or "manual" when nothing went out in the window.
export const agentStatusChanges = pgTable("agent_status_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  // Null for an agent created with a status already set.
  fromStatus: agentRelationshipStatusEnum("from_status"),
  toStatus: agentRelationshipStatusEnum("to_status").notNull(),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  attribution: text("attribution").notNull(),
  followUpFeed: text("follow_up_feed"),
  presetId: uuid("preset_id").references(() => messagePresets.id, { onDelete: "set null" }),
  messageSendId: uuid("message_send_id").references(() => messageSends.id, { onDelete: "set null" }),
  outboundInteractionId: uuid("outbound_interaction_id").references(() => agentInteractions.id, { onDelete: "set null" }),
  inboundInteractionId: uuid("inbound_interaction_id").references(() => agentInteractions.id, { onDelete: "set null" }),
});

export type AgentStatusChange = typeof agentStatusChanges.$inferSelect;

// "Pass" on a Follow up card: this agent isn't a fit for this one feed's text,
// without hiding them anywhere else (the old snooze hid them from every feed
// for weeks). With a listing, the pass covers that listing in that feed, so
// their next listing can still come up there; without one (a check-in, a link
// nudge) it covers the agent in that feed for good. Read by
// follow-up/feeds/history.ts. Started 2026-11-12.
export const followUpPasses = pgTable("follow_up_passes", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  // FollowUpFeedKey: "congrats", "near_shoot", …
  feed: text("feed").notNull(),
  listingId: uuid("listing_id").references((): AnyPgColumn => listings.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type FollowUpPass = typeof followUpPasses.$inferSelect;

// Messages written ahead of time and sent later — a batch of listing texts
// to work through, or an email that shouldn't go out the instant someone
// replies. Channel-agnostic: each row is a text or an email. Nothing here
// sends on its own; every row goes out from the Queue page's Send button,
// which hands off to the same send actions the rest of the app uses (so the
// send lands in message_sends and contact history exactly like any other).
// Queued rows show in the agent's contact history as scheduled, but don't
// count as contact for the Already-contacted badge until actually sent.
export const QUEUED_MESSAGE_STATUSES = ["queued", "sent", "skipped"] as const;
export type QueuedMessageStatus = (typeof QUEUED_MESSAGE_STATUSES)[number];
export const queuedMessageStatusEnum = pgEnum("queued_message_status", QUEUED_MESSAGE_STATUSES);

export const queuedMessages = pgTable("queued_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id, { onDelete: "cascade" }),
  listingId: uuid("listing_id").references((): AnyPgColumn => listings.id, { onDelete: "cascade" }),
  channel: messageChannelEnum("channel").notNull(),
  type: presetTypeEnum("type").notNull().default("initial_outreach"),
  // Attribution for the send this becomes. A null variantId means an AI
  // draft, materialized into a variant at send time like any other.
  presetId: uuid("preset_id").references(() => messagePresets.id, { onDelete: "set null" }),
  variantId: uuid("variant_id").references(() => messagePresetVariants.id, { onDelete: "set null" }),
  subject: text("subject"),
  body: text("body").notNull(),
  // AI-drafted rows are queued before their draft exists: "pending" until
  // the draft is written into body/subject (src/lib/queueMessages.ts), or
  // "failed" if drafting errored. Neither can be sent. Null = ready.
  draftStatus: text("draft_status"),
  // Optional steering for the AI draft ("mention the price cut").
  draftInstruction: text("draft_instruction"),
  // Overrides the agent's phone/email on file, when set.
  recipient: text("recipient"),
  // Earliest it should go out. Sends are further held to 8 AM–9 PM Pacific
  // (see src/lib/queue.ts).
  sendAfter: timestamp("send_after", { withTimezone: true }).notNull().defaultNow(),
  // A chained step: waits for this other queued message to be sent, then
  // becomes due delayMinutes after that actual send.
  afterQueuedId: uuid("after_queued_id").references((): AnyPgColumn => queuedMessages.id, { onDelete: "set null" }),
  delayMinutes: integer("delay_minutes"),
  status: queuedMessageStatusEnum("status").notNull().default("queued"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  // The pending "did it send?" interaction a text handoff created — so
  // answering "didn't send" puts this row back in the queue.
  interactionId: uuid("interaction_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type QueuedMessage = typeof queuedMessages.$inferSelect;

// ---------------------------------------------------------------------------
// Finances: what the business spends and drives. Revenue stays on bookings
// (line items); these are the other side of the ledger. The math that joins
// them lives in src/lib/finance.

// One drive, not one booking: a day trip to Klamath Falls for two jobs is one
// trip, and so is a drive to drop flash drives off for an agent, which has no
// booking at all. Each row is a line of the IRS mileage log: date, where,
// why, how far.
export const trips = pgTable("trips", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Wall-clock Pacific date ("2026-10-15"), like reminders.date.
  date: date("date", { mode: "string" }).notNull(),
  // The business purpose, as the mileage log reads it.
  purpose: text("purpose").notNull(),
  // TRIP_CATEGORIES in src/lib/finance/categories.ts.
  category: text("category").notNull().default("shoot"),
  // The stops, one per line, not counting home at either end.
  stops: text("stops"),
  miles: real("miles").notNull(),
  driveMinutes: integer("drive_minutes"),
  // The miles came from a route estimate rather than the odometer or Lukas.
  milesEstimated: boolean("miles_estimated").notNull().default(false),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Trip = typeof trips.$inferSelect;
export type NewTrip = typeof trips.$inferInsert;

// The jobs a trip was for. A trip's miles, gas and drive time are split
// across them by revenue (see allocateTrip).
export const tripBookings = pgTable(
  "trip_bookings",
  {
    tripId: uuid("trip_id")
      .notNull()
      .references(() => trips.id, { onDelete: "cascade" }),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.bookingId] })]
);

export const expenses = pgTable("expenses", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Wall-clock Pacific date of the charge.
  date: date("date", { mode: "string" }).notNull(),
  // Cents: receipts aren't whole dollars the way line items are.
  amountCents: integer("amount_cents").notNull(),
  vendor: text("vendor"),
  description: text("description").notNull(),
  // EXPENSE_CATEGORIES in src/lib/finance/categories.ts.
  category: text("category").notNull(),
  // How much of it is a tax deduction: 100, 50 (a client meal) or 0 (gas and
  // car washes, which the standard mileage rate already covers; personal
  // spending; a meal alone on a day trip).
  deductiblePercent: integer("deductible_percent").notNull().default(100),
  // Gas only. pricePerGallon prices every trip until the next fill-up.
  gallons: real("gallons"),
  pricePerGallon: real("price_per_gallon"),
  // Paid on a personal card for the business.
  paidPersonally: boolean("paid_personally").notNull().default(false),
  // A yearly charge (Upbeat, ZillAPI) is spread over this many months in the
  // monthly view, starting the month it was paid. Taxes count it when paid.
  spreadMonths: integer("spread_months").notNull().default(1),
  // Money back on it: all of amountCents (returned) or part (one item off
  // the order). Everything that adds up costs and deductions uses
  // amountCents - refundedCents; refundedOn is when the refund came in.
  refundedCents: integer("refunded_cents").notNull().default(0),
  refundedOn: date("refunded_on", { mode: "string" }),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  tripId: uuid("trip_id").references(() => trips.id, { onDelete: "set null" }),
  // The paper trail's number, continuing the finances repo's 101, 102, ...
  receiptNumber: integer("receipt_number").unique(),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Photographers Lukas subcontracts shoots to (bookings.shooterId). Kept as
// their own rows so a year's pay adds up per person for the 1099-NEC, and so
// a W-9 on file can be noted against them.
export const shooters = pgTable("shooters", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  phone: text("phone"),
  email: text("email"),
  notes: text("notes"),
  // The market they shoot (markets.key); null = not placed in one yet.
  marketKey: text("market_key").references((): AnyPgColumn => markets.key, { onDelete: "set null", onUpdate: "cascade" }),
  // Short name on cards ("Chris"); null = name.
  label: text("label"),
  // "main": outreach is centred on them; "backup": on cards, never steers sorting.
  role: text("role").notNull().default("main"),
  // Where they're based, for drive times and who owns a listing.
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  // Drive minutes (one way) with no drive charge, and dollars per hour past it (null = no charge).
  freeMinutes: integer("free_minutes").notNull().default(60),
  drivePerHour: integer("drive_per_hour"),
  // Flat travel surcharge by town (lowercase town -> dollars), e.g. Jenny's
  // $30 for Lincoln County towns. A listed town's fee replaces the
  // drive-per-hour estimate; unlisted towns fall back to it.
  travelFees: jsonb("travel_fees").$type<Record<string, number>>().notNull().default({}),
  // The farthest they'll drive one way, minutes; null = no limit. Past it
  // they're off the card and never own the listing.
  maxMinutes: integer("max_minutes"),
  // Outreach order among a market's mains (Lukas, 2026-12-07, coast:
  // Christian before Jenny): every tier-1 shooter's listings come before any
  // tier-2 one's, round-robin within a tier.
  outreachTier: integer("outreach_tier").notNull().default(1),
  // How they shoot: "hdr" (Lukas also pays an editor, HDR_EDITOR_COST, per
  // job) or "flambient" (Lukas blends it himself in the Flambient app).
  style: text("style").notNull().default("hdr"),
  // What Lukas pays them per job, dollars (lib/markets.ts ShooterRates).
  rates: jsonb("rates").$type<ShooterRates>().notNull().default({}),
  // Off = kept for history and pay, gone from cards and sorting.
  active: boolean("active").notNull().default(true),
  w9OnFile: boolean("w9_on_file").notNull().default(false),
  // Whether they've signed Lukas's subcontracting contract.
  contractSigned: boolean("contract_signed").notNull().default(false),
  // Their photos for the portfolio pages of their market (public paths or URLs).
  portfolioPhotos: jsonb("portfolio_photos").$type<{ src: string; alt: string; credit?: string | null }[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** What Lukas pays a shooter per job (whole dollars); a missing key = not agreed yet. */
export interface ShooterRates {
  photo?: number;
  photoDrone?: number;
  video?: number;
  drone?: number;
}

// The areas Lukas works, one row each (lib/markets.ts reads them; since
// 2026-11-25, before that a hardcoded list). kind "local" (around Winston,
// by the drive table) and "regional" (the rest of Oregon he drives to) are
// his own; "shooter" markets are shot by subcontracted photographers
// (shooters.market_key). A listing lands in a shooter market by its town
// (`cities`) or, failing that, its geocode inside `point_area` around
// `base`. status: testing / active show as tabs, quotas and funnel rows;
// paused / killed keep their listings and history but drop off the tabs
// and quotas, and their search sources stop syncing.
export const markets = pgTable("markets", {
  key: text("key").primaryKey(),
  label: text("label").notNull(),
  kind: text("kind").notNull().default("shooter"),
  status: text("status").notNull().default("testing"),
  sortOrder: integer("sort_order").notNull().default(100),
  // Two-letter state it's in; `states` = other states its towns may be in (Portland: WA).
  state: text("state").notNull().default("OR"),
  states: text("states").array().notNull().default(sql`'{}'::text[]`),
  timeZone: text("time_zone").notNull().default("America/Los_Angeles"),
  base: jsonb("base").$type<{ name: string; lat: number; lng: number }>(),
  // Lowercase town → [lat, lng] centre.
  cities: jsonb("cities").$type<Record<string, [number, number]>>().notNull().default({}),
  pointArea: jsonb("point_area").$type<{ minLat?: number; maxLat?: number; minLng?: number; maxLng?: number; radiusMiles: number }>(),
  areaCodes: text("area_codes").array().notNull().default(sql`'{}'::text[]`),
  drive: jsonb("drive").$type<{ startMinutes: number; minutesPerMile: number }>(),
  areaPhrase: text("area_phrase"),
  // Lowercase town → its own {{area}} wording, beating area_phrase for that
  // town (Portland: vancouver → "in the Vancouver area").
  townPhrases: jsonb("town_phrases").$type<Record<string, string>>().notNull().default({}),
  portfolioArea: text("portfolio_area"),
  pageLocation: text("page_location"),
  vcardCity: text("vcard_city"),
  vcardNote: text("vcard_note"),
  jobsPerWeek: real("jobs_per_week").notNull().default(0),
  // What agents here pay (lib/portfolioPrices.ts keys); a missing key = the default.
  prices: jsonb("prices").$type<Partial<PortfolioPrices>>().notNull().default({}),
  // Market consolidation (2026-12-08, exports/cleanup-audit/04-markets.md):
  // a market row holds everything about the market; code keeps only the
  // standard defaults. Effective prices = DEFAULT_PORTFOLIO_PRICES, then the
  // pricing template's prices, then `prices` above (overrides only).
  pricingTemplate: text("pricing_template").notNull().default("standard"),
  // Packages (2026-12-10, lib/pricingMenu.ts): named bundles at one price plus
  // small-print notes, rendered on agent/area pages, the pricing sheet and the
  // booking form. Null = the original photos + bundle layout.
  pricingMenu: jsonb("pricing_menu").$type<PricingMenu>(),
  // Auto replies to agents' texts in this market (AUTO_REPLY_MODES; schema
  // bottom). Off until Lukas turns it on.
  autoReplyMode: text("auto_reply_mode").notNull().default("off"),
  // Lukas's number agents in this market see (website, agent pages, vCard,
  // signatures); websitePhone only when the public site shows another one.
  phone: text("phone"),
  websitePhone: text("website_phone"),
  // Public area page (/area/<areaSlug>, unique by convention); null = none.
  areaSlug: text("area_slug"),
  areaPage: jsonb("area_page").$type<MarketAreaPage>(),
  // Portfolio-page defaults for agents in this market.
  portfolio: jsonb("portfolio").$type<MarketPortfolioSettings>().notNull().default({}),
  // Outreach rules: weekly targets, price floor, brokers to skip/prefer.
  outreach: jsonb("outreach").$type<MarketOutreachSettings>().notNull().default({}),
  // Named town groups inside the market (e.g. Roseburg within local) with
  // their own {{area}} wording.
  subRegions: jsonb("sub_regions").$type<MarketSubRegion[]>().notNull().default([]),
  // Agent pages here (Lukas, 2026-11-27, for Sacramento while every job is in
  // Oregon): "Recent work" with each card naming only its street, no number
  // or town, so an out-of-state agent doesn't read "Oregon" and pass.
  listingsStreetOnly: boolean("listings_street_only").notNull().default(false),
  // The testimonial shows the reviewer's name without their brokerage.
  testimonialNameOnly: boolean("testimonial_name_only").notNull().default(false),
  launchedAt: timestamp("launched_at", { withTimezone: true }),
  killedAt: timestamp("killed_at", { withTimezone: true }),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type MarketAreaPage = {
  title?: string;
  description?: string;
  intro?: string;
  region?: string;
  towns?: string[];
};
export type MarketPortfolioSettings = {
  streetOnly?: boolean;
  testimonialNameOnly?: boolean;
  showTourOfHomes?: boolean;
  showOffer?: boolean;
  leadPhoto?: string;
  video?: string;
};
export type MarketOutreachSettings = {
  coldTextsPerWeek?: number;
  priceFloor?: number;
  assignedMediaBrokers?: string[];
};
export type MarketSubRegion = { name: string; towns: string[]; areaPhrase?: string };

// Standard price lists a market starts from (key "standard" always exists).
export const pricingTemplates = pgTable("pricing_templates", {
  key: text("key").primaryKey(),
  label: text("label").notNull(),
  prices: jsonb("prices").$type<Partial<PortfolioPrices>>().notNull().default({}),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type MarketRow = typeof markets.$inferSelect;

export type Shooter = typeof shooters.$inferSelect;

// One run of a shooter's upload page (src/app/upload/[token]): the files they
// picked at once, plus any added while it was still going. started → the
// "started uploading" push; finished_at → the "finished" one. A batch that
// stops getting progress without finishing is a stalled upload (closed tab,
// lost signal); the page skips what's already in Dropbox when reopened.
export const uploadBatches = pgTable("upload_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  shooterId: uuid("shooter_id").references(() => shooters.id, { onDelete: "set null" }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  filesTotal: integer("files_total").notNull().default(0),
  bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
  filesDone: integer("files_done").notNull().default(0),
  bytesDone: bigint("bytes_done", { mode: "number" }).notNull().default(0),
  filesFailed: integer("files_failed").notNull().default(0),
  // Already in the folder (same name and size), so not sent again.
  filesSkipped: integer("files_skipped").notNull().default(0),
  city: text("city"),
  userAgent: text("user_agent"),
});

export type UploadBatch = typeof uploadBatches.$inferSelect;

// The upload page's log: view (page opened), start / finish (a batch),
// file_failed (detail: path — error), link (a Dropbox/Drive share link the
// shooter pasted instead of uploading), as gallery_views is for galleries.
export const UPLOAD_EVENTS = ["view", "start", "finish", "file_failed", "link"] as const;
export type UploadEvent = (typeof UPLOAD_EVENTS)[number];

export const uploadEvents = pgTable("upload_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  batchId: uuid("batch_id").references(() => uploadBatches.id, { onDelete: "cascade" }),
  event: text("event").$type<UploadEvent>().notNull(),
  detail: text("detail"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  ip: text("ip"),
  city: text("city"),
  userAgent: text("user_agent"),
});

// A Dropbox or Google Drive link a shooter pasted on their upload page
// instead of uploading, and the job of copying its files into the booking's
// Dropbox upload folder (src/lib/mediaImport.ts). The cron picks queued
// imports up, and upload_batches gives the booking dialog the same live
// progress a normal browser upload gets.
export const MEDIA_IMPORT_STATUSES = ["queued", "importing", "done", "error", "cancelled"] as const;
export type MediaImportStatus = (typeof MEDIA_IMPORT_STATUSES)[number];

export const mediaImports = pgTable("media_imports", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  batchId: uuid("batch_id").references(() => uploadBatches.id, { onDelete: "set null" }),
  sourceUrl: text("source_url").notNull(),
  /** "dropbox" or "drive". */
  kind: text("kind").notNull(),
  /** The linked folder/file's own name, for the notification text. */
  sourceName: text("source_name"),
  status: text("status").$type<MediaImportStatus>().notNull().default("queued"),
  /** Files that actually need copying (already-present ones are filesSkipped). */
  filesTotal: integer("files_total").notNull().default(0),
  filesDone: integer("files_done").notNull().default(0),
  filesFailed: integer("files_failed").notNull().default(0),
  filesSkipped: integer("files_skipped").notNull().default(0),
  bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
  bytesDone: bigint("bytes_done", { mode: "number" }).notNull().default(0),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
});

export type MediaImport = typeof mediaImports.$inferSelect;

export const MEDIA_IMPORT_FILE_STATUSES = ["pending", "uploading", "saving", "done", "failed"] as const;
export type MediaImportFileStatus = (typeof MEDIA_IMPORT_FILE_STATUSES)[number];

export const mediaImportFiles = pgTable("media_import_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  importId: uuid("import_id")
    .notNull()
    .references(() => mediaImports.id, { onDelete: "cascade" }),
  /** Dropbox: path relative to the shared folder ("" for a single-file link). Drive: the file id. */
  sourceRef: text("source_ref").notNull(),
  /** Path under the job's upload folder ("Video/DJI_0001.MP4"). */
  targetPath: text("target_path").notNull(),
  /** Known up front for Dropbox, learned from the download for Drive. */
  size: bigint("size", { mode: "number" }),
  status: text("status").$type<MediaImportFileStatus>().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  /** Dropbox save_url job, when Dropbox is fetching the file directly (no Vercel transfer). */
  dropboxJobId: text("dropbox_job_id"),
  /** When that save_url job was submitted, so one Dropbox never finishes is given up on. */
  jobStartedAt: timestamp("job_started_at", { withTimezone: true }),
  /** A streamed copy's Dropbox upload session and how much of it is in, so a run that ends mid-file resumes there. */
  uploadSessionId: text("upload_session_id"),
  uploadedBytes: bigint("uploaded_bytes", { mode: "number" }).notNull().default(0),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type MediaImportFile = typeof mediaImportFiles.$inferSelect;


export type Expense = typeof expenses.$inferSelect;
export type NewExpense = typeof expenses.$inferInsert;

// The receipt itself, kept out of the expenses row so listing expenses never
// drags the bytes along. Photos are shrunk before they get here. In the
// database rather than a public bucket because receipts show card digits.
export const receipts = pgTable("receipts", {
  id: uuid("id").primaryKey().defaultRandom(),
  expenseId: uuid("expense_id")
    .notNull()
    .unique()
    .references(() => expenses.id, { onDelete: "cascade" }),
  fileName: text("file_name").notNull(),
  mimeType: text("mime_type").notNull(),
  data: bytea("data").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── Other verticals ─────────────────────────────────────────────────────────
// Side niches outside real estate (roofing companies first, 2026-11-18), on
// purpose kept completely apart from agents, the funnel, follow-ups and
// stats: nothing here joins to the real estate tables. One page per company,
// texted by Lukas by hand (/verticals/<vertical>), served at
// lukashahn.media/<vertical>/<word>. Copy of the portfolio_* trio, scoped by
// `vertical` (a key of VERTICALS in src/lib/verticals.ts).
export const verticalLinks = pgTable("vertical_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  vertical: text("vertical").notNull(),
  // A word from PORTFOLIO_WORDS, unique within this table (the path differs from agent pages').
  slug: text("slug").notNull().unique(),
  company: text("company").notNull(),
  // First name for the page's sign-off ("Thanks for taking a look, Mike!"); the page never shows the company.
  contactName: text("contact_name"),
  phone: text("phone"),
  // Shown in the hero ("… in Salem"); blank = no place named.
  area: text("area"),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  viewCount: integer("view_count").notNull().default(0),
  firstViewedAt: timestamp("first_viewed_at", { withTimezone: true }),
  lastViewedAt: timestamp("last_viewed_at", { withTimezone: true }),
});

export type VerticalLink = typeof verticalLinks.$inferSelect;

// One visit to a vertical page; same shape and rules as portfolio_sessions.
export const verticalSessions = pgTable("vertical_sessions", {
  id: uuid("id").primaryKey(),
  linkId: uuid("link_id")
    .notNull()
    .references(() => verticalLinks.id, { onDelete: "cascade" }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  activeSeconds: integer("active_seconds").notNull().default(0),
  maxScrollPct: integer("max_scroll_pct").notNull().default(0),
  sectionSeconds: jsonb("section_seconds").$type<Record<string, number>>().notNull().default({}),
  screen: text("screen"),
  ip: text("ip"),
  city: text("city"),
  region: text("region"),
  country: text("country"),
  userAgent: text("user_agent"),
  referer: text("referer"),
});

export type VerticalSession = typeof verticalSessions.$inferSelect;

export const VERTICAL_EVENTS = ["save_contact", "text_me", "sound_on", "sound_off"] as const;
export type VerticalEvent = (typeof VERTICAL_EVENTS)[number];

export const verticalEvents = pgTable("vertical_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  sessionId: uuid("session_id")
    .notNull()
    .references(() => verticalSessions.id, { onDelete: "cascade" }),
  linkId: uuid("link_id")
    .notNull()
    .references(() => verticalLinks.id, { onDelete: "cascade" }),
  event: text("event").$type<VerticalEvent>().notNull(),
  detail: text("detail"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

// Meta (Facebook/Instagram) instant-form leads, one row per form fill
// (src/lib/meta.ts, docs/AGENT-GUIDE.md "Meta lead ads"). The leadgen webhook
// inserts the row; the answers are then fetched from the Graph API and the
// agent found or created. When that agent books, the booking is reported back
// to Meta's Conversions API as a CRM stage so the ads optimize for real jobs.
export const metaLeads = pgTable("meta_leads", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Meta's lead id: the key the Conversions API matches a CRM event on.
  leadgenId: text("leadgen_id").notNull().unique(),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  pageId: text("page_id"),
  formId: text("form_id"),
  adId: text("ad_id"),
  adName: text("ad_name"),
  adsetId: text("adset_id"),
  adsetName: text("adset_name"),
  campaignId: text("campaign_id"),
  campaignName: text("campaign_name"),
  platform: text("platform"),
  isOrganic: boolean("is_organic"),
  // The form's answers as Meta sent them: [{ name, values: [] }].
  fieldData: jsonb("field_data").$type<{ name: string; values: string[] }[]>(),
  name: text("name"),
  phone: text("phone"),
  email: text("email"),
  // When the agent submitted the form (Meta's created_time).
  leadCreatedAt: timestamp("lead_created_at", { withTimezone: true }),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  // Set once the answers are fetched and the agent linked. Null + fetchError =
  // retried by the meta cron (up to fetchAttempts 5).
  processedAt: timestamp("processed_at", { withTimezone: true }),
  fetchError: text("fetch_error"),
  fetchAttempts: integer("fetch_attempts").notNull().default(0),
  // The "Lead" stage event sent to the Conversions API on intake.
  leadEventSentAt: timestamp("lead_event_sent_at", { withTimezone: true }),
  // The first booking of this agent's made after the form fill, and when it
  // went to Meta as the "Booked" stage (bookedEventError if Meta refused).
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  bookedEventSentAt: timestamp("booked_event_sent_at", { withTimezone: true }),
  bookedEventError: text("booked_event_error"),
});

export type MetaLead = typeof metaLeads.$inferSelect;

// A shoot asked for on the booking form (/book, src/app/book; lib/bookingRequests.ts)
// instead of by text. Opened from an agent page (?p=<slug>), an area page
// (?a=<area slug>) or the main site's /book. Each one makes a tentative
// booking straight away (stage `tentative`, job_date = the first day that
// works); this row keeps what they picked, for Lukas to match against his
// shooters' days before he confirms. Deliberately minimal: what, where,
// which days, name and phone.
export const bookingRequests = pgTable("booking_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id").references(() => bookings.id, { onDelete: "set null" }),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  portfolioLinkId: uuid("portfolio_link_id").references(() => portfolioLinks.id, { onDelete: "set null" }),
  areaSlug: text("area_slug"),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  // As typed ("123 Main St, Sacramento").
  address: text("address").notNull(),
  // "photos" | "drone" | "video", as picked.
  services: text("services").array().notNull(),
  // Pacific dates ("2026-12-09") that work for them; empty = any day.
  preferredDates: text("preferred_dates").array().notNull(),
  notes: text("notes"),
  // The booking page on the agent dashboard (2026-12-29, /a/book): when in the
  // day suits them ("morning" | "midday" | "afternoon" | "any"), the package
  // they picked (lib/bookingMenu.ts: "photos", a markets.pricing_menu key, or
  // "listing"/"bundle" in a market without a menu), the add-ons on top
  // (booking services or "flyers"), and an optional email.
  preferredTime: text("preferred_time"),
  packageKey: text("package_key"),
  addOns: text("add_ons").array(),
  // How many printed flyers when add_ons has "flyers" (100, 250 or 500,
  // lib/bookingMenu.ts flyerTiers). 2026-12-29.
  flyerQuantity: integer("flyer_quantity"),
  email: text("email"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type BookingRequest = typeof bookingRequests.$inferSelect;

// ── Agent dashboard text sign-in (2026-12-29) ───────────────────────────────
// One row per code asked for at /a/login (lib/agentLogin.ts). Twilio Verify
// makes, texts and checks the code itself; this row is what the app rate-limits
// and expires on. A number that isn't an agent on file still gets a row
// (agent_id null, sent false) and the same "we texted you" answer, but no text.
export const agentLoginCodes = pgTable(
  "agent_login_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // E.164, "+15415551234".
    phone: text("phone").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    ip: text("ip"),
    // Whether a text actually went out (false: unknown number, or Twilio failed).
    sent: boolean("sent").notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_login_codes_phone_idx").on(t.phone, t.createdAt), index("agent_login_codes_ip_idx").on(t.ip, t.createdAt)]
);

export type AgentLoginCode = typeof agentLoginCodes.$inferSelect;

// ── Automated iMessage outreach (2026-12-07) ────────────────────────────────
// One row per phone number Lukas texts from automatically. Each runs on its
// own macOS user signed into its own Apple ID (the 916 is
// hahn.media.cali@icloud.com on user "sender"), where the bridge in
// bridge/imessage/ sends through Messages and reports every message it sees.
// The bridge authenticates with a bearer token; only its sha256 is stored.
// `auto_send` is the per-market switch on the Leads tab — only Lukas turns it
// on. Pacing (from exports/send-timing/REPORT.md): `send_days` (0 = Sunday)
// and the minute-of-day window in `time_zone`, at most `daily_cap` a day
// (ramped from `ramp_started_at`: 5/day week 1, 15 week 2, then the cap),
// a random `min_gap_seconds`..`max_gap_seconds` between cold texts.
export const imessageLines = pgTable("imessage_lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  marketKey: text("market_key").references(() => markets.key, { onDelete: "set null" }),
  // E.164, e.g. "+19168204640".
  phone: text("phone").notNull().unique(),
  appleId: text("apple_id"),
  label: text("label"),
  // What the number is: a Mac running the bridge, an iPhone Lukas texts from
  // by hand, or his personal number. Only imessage_bridge lines have a token.
  kind: text("kind").notNull().default("imessage_bridge"),
  deviceLabel: text("device_label"),
  tokenHash: text("token_hash").notNull(),
  autoSend: boolean("auto_send").notNull().default(false),
  dailyCap: integer("daily_cap").notNull().default(40),
  rampStartedAt: timestamp("ramp_started_at", { withTimezone: true }),
  sendDays: integer("send_days").array().notNull().default(sql`'{1,2,3,4,5}'::integer[]`),
  sendStartMinute: integer("send_start_minute").notNull().default(540),
  sendEndMinute: integer("send_end_minute").notNull().default(1020),
  // A mid-day pause for cold texts only (replies still go out), e.g. 780–840 =
  // 1–2pm, the hour with the lowest first-touch reply rate. Both null = none.
  breakStartMinute: integer("break_start_minute"),
  breakEndMinute: integer("break_end_minute"),
  timeZone: text("time_zone").notNull().default("America/Los_Angeles"),
  minGapSeconds: integer("min_gap_seconds").notNull().default(60),
  maxGapSeconds: integer("max_gap_seconds").notNull().default(300),
  // When the next cold text may go out (set after each send to now + a random gap).
  nextSendAt: timestamp("next_send_at", { withTimezone: true }),
  // Set when sending stopped on its own (failures, wrong account); cleared by Lukas.
  pausedReason: text("paused_reason"),
  // Early stop (lib/autoOutreach/health.ts, 2026-12-15): replies today are far
  // below the market's usual rate, so cold texts hold until `held_until` (the
  // next day's window) instead of burning leads. Unlike a pause it clears
  // itself. "Keep sending" sets `health_override_until` (end of the local day)
  // so the check stays quiet for the rest of that day.
  heldUntil: timestamp("held_until", { withTimezone: true }),
  heldReason: text("held_reason"),
  healthOverrideUntil: timestamp("health_override_until", { withTimezone: true }),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  // What the bridge last reported: { version, aliases, accountOk, ... }.
  lastSeenInfo: jsonb("last_seen_info").$type<Record<string, unknown>>(),
  // The market's cold queue (lib/autoOutreach/pick.ts ColdQueueEntry[]), saved
  // so the bridge's polls and the Leads tab don't rebuild the whole leads
  // board (~3 MB of Neon transfer) every few minutes; rebuilt when an hour old.
  queueSnapshot: jsonb("queue_snapshot").$type<unknown[]>(),
  queueSnapshotAt: timestamp("queue_snapshot_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ImessageLine = typeof imessageLines.$inferSelect;

// A text for a line's bridge to send: an automatic cold text (`auto_cold`,
// one or two `parts` — the template body and its second text) or one typed in
// the inbox (`manual`). status: pending → sending (claimed by the bridge) →
// sent | failed; cancelled if it became ineligible first. An agent with any
// auto_cold row is never picked again, whatever its outcome.
export const imessageOutbox = pgTable("imessage_outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id")
    .notNull()
    .references(() => imessageLines.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  listingId: uuid("listing_id").references(() => listings.id, { onDelete: "set null" }),
  presetId: uuid("preset_id").references(() => messagePresets.id, { onDelete: "set null" }),
  variantId: uuid("variant_id").references(() => messagePresetVariants.id, { onDelete: "set null" }),
  recipientPhone: text("recipient_phone").notNull(),
  parts: text("parts").array().notNull(),
  // Milliseconds the bridge waits before each part (same length as parts,
  // first 0): a typing-speed pause so a multi-text template reads as typed,
  // links pasted at once (partDelaysMs in lib/template/messages.ts). Null =
  // the bridge's own 2–4 s. The bridge stops if the recipient texts mid-job.
  partDelaysMs: integer("part_delays_ms").array(),
  // Set when this text is a step of an auto-reply run (lib/autoReply/dispatch.ts):
  // an inbound text from the agent cancels the run's still-pending rows.
  replyRunId: uuid("reply_run_id"),
  // Set when this text is a send step of an automation run (lib/automations/):
  // an inbound text from the agent cancels the rest of that run.
  automationRunId: uuid("automation_run_id"),
  status: text("status").notNull().default("pending"),
  error: text("error"),
  attempts: integer("attempts").notNull().default(0),
  messageSendId: uuid("message_send_id").references(() => messageSends.id, { onDelete: "set null" }),
  // What to record once the bridge confirms a manual row went out — a quick
  // action sent from the inbox is booked like the phone's composer books it:
  // { type: "quick_action_text", sendId, presetId, variantId } |
  // { type: "portfolio_link", agentId, url }.
  afterSend: jsonb("after_send").$type<
    | { type: "quick_action_text"; sendId: string; presetId: string; variantId: string }
    | { type: "portfolio_link"; agentId: string; url: string }
  >(),
  // Files the bridge sends after the text parts (quick actions with
  // attachments): { name, contentType } per preset attachment, fetched from
  // /api/bridge/v1/attachment.
  attachments: jsonb("attachments").$type<{ presetId?: string; fileId?: string; name: string; contentType: string | null }[]>(),
  // A manual text sent from a Follow Up card (web: /inbox?...&feed=) carries
  // its feed so the outbound interaction logged on ingest credits it, like
  // the sms: path's startPendingInteraction does.
  followUpFeed: text("follow_up_feed"),
  // The caller books this send itself (the iPhone's LeadFinder compose sheet
  // reports "sent" to whatever opened it, exactly like the Messages sheet), so
  // ingest must not log a second outbound interaction for it.
  callerRecords: boolean("caller_records").notNull().default(false),
  // Not sent before this time (null = as soon as the bridge polls). Used by
  // kind "warmup" rows (scripts/warmup-lines.mts): scheduled texts to Lukas,
  // friends and the other lines that warm a new number up before cold outreach.
  sendAfter: timestamp("send_after", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

export type ImessageOutboxRow = typeof imessageOutbox.$inferSelect;

// Every message a line's Mac sees in Messages (chat.db), either direction —
// including ones Lukas sends from the line's iPhone — keyed by Apple's guid.
// The inbox reads conversations from here (line + handle).
export const imessageMessages = pgTable("imessage_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id")
    .notNull()
    .references(() => imessageLines.id, { onDelete: "cascade" }),
  guid: text("guid").notNull().unique(),
  // The other side: E.164 phone, or an email address.
  handle: text("handle").notNull(),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  direction: text("direction").notNull(), // "in" | "out"
  body: text("body"),
  service: text("service"), // "iMessage" | "SMS"
  hasAttachments: boolean("has_attachments").notNull().default(false),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  // chat.db's error code; non-zero = not delivered.
  error: integer("error").notNull().default(0),
  outboxId: uuid("outbox_id").references(() => imessageOutbox.id, { onDelete: "set null" }),
  // Inbound only: when Lukas opened the conversation in the app.
  seenAt: timestamp("seen_at", { withTimezone: true }),
  // Inbound only: lib/replyIntent.ts's read of the burst this bubble ends
  // (email | yes | decline | complex), and the address for `email`.
  intent: text("intent"),
  intentEmail: text("intent_email"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ImessageMessage = typeof imessageMessages.$inferSelect;

// A file Lukas attached to a text sent through a LeadFinder conversation (the
// iPhone's LeadFinder compose sheet: a vCard, a photo from a shoot). Stored
// only until its bridge has sent it; the bridge fetches it once through
// /api/bridge/v1/attachment, so it's read exactly once from Neon. An outbox
// row's `attachments` entry points here with `fileId` (preset files use
// `presetId` instead).
export const imessageFiles = pgTable("imessage_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  outboxId: uuid("outbox_id").references(() => imessageOutbox.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  contentType: text("content_type"),
  size: integer("size").notNull(),
  data: bytea("data").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Auto replies (2026-12-08). An agent's reply to a cold text is read by
// Gemini (intent, stop/hostile flags, extracted email/name — never text it
// writes); ordered reply_rules whose conditions match offer candidate
// responses made only of templates; every candidate is rendered with the
// strict engine (a failed render drops it); then Gemini picks the candidate
// that reads as the most natural reply, or none → Lukas is flagged. Each
// evaluation is one reply_runs row. Mode is per market
// (markets.auto_reply_mode): off | shadow (log only) | approve (one tap in the
// inbox) | live. See lib/autoReply/ and docs/AGENT-GUIDE.md "Auto replies".
// ---------------------------------------------------------------------------

export const AUTO_REPLY_MODES = ["off", "shadow", "approve", "live"] as const;
export type AutoReplyMode = (typeof AUTO_REPLY_MODES)[number];

/** One step of a candidate response, run in order. A wait breaks the flow into segments. */
export type ReplyStep =
  | { type: "text"; presetId: string; variantId?: string | null }
  | { type: "email"; presetId: string; variantId?: string | null }
  | { type: "set_status"; relationshipStatus: string }
  | { type: "wait"; minutes: number };

export type ReplyCandidate = { label: string; steps: ReplyStep[] };

/** All set fields must match; unset = no constraint. */
export type ReplyRuleConditions = {
  intents?: string[];
  markets?: string[];
  lineIds?: string[];
  coldPresetIds?: string[];
  coldVariantIds?: string[];
  bigBrokerage?: boolean;
  hasActiveListing?: boolean;
  newAgent?: boolean;
  hasPortfolioLink?: boolean;
  hasEmail?: boolean;
  messageHasEmail?: boolean;
  weekdays?: number[]; // 0 = Sunday, line's time zone
  localMinuteFrom?: number;
  localMinuteTo?: number;
  maxReplyMinutes?: number; // reply came within N minutes of our cold text
};

export const replyRules = pgTable("reply_rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  // Lower runs first. Matching rules add their candidates; `stopAfter` ends
  // the walk; `handoff` sends the run straight to Lukas.
  position: integer("position").notNull().default(100),
  enabled: boolean("enabled").notNull().default(true),
  // Which point in a conversation this rule answers. Only "first_reply" is
  // evaluated today; later steps of multi-step flows use other keys.
  flowStep: text("flow_step").notNull().default("first_reply"),
  conditions: jsonb("conditions").$type<ReplyRuleConditions>().notNull().default({}),
  candidates: jsonb("candidates").$type<ReplyCandidate[]>().notNull().default([]),
  handoff: boolean("handoff").notNull().default(false),
  stopAfter: boolean("stop_after").notNull().default(false),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ReplyRule = typeof replyRules.$inferSelect;

export const REPLY_RUN_STATUSES = [
  "evaluating",
  "flagged", // needs Lukas: no rule, no natural candidate, AI unsure, handoff, error
  "do_not_contact", // stop/hostile: marked, nothing sent
  "shadow", // would have sent `chosen`; nothing sent
  "awaiting_approval",
  "scheduled",
  "sent",
  "cancelled", // agent texted again (re-run) or Lukas dismissed
  "failed",
] as const;
export type ReplyRunStatus = (typeof REPLY_RUN_STATUSES)[number];

export const replyRuns = pgTable("reply_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id").references(() => imessageLines.id, { onDelete: "set null" }),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  handle: text("handle").notNull(),
  // The newest inbound message this run read (the whole exchange so far is read).
  messageId: uuid("message_id").references(() => imessageMessages.id, { onDelete: "set null" }),
  flowStep: text("flow_step").notNull().default("first_reply"),
  mode: text("mode").notNull(),
  status: text("status").notNull().default("evaluating"),
  // Gemini's read: { intent, confidence, stop, hostile, email, contactName, contactPhone }.
  read: jsonb("read").$type<Record<string, unknown>>(),
  ruleIds: uuid("rule_ids").array().notNull().default(sql`'{}'::uuid[]`),
  // Rendered candidates: [{ label, ruleId, steps: [{ type, presetId, variantId, text|subject+body|status }] }].
  candidates: jsonb("candidates").$type<unknown[]>().notNull().default([]),
  chosenIndex: integer("chosen_index"),
  aiReason: text("ai_reason"),
  flagReason: text("flag_reason"),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  // Cursor into `candidates[chosenIndex].steps`: the first step this run has
  // not executed yet. A wait step parks the run and points this past itself.
  nextStep: integer("next_step").notNull().default(0),
  outboxIds: uuid("outbox_ids").array().notNull().default(sql`'{}'::uuid[]`),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ReplyRun = typeof replyRuns.$inferSelect;

// ---------------------------------------------------------------------------
// Automations (2026-12-16). One graph per automation (cold follow-up, link
// nudge, congrats, …): a source finds agents, filter nodes branch on facts,
// send nodes send Lukas's templates only (deterministic — no AI-written
// text), wait nodes pause. The graph is a JSON spec (lib/automations/spec.ts)
// stored per version; a run is one agent's trip through one version.
// Automations only ever act on conversations that started on an automated
// line. Any inbound text from the agent ends every active run for them — the
// conversation is Lukas's from then on. Mode per automation: off | shadow |
// approve | live; only Lukas flips it. See docs/AUTOMATIONS.md.
// ---------------------------------------------------------------------------

export const AUTOMATION_MODES = ["off", "shadow", "approve", "live"] as const;
export const AUTOMATION_KINDS = ["follow_up", "cold_outreach", "first_reply"] as const;
export type AutomationKind = (typeof AUTOMATION_KINDS)[number];
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

export const automations = pgTable("automations", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Stable slug, e.g. "cold-follow-up".
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description"),
  mode: text("mode").notNull().default("off"),
  // What the graph drives (AUTOMATION_KINDS): "follow_up" runs on this
  // engine's own runtime (sources, runs, approvals); "cold_outreach" decides
  // each cold-queue lead's template (or skips it) inside claimNextCold;
  // "first_reply" routes an agent's first reply to candidate template chains
  // inside lib/autoReply/trigger.ts. For the last two `mode` is unused: the
  // existing switches (imessage_lines.auto_send, markets.auto_reply_mode) stay
  // the on/off controls.
  kind: text("kind").notNull().default("follow_up"),
  // cold_outreach / first_reply only: true = the graph makes the production
  // decision; false = the legacy code (pickRecommendedPreset / reply_rules)
  // still does. Flipped only after an equivalence check, revertible.
  engineActive: boolean("engine_active").notNull().default(false),
  // The version new runs start on. Null until the first version is saved.
  currentVersionId: uuid("current_version_id"),
  // Last time the source was scanned for new agents (enrollment pacing).
  lastEnrolledAt: timestamp("last_enrolled_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Automation = typeof automations.$inferSelect;

// Every saved spec, immutable. Runs pin the version they started on.
export const automationVersions = pgTable(
  "automation_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    automationId: uuid("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull(),
    note: text("note"),
    // "lukas" (dashboard), "agent" (API/script), "seed".
    createdBy: text("created_by").notNull().default("lukas"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("automation_versions_automation_version").on(t.automationId, t.version)]
);

export type AutomationVersion = typeof automationVersions.$inferSelect;

export const AUTOMATION_RUN_STATUSES = [
  // Active — at most one per agent across all automations.
  "awaiting_approval", // parked on a send node until Lukas approves
  "scheduled", // a send is due at scheduled_for
  "waiting", // parked on a wait node until scheduled_for
  // Finished.
  "done", // walked off the end of the graph
  "shadow", // shadow mode: recorded what it would have sent, nothing sent
  "replied", // the agent texted; the conversation is Lukas's
  "handed_off", // a handoff node sent it to Lukas
  "dismissed", // Lukas dismissed it from approval
  "expired", // sat in approval too long; facts went stale
  "cancelled", // a guard failed at send time (contact since, status changed…)
  "failed", // render/send error
] as const;
export type AutomationRunStatus = (typeof AUTOMATION_RUN_STATUSES)[number];
export const ACTIVE_AUTOMATION_RUN_STATUSES = ["awaiting_approval", "scheduled", "waiting"] as const;

export const automationRuns = pgTable(
  "automation_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    automationId: uuid("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    versionId: uuid("version_id")
      .notNull()
      .references(() => automationVersions.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    // The automated line + handle of the conversation this run texts into.
    lineId: uuid("line_id").references(() => imessageLines.id, { onDelete: "set null" }),
    handle: text("handle").notNull(),
    // What the source found: (automation, dedupe_key) never enrolls twice.
    dedupeKey: text("dedupe_key").notNull(),
    listingId: uuid("listing_id").references(() => listings.id, { onDelete: "set null" }),
    mode: text("mode").notNull(),
    status: text("status").notNull(),
    // The node the run is parked on (send awaiting approval/scheduled, or wait).
    cursor: text("cursor"),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    // The source item's facts + render input, frozen at enrollment (RunContext).
    context: jsonb("context").$type<Record<string, unknown>>().notNull().default({}),
    // The rendered messages of the send the run is parked on (PendingSend).
    pending: jsonb("pending").$type<Record<string, unknown>>(),
    // Every node visited: [{ node, at, outcome, note }] (TraceEntry[]).
    trace: jsonb("trace").$type<unknown[]>().notNull().default([]),
    outboxIds: uuid("outbox_ids").array().notNull().default(sql`'{}'::uuid[]`),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("automation_runs_dedupe").on(t.automationId, t.dedupeKey),
    // One active run per agent across every automation.
    uniqueIndex("automation_runs_one_active_per_agent")
      .on(t.agentId)
      .where(sql`status in ('awaiting_approval', 'scheduled', 'waiting')`),
    index("automation_runs_due").on(t.status, t.scheduledFor),
  ]
);

export type AutomationRun = typeof automationRuns.$inferSelect;

// A Mac running the phone hub (bridge/hub/): the one process that keeps each
// plugged-in iPhone's WebDriverAgent, USB forwards, Bluetooth/MAP bridges and
// nightly re-sign healthy. It reports every minute to /api/hub/v1/report with
// its own token (sha256 in token_hash). last_report is the whole report
// (bridge/hub/SPEC.md "Report"), read defensively by lib/serverStatus.
export const phoneHosts = pgTable("phone_hosts", {
  // Tailscale machine name, e.g. "imac-server".
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  // The hub's web dashboard, e.g. "http://100.113.63.78:8790" (tailnet only).
  dashboardUrl: text("dashboard_url"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  lastReport: jsonb("last_report").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type PhoneHost = typeof phoneHosts.$inferSelect;

// Every iPhone Hahn Media owns. line_id says which number (imessage_lines row)
// the phone carries — the line's market_key is then the phone's market, which
// is how /server assigns a phone to a market. Hardware fields (udid, model,
// ios_version) are filled in by the hub when it sees the phone on USB.
export const phones = pgTable("phones", {
  // Slug, e.g. "iphone-12-pro"; also the hub's phone id.
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  hostId: text("host_id").references(() => phoneHosts.id, { onDelete: "set null" }),
  lineId: uuid("line_id")
    .unique()
    .references(() => imessageLines.id, { onDelete: "set null" }),
  udid: text("udid").unique(),
  // Dashes, e.g. "E8-A7-30-12-CF-D3".
  btAddress: text("bt_address"),
  model: text("model"),
  iosVersion: text("ios_version"),
  tailscaleName: text("tailscale_name"),
  tailscaleIp: text("tailscale_ip"),
  // Lukas's own phone: shown, never automated.
  personal: boolean("personal").notNull().default(false),
  sort: integer("sort").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Phone = typeof phones.$inferSelect;

// What happened on the texting lines' hardware, for the activity feed
// (/api/app/v1/activity): Bluetooth drops and reconnects and bridge restarts
// (read from each map-bridge heartbeat's `info.bluetooth`), phone-hub alerts
// (/api/hub/v1/alert), the 5-minute Bluetooth-line alerts
// (lib/autoOutreach/phoneAlerts.ts), and the nightly sms.db check
// (/api/hub/v1/sms-sync, kind "sms_sync", `data` = counts + missing texts).
// `dedupe_key` makes every writer idempotent (insert … on conflict do nothing).
export const bridgeEvents = pgTable("bridge_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  // bt_drop | bt_down | bridge_started | hub_alert | line_alert | sms_sync
  kind: text("kind").notNull(),
  // info | warn | error
  severity: text("severity").notNull().default("info"),
  at: timestamp("at", { withTimezone: true }).notNull(),
  lineId: uuid("line_id").references(() => imessageLines.id, { onDelete: "set null" }),
  phoneId: text("phone_id").references(() => phones.id, { onDelete: "set null" }),
  hostId: text("host_id").references(() => phoneHosts.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  detail: text("detail"),
  data: jsonb("data").$type<Record<string, unknown>>(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type BridgeEvent = typeof bridgeEvents.$inferSelect;

// An on-demand screenshot of one inbox thread, taken on the line's real iPhone
// by the phone hub driving WebDriverAgent (bridge/hub/lib/screenshot.mjs): the
// web inbox creates the row, the hub picks it up on its next report poll,
// opens Messages on the thread, captures the screen and posts the PNG back
// (/api/hub/v1/screenshot-result). status: pending → done | failed. The PNG is
// the WDA screenshot's base64; rows are pruned a week after completion.
export const screenshotRequests = pgTable("screenshot_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  lineId: uuid("line_id")
    .notNull()
    .references(() => imessageLines.id, { onDelete: "cascade" }),
  // The hub phone that took it, filled in when the hub reports the result.
  phoneId: text("phone_id").references(() => phones.id, { onDelete: "set null" }),
  // The thread's handle (E.164 phone or email), as stored on imessage_messages.
  handle: text("handle").notNull(),
  status: text("status").notNull().default("pending"),
  imageBase64: text("image_base64"),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

export type ScreenshotRequest = typeof screenshotRequests.$inferSelect;

// Unused since line chat v2 (2026-12-26): the friends are LINECHAT_CONTACTS in
// lib/lineChat.ts. Kept (empty) so db:push doesn't drop it.
export const linechatContacts = pgTable("linechat_contacts", {
  // E.164, e.g. "+15417337873".
  phone: text("phone").primaryKey(),
  label: text("label"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type LinechatContact = typeof linechatContacts.$inferSelect;

// Deliverability check (since 2026-12-17, lib/deliverability/): each run texts
// a short code from every line to the other lines and to the Twilio receiver
// (env DELIVERABILITY_TWILIO_NUMBER), then looks for it on the other side. One
// row per test text. A line whose texts don't arrive is held for the day.
export const deliverabilityChecks = pgTable(
  "deliverability_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id").notNull(),
    // morning | midday | health_hold | manual
    reason: text("reason").notNull(),
    fromLineId: uuid("from_line_id").references(() => imessageLines.id, { onDelete: "cascade" }),
    fromPhone: text("from_phone").notNull(),
    // Set when the receiver is a line; null for the Twilio receiver.
    toLineId: uuid("to_line_id").references(() => imessageLines.id, { onDelete: "cascade" }),
    toPhone: text("to_phone").notNull(),
    // The code inside the text, unique per row.
    token: text("token").notNull().unique(),
    body: text("body").notNull(),
    outboxId: uuid("outbox_id").references(() => imessageOutbox.id, { onDelete: "set null" }),
    // pending | received | missing | not_sent (the phone never took it: line offline)
    status: text("status").notNull().default("pending"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // When the run's result was acted on (hold/push); set on every row of the run.
    evaluatedAt: timestamp("evaluated_at", { withTimezone: true }),
  },
  (t) => [index("deliverability_checks_run").on(t.runId), index("deliverability_checks_status").on(t.status)]
);
