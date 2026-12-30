# LeadFinder agent guide

Read this before working with LeadFinder, whether you are coding in this repo
or acting as Lukas's assistant (logging texts, booking jobs, pulling stats).
It explains what the app holds and how to read and change that data **without
the MCP server**: SQL against the database, the app's JSON API, or the code's
own functions.

> **Keep this file current.** Any change that adds or changes a feature,
> table, column, status, API route or business rule must update the matching
> section here in the same commit. If you find it out of date, fix it.

## Who and what

Lukas Hahn runs **Hahn Media**: real estate photo, video and drone work out of
Roseburg, Oregon (Eugene, Medford, Grants Pass, Klamath and the coast too). He
finds work by texting and emailing listing agents. LeadFinder is his CRM and
back office: new listings (leads), agents, every message and reply, bookings,
client galleries, invoices and payments, the schedule, follow-ups, portfolio
pages, and his books (trips, expenses, receipts, taxes).

- Web app: Next.js 16 on Vercel, production at `https://realestate.lukashahn.art`
  (login-gated). Client galleries are public at `gallery.lukashahn.art/<token>`,
  agent portfolio pages at `r.lukashahn.media/<slug>`.
- iPhone/Mac app: SwiftUI in `ios/`, talks to `/api/app/v1/*`.
  Its Flambient screen (`ios/LeadFinder/Features/Flambient/`) talks straight to the
  Flambient Mac app over MultipeerConnectivity, with no server and no Wi-Fi network, to run
  card imports while the Mac is closed. `RemoteProtocol.swift` is a verbatim copy of
  FlambientApp's `Sources/Remote/RemoteProtocol.swift`; change both together.
- Database: Neon Postgres, schema in `src/db/schema.ts` (Drizzle). The schema
  file's comments are the best documentation of each column.

## Hard rules

1. **Never contact a real agent** (text, email, call, or anything that
   triggers one) unless Lukas explicitly asked for that specific send in this
   conversation, and he has confirmed the recipients and text. Queueing a
   message (`queued_messages`, status `queued`, MCP only; the web /queue
   page was removed 2026-12-08) is fine: it never goes out on its own. Check contact history first so nobody gets a repeat or a
   cold pitch when he already works with them.
2. **Read before you write.** Do multi-row fixes in a transaction. Never drop
   or bulk-delete data unless he asked.
3. **Times are Pacific.** Timestamps are stored UTC (`timestamptz`). Convert
   with `at time zone 'America/Los_Angeles'` before grouping by day.
   Date-only columns (`trips.date`, `reminders.date`) are already Pacific dates.
4. Shipping code: see `CLAUDE.md` (work on `main`, build-check, push, verify
   the Vercel deploy).
5. **A texted-before agent's leads only ever go in "Texted before".** A cold
   agent he has texted (and who never answered) gets the `texted` section for
   every later listing, whatever the photos, price or anything else, and no
   other Leads section, grouping or template targeting may pull them out
   (texted within the last week: `unlikely` instead). Every other section's
   templates open with "Hey, I'm Lukas", which they've already had. Any new
   section or grouping on the Leads page has to leave `texted` (and
   `unlikely`) groups alone. "Near your shoots" got this wrong once
   (2026-11-10). The rule lives in `leadSection()` (`src/lib/leadSections.ts`).

## Talking to the database

Credentials are in `.env.local` (`DATABASE_URL`). If it's missing, run
`vercel env pull .env.local`. `psql` isn't installed; use Node from the repo
root so `node_modules` resolves:

```js
// q.tmp.cjs: run with `node q.tmp.cjs`, then delete it
require("./node_modules/dotenv").config({ path: ".env.local", quiet: true });
const { neon } = require("./node_modules/@neondatabase/serverless");
const q = neon(process.env.DATABASE_URL);
(async () => {
  console.log(await q`select id, name, phone, relationship_status from agents where name ilike ${"%wergeland%"}`);
})();
```

- Values go in `${...}` (parameterized). Don't interpolate SQL fragments
  such as `interval '7 days'` that way: write them literally in the query.
- To reuse the app's own logic (stats, schedule, attribution), import it
  with tsx from an `.mts` file:

```ts
// s.tmp.mts: run with `npx tsx s.tmp.mts`
import { config } from "dotenv"; config({ path: ".env.local", quiet: true });
const { loadScheduleItems } = await import("./src/lib/scheduleItems");
console.log(await loadScheduleItems("2026-10-26"));
process.exit(0);
```

Prefer the app's functions for writes that have side effects (for example,
logging an inbound reply also marks the send as replied and bumps the agent's
status). A raw `insert` skips those rules.

## Talking to the app's API

`/api/app/v1/*` is the JSON API the iPhone app uses. Auth is a bearer token,
`MOBILE_API_SECRET` from `.env.local`:

```bash
TOKEN=$(grep ^MOBILE_API_SECRET .env.local | cut -d= -f2- | tr -d '"')
curl -s -H "Authorization: Bearer $TOKEN" https://realestate.lukashahn.art/api/app/v1/schedule
```

Each route lives at `src/app/api/app/v1/<path>/route.ts`. Read the route
before calling it. The main ones:

| Area | Routes |
|---|---|
| Leads & listings | `GET leads`, `GET listings/[id]`, `listings/status`, `listings/[id]/texts`, `listings/[id]/message-options`, `listings/[id]/ai-draft` |
| Agents | `GET agents`, `GET agents/[id]`, `agents/[id]/interactions`, `agents/[id]/texts`, `agents/[id]/snooze`, `agents/by-phone?phone=` (the agent and market for a number, `lib/agentMarket.ts`; unknown number → market by area code, else null), `POST agents/instagram-dm` (find-or-create the agent from the Instagram follow scrape + idempotently log `instagram_dm` messages; see **Instagram DM outreach**), `caller-id`; PATCH `agents/[id]` also takes `avgListingsPerYear`/`avgListingPrice`/`avgDaysBetweenListings` (non-negative ints, null clears; zod) |
| Messages | `GET messages`, `messages/search?q=` (history by name or phone digits, all time), `messages/[id]`, `messages/[id]/reply`, `messages/[id]/samples`, `messages/[id]/quick-actions/[presetId]`, `presets`, `presets/[id]/variants` |
| Bookings | `GET bookings` (buckets), `bookings/[id]`, `bookings/[id]/shot`, `bookings/[id]/complete`, `bookings/[id]/reopen`, `bookings/[id]/invoice`, `bookings/[id]/invoice-sent`, `bookings/[id]/airspace`, `bookings/gallery-visits`; PATCH `bookings/[id]` takes `dateTentative`, `dropboxFolderLink`, and the booleans `showcase`/`stagingRequestsEnabled`/`hidePayOnline` (a body of only those booleans skips the full rewrite) |
| Schedule | `GET schedule`, `reminders`, `reminders/[id]`, `reminders/[id]/done`, `schedule/follow-ups/[listingId]/dismiss` and `/restore` |
| Activity | `GET activity` (read-only; `?days=` default 14, `?agent=` name filter): one timeline across interactions, message sends/responds, gallery views, portfolio sessions/events and booking milestones, plus attention items — invoices waiting for payment with each job's last gallery view, jobs shot but not invoiced, and open reminders, and YouTube uploads that failed or came back locked private (`youtubeFailed`). Paid milestones carry `paidVia`; `attention.titus` lists unpaid bookings whose Titus pay-at-close application is in review or declined. No pipeline, follow-up feeds or reply triage. For the assistant's periodic check-ins. |
| Follow Up | `GET follow-up` (feeds, stats, day/week counter) |
| Finances | `GET finances`, `finances/trips`, `finances/expenses`, `finances/jobs`, `finances/taxes`, `finances/settings`, `finances/profit-first` (GET report, PATCH `{ profit, ownerPay, tax, opex }`), `finances/receipts/read` |
| Portfolio pages | `portfolio-links`, `portfolio-links/[id]`, `/prefill`, `/catalog`, `/images`, `/overview` |

Anything that sends a message (`messages/[id]/reply`, `samples`,
`quick-actions`) falls under hard rule 1.

## Data model by area

### Leads (listings)

`listings` holds every property found by the daily sync (Zillapi, email
alerts, Compass, imports). Key columns: `address`, `city`, `price`, `photos`
(URL array), `agent_id` / `agent_name` / `agent_phone`, `status`,
`lead_section`, `score` + `score_reasoning` (Gemini photo-quality score, 1–10;
low is a better lead), `photos_vacant`, `photos_have_drone`, `is_coming_soon`,
`price_cut_*`, `back_on_market_at`, `market_status` (active / pending / sold,
checked nightly), `follow_up_at` / `follow_up_note`.

`status` is one of `new, saved, contacted, replied, quoted, booked, passed,
declined, outreach`. The Leads page shows only `new` listings that **don't
already have a booking** (`src/app/leads-data.ts`). Sending takes a listing
off it — to `contacted`, or `outreach` when the preset is about the agent
rather than the property. The Pipeline page (deleted 2026-12-08) used to list
the rest; a sent listing is now seen through its agent.

Priorities: weak photos first, no video second. Don't chase luxury with price
floors.

Unlikely (`isLeadUnlikely` in `src/lib/leadSections.ts`): every lot/land
listing (`home_type` `LOT`, for now, Lukas 2026-11-13), under the price
floor, no agent, a builder or corporate brokerage (next paragraph), a
declined or ignored agent, and Berkshire Hathaway HomeServices NW Real Estate
listings in the Portland market (`hasAssignedMediaInMarket`: that office
assigns its agents a photographer, learned from Tim Sellers 2026-11-12; its
Eugene/Florence listings and the Netarts office are unaffected). That rule
lives on the market
row now (`markets.outreach.assignedMediaBrokers`, backfilled for Portland); the
code regex is the fallback while the list is empty. Also: a cold agent whose
number isn't a cell (`isNotCellLine`: `phone_line_type` landline, fixedVoip,
nonFixedVoip, tollFree, invalid…; not `mobile` or `unknown`, since 2026-11-30).

Builders & corporate (2026-12-17): hard excludes are a `/community/` listing
URL, the word "Plan" in the address, a builder brokerage, or a corporate
brokerage (Opendoor/Redfin — no agent to win; Redfin also books its own media
and isn't synced). The name lists live in the `builder_brokers` table
(Settings → "Builder & corporate brokers"; `src/lib/builderBrokers.ts`),
matched normalized (case/punctuation stripped, so the Sekisui spellings are
one entry), with a generic fingerprint in code ("… Homes, Inc.",
"… Construction") on top. Softer builder fingerprints — no house number,
"rendering" in `score_reasoning`, $…990/999 pricing, an agent with 15+
listings in 60 days under a builder-ish broker, Lot/Phase/Residence/
Collection in the address, ≤3 photos while coming soon — exclude only in
combination (2+, at least one strong; two weaks like pricing + the stale
photo snapshot never do). Which rule fired is stored in
`listings.unlikely_reason`; `scripts/builder-filter-audit.mts` replays the
rules over the last 60 days with samples both ways (`--write` stores them).

Map positions: `listings` and `bookings` both have `lat`, `lng`,
`geocoded_at`, `geocode_source` (`census`, `osm`, or `osm_street` = matched
only the street, not the house, so not used for distance; `geocoded_at` set
with `lat` null = looked up, no match). Filled by `src/lib/geocode.ts` when a
listing syncs in (`insertAndEnrichListings`) and when a booking is created or
edited; a booking linked to a listing gets the listing's address.
`scripts/geocode-backfill.mts` fills anything missing (dry run by default,
`--write` to save). `src/lib/nearShoots.ts` matches listings to his shoots
from the last 30 days: within 1 mile in town, 3 miles where the shoot has
fewer than 5 listings within a mile (`scripts/analyze-shoot-proximity.mts`
is the analysis behind those numbers). The Leads page's **Near your shoots**
section (right below Agents you know) holds never-texted cold leads near a
recent shoot, never Texted before, Unlikely or declined agents (hard rule 5); the iPhone API sends it as its
own `near` section. A template can target it: `lead_section` may include
`near` ("Near your shoots" in the template form), and for a stranger's lead
near a recent shoot that template is recommended over any other
(`pickRecommendedPreset`). The "Near your shoots" template started as a copy
of Backup Option without its score/price limits, for Lukas to rewrite.

**Farther than 2 hours** (since 2026-11-14): cold Photo / Video / Backup cards
whose nearest listing is more than `FAR_DRIVE_MINUTES` (120) from Winston
(`estimateDriveMinutes`) get pulled into their own section, just above Texted
before, nearest first (`LeadsBoard.far` in `src/app/leads-data.ts`; the
iPhone API sends it as section `far`). It's a display grouping only: the
stored `lead_section` and template targeting are unchanged. Shooter markets
(any shooter market), cities missing from the drive table, Agents you know and Near your shoots never
move there, and Texted before / Unlikely stay put (hard rule 5). Eugene and
Medford are 90 min, Ashland and Corvallis 120, so those stay in place.
Texted before is sorted nearest first (the group's closest listing: drive
minutes from Winston, minutes from its nearest main shooter on a
shooter-market tab), then by
who has waited longest since the last text (Lukas, 2026-11-14).

**Markets** (the `markets` table since 2026-11-25; hardcoded in
`src/lib/markets.ts` from 2026-11-12). One row per area Lukas works, edited
on the **Markets** page (`/markets`): `key`, `label`, `kind` (`local` |
`regional` | `shooter`), `status` (`testing` | `active` | `paused` |
`killed`), `sort_order`, `state` plus other `states` its towns may be in,
`time_zone`, `base` town {name, lat, lng}, `cities` (lowercase town → [lat,
lng]), `point_area` (radius miles around the base, optional lat/lng
bounds), `area_codes`, `drive` {startMinutes, minutesPerMile},
`area_phrase` ({{area}}), `town_phrases` (lowercase town → its own {{area}},
beating `area_phrase` there — Portland: vancouver → "in the Vancouver area";
edited in the market dialog), `portfolio_area`, `page_location`, `vcard_city` /
`vcard_note`, `jobs_per_week`, `prices` (overrides only),
`pricing_template` (a `pricing_templates` key, default `standard`),
`phone` / `website_phone` (E.164: the number agents in this market see, and
the one the public site shows; null = the code rule: a California market
916, else 541). Every Oregon market has 541 in both except Portland, which
has the new (971) 871-2900 since 2026-12-16 (541 Dec 15–16 while the old 971
was blocked)), `area_slug` /
`area_page` (the public `/area/<slug>` page: title, description, intro,
region, towns), `portfolio` (`streetOnly`, `testimonialNameOnly`,
`showTourOfHomes`, `showOffer`, `leadPhoto`, `video`: the starting defaults for
agent pages in the market), `outreach` (`coldTextsPerWeek`, `priceFloor`,
`assignedMediaBrokers`), `sub_regions` ([{name, towns, areaPhrase}]: named town
groups with their own {{area}}, e.g. Roseburg inside local),
`listings_street_only`, `testimonial_name_only` (dead since 2026-11-29; see
below), `launched_at`, `killed_at`, `notes`. `scripts/backfill-markets.mts`
fills the new columns from the old constants (dry run; `--write` applies);
readers fall back to those constants only while a column is null/empty.

**Street-only listings and the name-only testimonial are per-link settings,
with the market's `portfolio` as the starting default** (the market settings
read since 2026-12-08; the old `listings_street_only` /
`testimonial_name_only` columns are backfilled into `portfolio` and no longer
read). `content.testimonialNameOnly` drops the reviewer's
brokerage line and is set exactly like `streetOnly` below. `content.streetOnly` titles
the listing cards "Recent work" and shows only each card's street ("McMillan
St": no house number, unit, town or state; stripped server-side so the full
address never reaches the HTML). The builder sets it from the area
template's `streetOnly` (only the **Sacramento** template has it on) with a
checkbox to override; a link made or edited without the field (iPhone
builds) gets its area template's value on create and keeps its saved value
on edit; a template saved without them keeps its values (`templateForLinkArea` /
`templatePageFlags` in
`src/app/portfolio-links/actions.ts`). Area pages take it from their template.
`src/lib/markets.ts` is the pure logic: `MarketIndex`, built once
per request by `getMarkets()` (`src/lib/marketsData.ts`; scripts use
`loadMarketDefs()` + `new MarketIndex(defs)`), answers every question:
`marketFor(place)`, `order` (tabs), `keys` (every key for tallies), `labels`,
`shooterMarket`, `liveShooterMarkets`, `shooterDrives`, `listingDriveTime`,
`ownerMinutes`, `balanceByShooter`, `shooterMarketForArea`,
`areaPhraseForCity` / `subRegionTowns` (the market row's wording groups),
`prices(key)` (defaults ← its `pricing_template` ← `markets.prices`).
Client components never build one: the server sends them computed strings
(lead cards get `driveTime` / `shooterDrives`, pickers get `{key, label}`
lists).

**Wording, phones and area pages.** `areaPhrase()` / `citiesNear()`
(`src/lib/areaPhrase.ts`) read the market's `town_phrases` and `sub_regions`
through the index; the `HAND_WRITTEN_PHRASES` list is only the no-index
fallback (client previews, scripts). `agentPageRegion()`'s Roseburg/Eugene
split reads `local.sub_regions`. `resolveLukasPhone()` (`src/lib/lukasPhones.ts`)
reads `markets.phone` / `website_phone`: an agent's area code → a market whose
`area_codes` contains it → that market's number; else the page's market; else
the old code constants. Public area pages read `markets.area_slug` /
`area_page` (`src/lib/areaPages.ts`) when a market has one (Portland,
Sacramento, Coast, Roseburg for local, and the Inland Empire — labelled
Southern California, its slug still `inland-empire`); `AREA_PAGES` fills the
rest, including Eugene / Salem / Medford, which regional covers without a
single slug, and the six Inland Empire city pages (Riverside, San Bernardino,
Ontario, Temecula, Palm Springs, Victorville — 2026-12-14; each one's
template town is in the Inland Empire template, and its towns are that
town's `town_phrases` group in the market).

Every listing is in one market, computed (never stored) in this order: a
shooter market whose `cities` has its town (and whose states include the
listing's state); else `local` if the Winston drive table has the town
within 45 min; else, for a town **not** in the drive table, a shooter
market whose point area holds its geocode; else `regional` for Oregon (or
no state); else **`unassigned`** (label "Other": out of state and in no
market, so it never counts toward the home funnel; its Leads tab only shows
when it has listings). Today: `local`, `regional`, `portland` (Multnomah,
Washington, Clackamas, Yamhill, Columbia counties plus Clark County WA's
towns; WA listings outside those towns and the 30-mile radius are no longer
Portland) and `central_coast`, labelled **Coast** (Tillamook and Lincoln
counties; Clatsop County and Florence stay regional), and `sacramento`
(Testing since 2026-11-26: the first out-of-state test, 30 miles around
Sacramento CA, $299 photos / $399 video, shooters Kali and Rob (contracts signed
2026-11-29), outreach from 2026-11-30, goal ~50 cold
texts a week at a 10% reply rate; its Zillow alerts started as "upper end"
(Sacramento County $700k+, Placer County $550k+, because Compass misses
about half of California listings and each miss costs a Zillapi credit) and
were widened to **$400k+ in both counties** on 2026-12-01, when the upper end
alone ran the tab dry in a day: five more Sacramento County bands (400–475k,
475–550k, 550–600k, 600–650k, 650–700k) and Placer 400–550k. Its Zillapi
source's coming-soon-only pull finds **nothing** in California (0 coming-soon
listings in the first week), so after the start-up window it costs nothing
and adds nothing; a one-off backfill on 2026-12-01 (last 14 days, $400–700k,
four calls of 50, since `/v1/listings` returns at most 50 a call) added 128
listings for 238 credits. A cold agent there whose number isn't a cell can be
skip-traced: their DRE address of record (`CurrList.zip`, any licence type)
→ Tracerfy → Twilio, as for new licensees (6 of 11 got a verified cell)), and
`inland_empire`, labelled **Southern California** (the Inland Empire; Testing since 2026-12-10: Riverside
+ San Bernardino counties — the #1 pick in `exports/market-research/report.html`,
4,577 new listings/mo — base Riverside with 106 towns in `cities` plus a
corridor `pointArea` (box −117.70…−114.40 / 33.42…34.75, 70 mi) that keeps LA
and San Diego county towns out; $400k floor; pricing cloned from Sacramento's
2026-12-10 menu ($259 / $329 featured / $359, video/reel/3D off). No shooters
yet (recruit north Ontario/Rancho/Riverside + south Temecula/Murrieta before any
outreach). Its **951** (+19519059425; the 909 until it was carrier-blocked 2026-12-16) sits in `phone`/`websitePhone`
(the pricing sheet's footer still shows 916 until the sheet is re-run with
the 909 in `LUKAS_PHONES`). Its Zillow alerts
(created 2026-12-10 on the leadfinder-zillow account, Instant): 15 Riverside
County just-listed bands (400–450k in 50k steps to 600k with 25k steps
450–600k, then 600–650k … 900–1M, 1–1.5M, 1.5M+; sized from Dec doz=7 counts —
Riverside 402/wk ≥$400k vs Sacramento County 164/wk) and 8 San Bernardino bands
(400–450k … 800–1M, 1M+), plus a `- New` (no doz, $400k+) per county for price
cuts. Its Zillapi source (`Inland Empire metro`, bbox −117.98,33.42,−115.95,
34.95) was run once by hand on 2026-12-10 (the usual 2-day full window,
nightly sync caps at 50 returned, so ≤100 credits) and then **disabled** at
Lukas's ask — 50 fetched and inserted (38 in-market; the bbox's southwest
corner bleeds into Orange County, so tighten the west edge to −117.70 before
ever re-enabling it), 70 credits spent including agent enrichment. The email
alerts are its ongoing ingest. Salem and the rest of
Marion County are regional. Status: `testing` / `active` = a Leads tab, a
texting quota and a funnel row; `paused` / `killed` = listings still land
there (they don't fall into regional) but no tab or quota, and their
`search_sources` (each source has a `market`) stop syncing. The Leads page
has a tab per live market (`/?market=<key>`, Local by default);
`getLeadsBoard({ market })` filters the board and returns `marketCounts` for
every key.

**Shooters per market** (`shooters` table since 2026-11-25): `market_key`,
`label` (card name), `role` main | backup, home `lat` / `lng`,
`free_minutes` of drive with no charge, `drive_per_hour` (null = none),
`travel_fees` (lowercase town → flat dollars; a listed town's fee replaces the
drive-per-hour estimate), `max_minutes` (farthest one-way drive; past it the
shooter is off the card and never owns the listing; null = no limit),
`style` `hdr` | `flambient` (an HDR shoot also costs Lukas an editor,
`HDR_EDITOR_COST` $18 in `src/lib/markets.ts`, counted in the Markets page's
shooter cost and in a booking's real revenue; flambient he blends himself,
Lukas 2026-11-26),
`rates` (what Lukas pays per job: `photo`, `photoDrone`, `video`, `drone`),
`active`, `w9_on_file`, `portfolio_photos` ({src, alt, credit?}[]: the closing photo
row on that market's agent pages, first main shooter with photos; each
photo's corner name is its `credit` if set, none if `credit` is null, else
the shooter's name — Chris's row holds two of Lukas's Brentwood photos with
credit null, so they carry no name).
Portland = Chris (main, SE Woodstock, free to 60 min, $175 / $225 with
drone) and Elijah (main, Oregon City, free within 20 min, then $50/h); Coast
= Jenny Bocko (main, Netarts, HDR, $175 / $225, flat $30 travel fee in every
Lincoln County town), Christian Flores (main, Newport, flambient, $200, drone
$150, within 30 min of Newport) and Emily Castleberry (backup, Newport; too
pricey to centre outreach on). Newport-area listings are Christian's, Jenny
is their backup at +$30 (Lukas, 2026-11-26). Backups show on cards but never
steer sorting. **Real revenue** (Lukas, 2026-11-26; `realRevenue` in
`src/app/booked/bookingMath.ts`): own shoots = the line-item total;
contracted = total − the shooter's pay − the photo editor (e.g. $400 Chris job
→ 400 − 225 − 18). The editor cost is per booking, `bookings.editor_cost`
(whole dollars, usually $15-18, recorded once Lukas sends the shooter's photos
off; null = the default: `HDR_EDITOR_COST` for an HDR shooter, $0 flambient).
The editor works like the shooter (Lukas, 2026-11-26): `bookings.editor_name`
(free text, e.g. "Pixlmob"; picker = past names, `listEditors`) and
`editor_expense_id` (paid = a "Subcontractors" expense on the job, vendor =
the editor name, kept in step when the name/cost changes; `setEditorPaid`).
Set it in the booking's Editor block under the shooter, the phone API's PATCH
`editorName` / `editorCost` (null resets) and POST `bookings/{id}/editor-paid`
(GET `editors` for the picker), or MCP `update_booking` `editorName` /
`editorCost` and `mark_editor_paid`. **Pixlmob balance** (Lukas, 2026-11-28):
Pixlmob is paid from a prepaid balance whose top-ups are logged as the
expenses, so an editor paid from it must never log another one. POST
`bookings/{id}/editor-paid` `{paid: true, via: "balance", amountCents: 402,
editorName?: "Pixlmob", reference?: "<pixlmob order id>"}` (MCP
`mark_editor_paid` `via`/`amountCents`/`editorName`/`reference`; Flambient
sends it after ordering) sets `bookings.editor_cost_cents` (the exact cost;
wins over `editor_cost`, which keeps the rounded dollars),
`editor_paid_via` = `balance`, `editor_paid_at`, `editor_paid_reference`
(order id) and no expense; repeating it is safe. That cost comes off real
revenue and profit exactly like an unpaid editor. The expense Paid button sets
`editor_paid_via` = `expense` + `editor_paid_at` too; `{paid: false}` undoes
either. The booking's Editor block shows "Paid from Pixlmob balance · $4.02 ·
Nov 28" with Undo; the API's `shooter` adds `editorPaidVia`,
`editorPaidReference`, `editorCostCents` (`editorPaid` is true for both).
`setBookingEditor` also takes cents ($4.02 → `editor_cost_cents` 402).
Removing the editor saves $0 with no name (null would bring back the HDR default), which also deletes a paid editor's expense; a $0 unnamed editor shows as "Add editor". Clearing the shooter clears the editor
and deletes its expense. A paid editor's expense, like a paid shooter's, is
skipped as a cost wherever real revenue already took it off. The Booked page's cards, rows and stats show it (the card
adds "of $N billed"; Outstanding stays the billed total), the booking's Time &
money lists the unpaid shooter pay and editor, and its profit subtracts them
(a paid shooter's pay is already a linked expense, never counted twice). The
phone API's booking has `realRevenue`, `additionalCosts` includes those
costs, and `shooter` carries `style`, `editorCost`, `editorCostIsDefault`.
Finances (web and app, `src/lib/finance`) use it too: monthly and per-job
revenue are real revenue (`realRevenue` in `math.ts`, by the job's earned
date), the paid shooter's Subcontractors expense is then skipped as a cost so
it never counts twice, and Profit First (cash basis) counts paid shooters and editors as
Subcontractors expenses. The tax view keeps billed revenue and actual deductible
expenses. Putting a shooter on a booking with no pay given defaults the
pay from their rates and the job's line items (`defaultShooterPay` in
`src/lib/shooterPay.ts`); an explicit pay wins. The booking dialog's
shooter form prefills the same way: picking a known shooter fills in
their phone and that rate-card pay before saving. Drive minutes = `startMinutes
+ straight-line miles × minutesPerMile` from the listing's geocode, else its
town's coordinates. A listing's **owner** is its nearest main shooter within their
`max_minutes` (`ownerMinutes`). The Photo / Video / Backup sections of a shooter-market
tab are ordered by `balanceByShooter`: each owner's queue sorted by owner
minutes + 0.5 × the other mains' average minutes, then interleaved
round-robin so every main shooter gets an even share of outreach — tier by
tier: `shooters.outreach_tier` (default 1, set in the shooter dialog) puts
every tier-1 main's queue before any tier-2 one's (coast since 2026-12-07:
Christian 1, Jenny 2, so Newport-area listings go first); unknown
location last; Video still puts never-texted first. Texted before goes by
owner minutes, and so does Agents you know within each of its groups.
Cards' drive time: from Winston for local/regional; for shooter markets
every shooter, owner first, backups marked, drive charge as "+$N" (web
`ShooterDrives`; the iPhone gets the joined string, e.g. "~20 min Chris ·
~30 min Elijah"). Coast wording: `{{area}}` is "here on the coast" for
Coast-market towns (the market's `area_phrase`; the backfill pins this, it does
not replace it with the code list's "here around the coast" — that wording
applies only to the coast towns that fall in regional), portfolio area "the
coast" (`inArea()` → "on the coast").

Pushes that still reach the phone (`lib/push.ts` LIVE_PUSH_KINDS):
auto-reply scheduled/sending, needs-attention, contact-saved, book-shoot and
line-offline (Mac offline).

**Packages and add-ons (the package system, approved by Lukas 2026-12-29).**
One definition per market, in the database, and every surface reads it: the
booking flow (`/a/book`, its upsell and price bar), a booking's page after
booking (its Add-ons), agent pages' price cards (`view.tsx`, `launch-kit.tsx`),
the pricing sheet PDF, and texts/emails (`{{priceMenu}}`, `{{packagePrice}}`,
`{{photoPrice}}`…). The definition is two columns on the market row plus the
standard template:
- `markets.prices` (overrides) on top of `pricing_templates` `standard`
  (= `DEFAULT_PORTFOLIO_PRICES` in `src/lib/portfolioPrices.ts` = Local's
  prices) → `MarketIndex.prices(key)`. Keys: `photo`, `drone`, `floorPlans`,
  `zillow3d` (the tour only; the floor plan is its own add-on now), `reel`
  (**Listing reel**: a vertical social video made from the listing photos,
  +$99 everywhere), `socialWalkthrough` (**Social walkthrough**: a short
  vertical video shot on site, $249, Portland only; a different product from
  the listing reel), `video` (**Cinematic walkthrough film**), `staging`,
  `twilight` (per image), `flyers` (the first 100), `flyersPer50` (each further
  50). **0 = the market doesn't offer it** and it hides everywhere (no row, no
  add-on, no package that needs it); nothing is ever shown at $0. Retired keys
  (`listingPackage`, `bundle`, `socialEdit`, `fullPackage`, `flyers250`,
  `flyers500`, `socialVideo`) are ignored if still in a row.
- `markets.pricing_menu` (`src/lib/pricingMenu.ts`): the packages (name,
  price, `includes` from photos / drone / floorPlan / zillow3d / reel /
  socialWalkthrough / video, optional tagline, at most one `featured` (the "Most booked" highlight on
  menus, cards, the sheet and the booking flow's first pick), at most one
  `quoted` (the package outreach quotes, see `{{packagePrice}}`), and
  `addOnPrices` for an add-on priced differently on that package — the Social
  Package's drone +$99) and small-print `notes`. Edited in the Packages
  section of `/markets/<key>`. Every market has one since 2026-12-29.
- Names and one-line descriptions live once in `pricingMenu.ts`
  (`SERVICE_LABELS`, `SERVICE_SHORT_LABELS`, `SERVICE_NOTES`, `SOCIAL_KIT`).
  Don't write product wording anywhere else.

The ladder, same shape everywhere (written by
`scripts/package-system-2026-12-29.mts` from `scripts/lib/packageSystem.ts`,
checked by `npx tsx scripts/pricing-menu.test.mts`):

| | Local / Regional |
|---|---|
| Photos | $300 |
| Launch Package (photos, drone, floor plan) | $399 (featured, quoted) |
| Social Package (photos, floor plan, listing reel; no drone) | $379 |
| Signature (photos, drone, floor plan, walkthrough film) | $650 |
| Drone add-on | +$100 |
| Floor plan | +$50 |
| Walkthrough film | +$400 |

**Portland and Coast since 2026-12-30 (Lukas): the California system with
Oregon contents, both markets identical.** Drone sells on Oregon listings
(landscape), so it's in the Listing Kit and the floor plan moves to the
Complete Kit (the opposite of California). Photos $299, **Listing Kit** $399
(`listing-kit`: photos, drone, listing reel; featured "Best value" and quoted,
so `{{packagePrice}}` = $399 in both), **Complete Kit** $424 (`complete-kit`:
photos, drone, floor plan, listing reel). Lukas asked for $449, but with the
floor plan add-on at $25 Listing Kit + floor plan ($424) would always undercut
it and the Complete Kit could never be billed; $424 ties (a tie bills the
bigger package), per his "no package costs more than its parts" rule. Add-ons
in this order: printed flyers $99 for 100 (+$25 per 50, Popular), floor plan
$25, virtual twilight $25 / image, virtual staging $25 / image, listing reel
$95, drone $95, then quiet: Zillow 3D tour $49 (and in Portland the social
walkthrough $249 and walkthrough film $495). `markets.prices.showcase` = $149
stored only, as in California. Portland keeps **Signature** $849 (photos,
drone, floor plan, walkthrough film; billed for drone + film with or without
the floor plan); the Coast has no Signature (`video` 0, no video shooter).
Old keys on saved requests (`listing`, `social`, `showcase`, `photos-drone`)
map by contents (`LEGACY_PACKAGE_INCLUDES`); none existed at the switch.
Combinations (both markets): Photos $299; + floor plan $324; + reel or + drone
$394; floor plan + reel or floor plan + drone $419; reel + drone → Listing Kit
$399; all three → Complete Kit $424. Before 2026-12-30: Portland Photos $299 /
Social $379 (featured) / Launch $399 (quoted) / Showcase $499 / Signature $849,
drone +$125, floor plan +$75; Coast Photos $279 / Photos + Drone $349 (quoted)
/ Launch $399 / Social $379 (featured), drone +$70.

**Sacramento and Southern California (`inland_empire`) since 2026-12-29: three
packages, priced by auto-switch.** Photos $249 (`photos`), **Listing Kit** $299
(`listing-kit`: photos, floor plan, listing reel; featured "Best value" and
quoted, so `{{packagePrice}}` = $299 there) and **Complete Kit** $379
(`complete-kit`: photos, drone, floor plan, listing reel). Add-ons in this
order (`pricing_menu.addOnOrder`): printed flyers $99 for 100 (+$25 per 50,
the Popular one: `emphasis.flyers = "push"`), floor plan $25, virtual twilight
$25 per image, virtual staging $25 per image (both with a 1–5 count, billed
per image: "Virtual twilight (3 images)" $75), listing reel $95, then "Also
available" (`emphasis: "quiet"`, no badge): drone $95, Zillow 3D tour $49.
`markets.prices.showcase` = $149 (Zillow Showcase) is stored only: nothing
renders or sells it until the 360 workflow exists, and the booking menu sent
to the page drops it. Photos + Drone, Launch and Social are gone there; the
old keys (`photos-drone`, `listing`, `social`) on saved booking requests map
to what they contained (`LEGACY_PACKAGE_INCLUDES`), never to photos only, and
their line items keep the price they were booked at.

**Auto-switch (`pricing_menu.autoSwitch: true`: Sacramento, Southern
California, and Portland and Coast since 2026-12-30).** The package is calculated, not picked: the booking flow keeps a
`BookingPick` (services + twilight/staging counts + flyer run + social kit)
and `bestQuote` (`src/lib/bookingMenu.ts`, built on `quoteServices`) bills the
cheapest way to get it; the server re-derives the same from the submitted
package key + add-ons, so the client's numbers are only a preview. Every
combination: Photos $249; + floor plan $274; + reel → Listing Kit $299 (floor
plan included); + drone $344; + floor plan + reel → Listing Kit $299; + floor
plan + drone $369; + reel + drone → Complete Kit $379; all three → Complete Kit
$379 (save $85). Removing: Listing Kit − reel → $274; Complete Kit − drone →
Listing Kit $299; Complete Kit − reel → $369; removing the floor plan from
either kit doesn't lower the price, so that switch is locked ("Included.
Removing it wouldn't lower your price"). Add-on rows never move or vanish;
each shows the real change to the total (`addOnRows`: "+$25 · completes
Listing Kit", "+$50 · Listing Kit, floor plan included", "Included"); quiet
rows show only the number (drone on the Listing Kit reads +$80). A switch
puts a note under the tapped row (`switchNote`: "Switched to Listing Kit:
floor plan included, $45 less."), the add-ons step has a Photos | Listing Kit
| Complete Kit strip (`packageStrip`), the price bar shows "You save $X"
(à la carte minus billed), and the old upsell banner is a flyers nudge there.
Package cards (booking and agent pages) list the same rows in the same order
(`packageChecklist` / `checklistServices`, `CHECKLIST_ORDER`), missing ones
greyed, with the social kit as the second row (right after Photos) in the
same green-check style as the other included items plus a "Free" label (2026-12-30;
never a grey gift icon pinned to the bottom). The booking flow's add-on step
puts the kit row first, price bars list it right after the package line.

**Agent-page pricing (simplified 2026-12-30, both designs, all markets with
a menu).** Lukas: agents give the pricing section about 18 seconds on a phone,
so it must read in a second; don't add blurbs, checklists or boxes back.
`src/lib/pricingOverview.ts` (`pricingOverview(buildBookingMenu(...))`, so the
page shows exactly the booking flow's packages, prices and add-ons, Zillow
Showcase price hidden) feeds `src/app/portfolio/[slug]/pricing-overview.tsx`
(`variant` "kit" for launch-kit pages, "classic" for `view.tsx` and area
pages). Visible: at most three package rows, cheapest first (the featured one
always among them, "Best value"), each a name, one short "Photos · Listing
reel · Drone" line (Photos alone: "Interior and exterior") and the price;
one "Free social kit with every package" line; the Titus prompt. Everything
else (extra packages such as Signature, every add-on with "Also available"
ones muted at the end, the social kit's note, small print) sits behind a
quiet **All prices & add-ons** toggle (`pricing-more.tsx`), tracked as
`pricing_more`. Measured at 390px: the visible block (rows to toggle) is
about 285–325px; the whole section 404–436px classic (with heading),
476–508px kit (with its two buttons). Markets without a menu keep the old
photos card and price rows on classic pages. `pricing_menu` config per market
(edited in `/markets/<key>` Packages): `autoSwitch`, `addOnOrder`, `emphasis`
(push / normal / quiet). Markets without `autoSwitch` keep the as-picked flow
below unchanged (drone stays "Popular" there, twilight is still "Twilight"
billed once).

Validator: `validateMarket` in `scripts/pricing-menu.test.mts` runs on every
market (package cheaper than its parts, reachable from its own contents, no
removal that raises the price, Showcase above 3D + floor plan). California is
clean, and so are Portland and Coast since 2026-12-30 (Portland's old
Showcase $499 cost more than its parts; Coast's Photos + Drone and Launch
equalled theirs) and Local / Regional.

Local and Regional (not the auto-switch markets): drone on the Social
Package +$99, Zillow 3D tour +$50, listing reel +$99, twilight and virtual
staging $25 per image, printed flyers $99 for 100
then +$25 per 50 (100/150/200/250/300 = $99/$124/$149/$174/$199;
`flyersPrice`), "Homes over 3,000 sq ft: +$50 per additional 1,000 sq ft." in
Portland, Sacramento, Southern California and Coast. An add-on a package
already includes is never offered on it. The **social kit** (7 posts, 3
stories, captions written) is free with every package in every market and is
the only free thing: a line on the price cards and sheet, and in the booking
flow a pre-checked $0 add-on (`socialKit`) the agent can uncheck (unchecked =
offered again as a free add-on on the booking's page). Regional isn't in the
spec; it has always priced like Local and got Local's ladder.

Featured vs quoted (Lukas, 2026-12-29): `featured` never sets a texted
price. In Local / Regional both flags point at the Launch Package; in
Sacramento / Southern California, Portland and Coast at the Listing Kit
(Portland and Coast until 2026-12-30: Social featured, Launch / Photos + Drone
quoted). (Before the three-package switch the same day,
Sacramento / Southern California had Photos + Drone $329 quoted, Launch $379
and Social $379 featured, drone +$70, photos $259.) Live texts were audited
before the switch: no enabled template, variant or part uses
`{{packagePrice}}`, `{{dronePrice}}` or `{{photoPrice}}`; the Samples email's
`{{priceMenu}}` renders the new ladder.

Outside the auto-switch markets, booking pricing is **as picked** (`quoteBooking`): the chosen package plus
each checked add-on at its price on that package, so the tiles, the price bar
and the line items agree. `upsellFor` suggests one package only when it covers
everything picked: adding something for at most +$150, or the same and more
for less ("Switch to Launch Package and save $100" for photos + drone + floor
plan à la carte in Portland). Never +$0 and never a downgrade, so the Social
and Launch packages (reel vs drone) never upsell into each other. Lukas's own
booking form (services, no package) still uses `quoteServices`, the cheapest
package mix.

Template placeholders from the send's market (`marketMessageContext` in
`src/lib/areaPhrase.ts`, the 6th argument of `renderMessageBody`):
`{{photoPrice}}`, `{{dronePrice}}`, `{{videoPrice}}`, `{{zillow3dPrice}}`,
`{{packagePrice}}` (the `quoted` package, else the featured, else the
cheapest: Local/Regional $399, Portland/Coast $399 (Listing Kit since
2026-12-30; Coast was $349 Photos + Drone), Sacramento/SoCal $299 (Listing Kit,
no drone; was $329 Photos + Drone until 2026-12-29)),
`{{bundlePrice}}` (the Signature
package; $0 where there's none, so don't use it outside Local/Portland) and
`{{priceMenu}}` (`priceMenuText`: the whole ladder, the free social kit and
the add-ons as plain-text lines). The **Samples + portfolio link** email uses
`{{priceMenu}}` since 2026-12-29 instead of hard-coded per-market prices
(Sacramento's still said $299/$399/$650). Out of state, "{{area}} as well as
most of the state" drops the "most of the state" claim and the no-city
fallback names the market's state.

Agent pages: a link's locked `content.prices` (none today) sits on top, then
the market's overrides, then its pricing template, then the area template's
`content.prices` (legacy), then defaults (the market of the page's area:
`shooterMarketForArea`, else the area's town).

The pricing sheet PDF: `npx tsx scripts/market-pricing-sheets.mts --write`
renders each shooter market's sheet from its prices and packages
(`src/lib/pricingSheet.ts`, puppeteer, run locally) and puts it on every
template carrying the regular "Hahn Media Pricing Sheet.pdf", tagged with the
market (`attachmentsForMarket` swaps it in for that market's agents); with
`--regular` it also re-renders the regular (Local) sheet. "Featured in the
Eugene Tour of Homes" is Oregon-only (`markets.state`); the footer is 541 in
Oregon, the market's phone out of state. Re-run it after changing prices.
History: per-market packages since 2026-12-10, Portland's featured package
renamed Launch Package 2026-12-28; before 2026-12-29 Portland had Social $599
(with drone), Zillow 3D $150 and a $249 "reel", Sacramento / Southern
California / Coast had no social or video at all ($0 overrides), and Local had
no packages (Photos $300 / bundle $650).

**Markets page** (`/markets`, `src/app/markets/`): a performance table per
market (listings found and open, cold texts sent → replied → interested
with reply rate from `computeFunnelSplit` over 30 days, bookings, revenue,
shooter cost and margin over 28 days; `killFlag` at `KILL_MIN_SENDS` 50+
sends under `KILL_REPLY_RATE` 5%, a placeholder for Lukas to tune), a card
per market (status, prices, placed shooters) that opens `/markets/<key>`
(header, area, pricing, shooters, phones, outreach, leads and ingest, each
with its own Edit dialog), New market, and the unplaced shooters list with
rate cards. Actions in `src/app/markets/actions.ts` (`createMarket`,
`updateMarketDetail`, `resetMarketPrice`, `updateLine`, `saveShooter`);
nothing deletes a market or a shooter.

**Adding a market** (no code change, no app update): follow the `new-market`
skill (`.claude/skills/new-market/SKILL.md`). In short: New market on
`/markets` (label, key, state, base town, radius; the base is geocoded and
wording defaults to "in the <base> area"), its shooter(s) with home and
rates, prices (its `pricing_template` and any overrides, then the
pricing-sheet script), its `phone` / `website_phone` and `portfolio` defaults,
an optional `area_slug` / `area_page` and `outreach` rules, a Zillapi start-up
source (`search_sources` with `market`, `coming_soon_only` true and
`full_until` = now + 2 days: until then the sync pulls every listing, after it
only coming-soon ones), and Zillow saved-search email alerts set up in the
Paseo browser on Lukas's Zillow account.

**Zillow email alerts** (the long-term ingest; leadfinder-zillow AgentMail
inbox → `src/app/api/webhooks/agentmail/route.ts`). Each saved search sends
one daily digest showing at most **10 items**, and price cuts and open
houses on old listings count against them: until 2026-11-25 the big
counties (Lane, Multnomah, Marion, Clackamas, Washington, Clark) lost
70–80% of their new listings that way. Since then each county has
**"<County> - Just listed [price band]"** searches with Zillow's Days on
Zillow = 1 day filter (`filterState.doz`), split by price so each sees ≤ ~5
new listings a day, plus the older "<County> - New" (price cuts, for the
price-cut feed) and "- Land" searches. Every alert email is logged in
`alert_emails` (search name, new listings, items, cards shown,
`truncated`); `npx tsx scripts/zillow-alert-health.mts [--days N]` lists
which searches keep getting truncated and need splitting. Alert listings get
their details from Compass first (free) and Zillapi only as a fallback.
Compass broke on ~2026-11-03 (its autocomplete started requiring
`coordinatesForRanking`, and listing pages went behind AWS WAF, so the page
is read from the 301's own body) and was fixed 2026-11-25; lookups take the
state too. Compass covers Oregon and SW Washington (RMLS) well, Seattle and
Boise in tests; its "First Look" private listings are skipped.

Market variants of templates are
only needed for truly local wording: `{{area}}` and the price placeholders
already change per market. A portfolio template whose towns are the
market's cities helps the builder prefill. Killing a market: set its status
to Killed (its history stays). The iPhone app reads the tabs from the
leads API's `markets` (key, label, count, `newAgents`; per-market caches
are made on demand), so new markets show without an app update. Each tab
shows a small "+N" when brand-new agents came in today (`newAgentCounts`).
**Texting line (per iPhone, since 2026-12-01).** Lukas texts from two
phones: an iPhone 12 for Sacramento and an iPhone 16e (dual eSIM, 541 + 971)
for every other market (the 971 eSIM moved to an iPhone SE 2 on 2026-12-10). Each phone's Home → phone button sets its number(s)
and markets (`ios/LeadFinder/Store/TextingLine.swift`, UserDefaults on the
device, never synced). With markets picked, Leads only shows those tabs, and
every text (`MessageComposer.present`, which all sends go through) first
asks `agents/by-phone`; an agent in another market gets a "Not this phone's
market" alert with Cancel / Text anyway (asked once per number per launch;
a lookup that fails or takes over 3 s doesn't block the text).
Shooter-market jobs pay Lukas less, so their outreach is on top of the home
markets, never instead of them.

### Agents

`agents`: `name`, `phone`, `email`, `brokerage` (source of truth; when blank,
`lib/agentBrokerage.ts` — the only place allowed to — falls back to the
agent's latest listing `broker_name`; `scripts/backfill-agent-brokerage.mts`
fills blanks from listings, dry run unless `--write`), `instagram_handle`
(normalized lowercase handle without `@`, unique; used first for Instagram DM
dedupe), `home_city`, `relationship_status`, `notes`, `last_contacted_at`,
plus homes.com stats (`homes_listings_per_year`, `homes_avg_sale_price`).

**Instagram DM outreach (2026-12-27).** Pattern A follow-back DMs from
`@hahn__media` are synced through `POST /api/app/v1/agents/instagram-dm`
(MOBILE_API_SECRET bearer) or `scripts/log-instagram-dm.mjs`. The helper
(`src/lib/instagramDm.ts`) matches an existing agent by `instagram_handle`
(column or a handle already in `notes`), else by phone + name and
name + brokerage + phone from the bio; it never creates a duplicate over a
booked/worked client. Missing profiles are created cold (override with
optional `relationshipStatus` on create only) with the handle, brokerage,
market (`home_city`) and a notes line `From Instagram follow scrape (Pattern A
follow-back from @hahn__media).` Existing notes and statuses are never
overwritten; missing fields and the note are filled in. Messages are
`agent_interactions` rows with channel `instagram_dm`, direction
`outbound|inbound`, `occurred_at`, text as `note`, and a unique `source_key`
for idempotency (repeating a payload creates no duplicate profile or rows);
`source` is `instagram` for the job and `backfill` for backfilled history.
Outbound messages update `last_contacted_at` (greatest) and inbound ones mark
the latest prior send responded, the same contact rules as other logged
interactions — so Instagram DMs participate in follow-up timing. The timeline
renders them as "Sent them an Instagram DM" / "They sent an Instagram DM"
with date+time, in the web/iPhone agent detail and the activity feed.

Script usage (no dependencies; loads `.env.local` from the repo, cwd or
`~/workspace/LeadFinder`; `MOBILE_API_SECRET` required, `LEADFINDER_URL`
defaults to `https://realestate.lukashahn.art`):
```bash
# one send (or --file sends.json / stdin)
node scripts/log-instagram-dm.mjs \
  --handle allyssa.r_real.estate --name "Allyssa Ricardos" \
  --brokerage "Powerhouse eXp Realty" --phone "916-769-4025" \
  --market Sacramento \
  --messages '[{"direction":"outbound","text":"...","at":"2026-12-27T19:52:00Z"}]'

# backfill a JSON/JSONL list (sets source="backfill")
node scripts/log-instagram-dm.mjs --source backfill --file backfill.json
```
`messages` entries are `{ direction, text, at, id? }` (`at` ISO string or Unix
seconds/ms; `id` is an optional Instagram message id). Passing explicit `at`
(or `id`) makes retries idempotent; without either the dedupe key is the
agent+direction+text. The scheduled Muse 4 PM job calls this script per
DMed agent instead of writing the database directly.

**Sending reel DMs from the iPhone 11** (2026-12-27, `scripts/ig-reel-dm.mjs`).
The iPhone 11 bridge phone (hub id `iphone-11`, WDA via
`http://100.113.63.78:8790/p/iphone-11/wda`) has Instagram logged in as
`@hahn__media` with full Photos access. Its Photos library is kept at zero
videos between sends. The script reuses the hub's `WdaClient` and runs from any
LAN + tailnet machine (thinkcenter); one command imports, sends and cleans up
(~2.5 min for a 26 MB reel and two texts):
```bash
node scripts/ig-reel-dm.mjs send --to <username> \
  --import reel.mp4 --delete-after \
  --text "…" --video --text "…"          # steps in argv order; --dry-run sends nothing
node scripts/ig-reel-dm.mjs delete-video --label "Video, twenty-five seconds, …"
```
`--import` refuses to run unless Photos has no videos, serves the file on the
LAN, and saves it via Safari → Downloads → Quick Look → Save Video. Send checks
the account on the DM inbox and that the thread names `<username>`, types at
12 keys/s and reads the field back before each send, waits 5 s + jitter
between steps, and checks each step landed (`<account> <text>` / `<account> You
sent a video` labels). The video step saves `NN-video-selected.png` and only
sends if the picker shows exactly one selected video, then saves
`NN-video-sent.png` (screenshots in `/tmp/ig-reel-dm`). It stops before later
steps if one fails (exit 2 = nothing sent, 3 = partial; re-run only the
remaining steps). `--delete-after` deletes only the imported reel, by its
recorded Photos label (it sits in Recently Deleted for 30 days, which the
picker doesn't show). Never open `instagram://` URLs through WDA: iOS shows
"Open in Instagram?" and WDA wedges until `POST
/api/phones/iphone-11/restart-wda` on the hub. Only send to recipients Lukas
approved; log sends with `log-instagram-dm.mjs`.

**Phone line type** (since 2026-11-30, `src/lib/phoneLineType.ts`):
`phone_line_type` is Twilio Lookup's line type for `phone` (`mobile`,
`landline`, `fixedVoip`, `nonFixedVoip`, `tollFree`, …, or `invalid` /
`unknown`), with `phone_carrier`, `phone_line_checked_at` and
`phone_line_checked_number` (the number checked; a changed phone is checked
again). Anything but `mobile` or `unknown` (Twilio couldn't tell; several
took iMessage, so they're phones) is an office line, switchboard or business
texting line (Salesforce, RingCentral, Twilio…): in Sacramento every reply
came from a `mobile` number. Those cold agents' listings go to Unlikely
(`isNotCellLine`), and the agent needs a real cell number. Not shown in the
UI otherwise; query it:
`select name, phone, phone_line_type, phone_carrier from agents where phone_line_type not in ('mobile', 'unknown')`.
The `phone-lines` cron (every 15 min, 50 a run, $0.008 each) checks cold,
never-contacted agents with a listing found in the last 30 days, newest first;
`scripts/check-phone-lines.mts` backfills (dry run unless `--write`; `--any`
for every never-contacted cold agent). Needs `TWILIO_API_KEY_SID` and
`TWILIO_API_KEY_SECRET`; without them the cron skips.

**Newly licensed agents** (since 2026-11-30). A lead source with no listing:
brand-new licensees from the state rosters, skip-traced for a cell. An agent
told Lukas new agents are the best-value cold texts (roughly 2 in 10 book).
- **Import** (`src/lib/newLicensees/`, `importNewLicensees`): California DRE
  `CurrList.zip` (Salesperson, `original_date_of_license`) and the Oregon OREA
  "Recently Licensed Brokers" roster joined on license number to "Active
  Individuals" for the home address (type B only). Washington publishes no
  names (RCW 42.56.070). Only people whose town is in a live market
  (`marketFor`, active or testing) are traced; licenses already on file are skipped.
- **Tracerfy** (`TRACERFY_API_KEY`, normal trace, 1 credit ≈ $0.02 per hit,
  misses free, one batch per run) finds the phone. **Send the first word of
  the first name only**: DRE puts middle names in the first-name field, and
  with them the hit rate was 0 of 49 (23 of 49 without).
- **Twilio** checks the line type and caller name. Only `mobile` numbers are
  kept, and a caller name sharing neither the first nor the last name (someone
  else, a business) is dropped. A surname-only match is kept, since it's
  usually a family plan.
- Tests on 2026-11-30: Sacramento area 38% got a cell, Oregon 48%.
  Portland gets about 28 new brokers a month, the Sacramento area 55–80.
- **Inserted** as cold agents with `license_number`, `license_state`
  (`CA`/`OR`), `licensed_on`, `license_address`, `home_city`,
  `new_agent_added_at`, `brokerage` (CA employing broker / OR Supervising Organization; new CA "NBA" salespeople have none), the phone-line columns, and a note naming the caller ID.
- **Runs:**
  - `scripts/import-new-licensees.mts [--days 14 | --since YYYY-MM-DD]
    [--states CA,OR] [--trace | --write] [--max 150]`: the default lists
    candidates for free, `--trace` spends credits without writing, and
    `--write` inserts.
  - The `new-licensees` cron (Mondays 17:00 UTC) writes the last 14 days,
    capped at 150 traces.
- **Leads page** (`src/lib/newAgents.ts`): a **Newly licensed** section under
  Agents you know, on each market's tab (`marketFor({ city: home_city, state:
  license_state })`). There's one card per agent: the agent header of a lead
  card with no listing (`AgentLeadCard` without `lead`), with Text / Call /
  Pass.
  - **Who shows:** `new_agent_added_at` set, `new_agent_passed_at` null,
    `cold`, never contacted (no `last_contacted_at`, no outbound
    interaction), a cell line, and no open listing of theirs (that shows as a
    normal listing card instead).
  - **Templates** (Lukas, 2026-11-30): two presets with `lead_section`
    `new_agent`, picked automatically. They're seeded by
    `ensureNewAgentPreset` only when missing (by name), so edits stick.
    Both send the second text "I was wondering if I could send a few
    samples and pricing?".
    - **"New agent: office client"** (`same_office`): "I work with some
      {{office}} agents…". `{{office}}` is the agent's brokerage without
      its legal suffix. It's offered and recommended when a client of his is at
      the same brokerage brand (`brandClientFor`: one office name is the
      other's leading words). Troy Schuyler at "Keller Williams" makes it
      true for a new agent at "Keller Williams Realty Portland Premiere".
      `{{office}}` is then the shorter name ("Keller Williams"), so the text
      never names an office he hasn't worked with. This is looser than a
      listing's same-office intro (`officeClientFor`: exact office, nearby)
      because the claim is only "some {{office}} agents".
    - **"New agent"**: "I run a real estate media business {{area}}…". This
      is the recommendation for everyone else.
  - **Exclusions:** these templates are never offered for a listing
    (`getMessageOptions`, `list_message_templates`).
  - **After a text** they're ordinary cold agents; a later listing goes to
    Texted before (hard rule 5).
  - **Contact** works like a listing lead's: the web `SendContactDialog`
    (`agentLeadId`, via `LeadActions`) and the iPhone `ContactSheet`
    (`LeadTarget.agent`) offer the section's templates (the first
    recommended), then Blank (`getAgentLeadOptions`; `GET
    /agents/:id/message-options`). The send is recorded with the words
    actually sent (`recordAgentLeadSend`; `POST /agents/:id/texts` with
    `presetId`/`variantId`/`text`). There's no Email tab, AI draft or Save.
    Any later agent-only lead source reuses the same targets.
  - **Pass** sets `new_agent_passed_at`.
  - **iPhone:** `GET /leads` returns them as the top-level `newAgents` array
    (older builds ignore it). `POST /agents/:id/texts` takes
    `newAgentVariantId`, and `POST /agents/:id/new-agent-pass` passes.

`relationship_status` is one of `cold → warm → interested → worked_once →
regular`, or `declined` / `ignored`. It is bumped automatically by replies and bookings.

`ignored` (since 2026-11-15, with `ignored_at`): a cold agent who never answered
the first text nor the one cold follow-up after it. Set nightly by
`markIgnoredAgents` (`src/lib/coldFollowUp/ignore.ts`, run from the
market-status cron): at least `MAX_COLD_FOLLOW_UPS` (1) outbound interaction
from a `cold_*` Follow Up feed, the last one 3+ days ago, no inbound ever. It
behaves like `declined` everywhere outreach is concerned (Leads Unlikely, every
Follow Up feed, office intros, price-cut resurfacing; its own Agents tab
section), but it isn't a no: a reply moves them to warm/interested and a
booking to worked_once, clearing `ignored_at`. Before the status existed Lukas
marked these as declined with an "Ignored…" note; those 29 were moved by
`scripts/backfill-ignored-agents.mts`. "Ignoring for now." (his choice, not
theirs) stayed declined.

**Cold follow-ups (2026-11-15).** Texted-before cold agents who never
replied get one more text, from the Cold tabs at the end of the Follow Up page
(`FollowUpFeed.cold`, `cold: true` in the iPhone API; shown behind a "Cold"
divider). **One tab per pitch** (Lukas, 2026-11-15), so every card in a tab
sends the same second text and each tab's stats measure that pitch:
`cold_showcase` "Cold: share a shoot", `cold_samples` "Cold: samples ask", `cold_video` "Cold: video (high end)",
`cold_turnaround` "Cold: turnaround", `cold_soft` "Cold: soft nudge"
(`COLD_FEED_KEYS`, `src/lib/coldFollowUp/pool.ts`; titles/blurbs in
`src/app/follow-up/feeds/coldFollowUps.ts`). Inside a tab, cards are grouped by
the trigger (the excuse in text 1, `COLD_TRIGGERS`: `near_shoot`, `in_area`,
`new_listing`), all on (`ENABLED_COLD_TRIGGERS` in `pool.ts`). The shoot
triggers prefer a booking marked **Showcase** (`bookings.showcase`, the switch
in the booking dialog and the iPhone booking sheet, Lukas 2026-11-15): a
showcase shoot gets the `showcase` pitch ("Cold pitch: showcase": can I share a
few pics from it and what I charged?); any other shoot still works as the
excuse, with turnaround (video if high end) for agents who have a
photographer and the soft pitch for the rest, whatever the samples date. A pass on any cold tab covers all of them.
**Tapping Text on a cold card records a real send** (`recordColdFollowUpSend`,
`src/lib/coldFollowUp/record.ts`, called from `startPendingInteraction`): type
`follow_up`, the pitch preset/variant, body = both texts, and for a showcase
shoot `message_sends.featured_booking_id`. So the reply is logged on that send
in Messages and gets its quick actions; "Cold pitch: showcase" has "Portfolio
link", and the builder (web and iPhone Create portfolio) prefills the featured
shoot from the agent's latest send within 30 days. Texting a page with a
featured shoot uses the "Portfolio link: featured shoot" template ("Thanks!",
then the link + "Here are the pics from it, plus what I charged and some more
of my work…"; `FEATURED_PORTFOLIO_PRESET_NAME` in
`src/app/messaging/replyActions.ts`, picked from the link's content by slug,
falling back to "Portfolio link"); Link not opened / Opened, no reply count
both templates. A "not sent" answer deletes
the send as usual. The portfolio page with `content.featuredBookingId` opens
with that property (photos, address, "What I charged"), then "More of my
work"; its title and preview image are the property. Each card has two texts: `suggestion` = the excuse
(template "Cold follow-up: new listing" / "…: shot one near you" / "…: in the
area"), `secondText` = the pitch, picked by `pickPitch`
(`src/lib/coldFollowUp/messages.ts`): first texted before Oct 5 → "Cold pitch:
samples"; has a photographer and high end → "Cold pitch: video (high end)";
has a photographer → "Cold pitch: turnaround"; else "Cold pitch: soft". Templates are type `follow_up`, read by name with market variants and the A/B rotation
(`lib/feedTemplates.ts`); there is no code fallback, so a missing or disabled
preset shows "Template error: …" on the card. Created by
`scripts/create-cold-followup-presets.mts`. **Numbers stay apart:** cold feed
texts are interactions (`follow_up_feed` `cold_*`) plus a `follow_up` send,
never `initial_outreach`, so they're in no texting quota (`goal.ts` also drops them
from the weekly follow-up count); the Home funnel's Follow up row excludes
them and they get their own `coldFollowUp` row (`allCold` in `feeds/stats.ts`,
where converted = any move up from cold/ignored after the text); and a reply
after a cold follow-up doesn't mark the original send responded (it marks
the cold follow-up's own send; unlinked cold interactions block crediting)
(`coldFollowUpSince` in `src/lib/agentIdentity.ts`, used by
`markLatestSendResponded`, `recordReply`, `resolveSendOutcome`), so the cold
reply rate isn't inflated. `src/lib/coldFollowUp/`: `pool.ts` (`loadColdPool`:
cold, texted, never replied, quiet `MIN_GAP_DAYS` 21, fewer than
`MAX_COLD_FOLLOW_UPS` 1 cold follow-ups; `samplesAskEligible` = first texted
before 2026-10-05), `triggers.ts` (`getColdFollowUpCandidates`, one per agent,
strongest first: `cold_near_shoot` (nearShoots.ts radius), `cold_in_area` (a
job shot in the last 10 days within 15 miles, never the local market),
`cold_new_listing` (listed since the last text, within 10 days); honours
`follow_up_passes`), `segment.ts` (`loadAgentSegments`: recency-weighted
listing photo score, half-life 90 days; >= 7 with 2+ scored listings =
`has_photographer`, or 8+ with a single scored listing; `HIGH_END_PRICE` is a placeholder for Lukas). Dry runs:
`scripts/cold-followup-dryrun.mts`, `scripts/cold-segment-check.mts`,
`scripts/cold-feed-check.mts`, `scripts/funnel-check.mts`. Cold
follow-up texts must not count toward the texting quota (`goal.ts`) and get
their own stats row, since their value per text is unknown.

**Agent signals (2026-11-18).** Three columns on `agents`, each shown as a
badge next to the relationship badge wherever an agent appears (web
`AgentSignalBadges` in `src/app/badges.tsx`, the iPhone app, `agentJson`):

- `saved_contact_at` ("Saved your contact"): set the first time they tap Save
  my contact on their portfolio page (`/api/portfolio/[slug]/track`, only
  where null), or by hand (agent dialog checkbox, `setAgentSavedContact`;
  MCP `update_agent` `savedContact`). Feeds the "Saved your contact, quiet 3
  weeks" Follow Up tab. Backfilled from old `save_contact` events.
- `relisted_after_contact_at`, `relisted_count`, `relisted_listing_id`
  ("Listed without you"): a **warm or interested** agent with a listing whose
  listed date (`listed_at`, else `found_at`) is more than
  `RELISTED_GRACE_DAYS` (3) after his first real outbound contact, not coming
  soon, and with no booking linked. They listed with someone else, so they're
  less keen than their status says; the Agents page keeps them in their own
  section. Recomputed for everyone nightly by `refreshRelistedAfterContact`
  (`src/lib/relistedAfterContact.ts`, from the market-status cron), so it
  clears itself once they book or change status. 35 agents on 2026-11-18.
- `portfolio_engagement` (`bounced` | `viewed` | null = never opened): over
  all of an agent's links and visits, a **bounce** is under 20 s of visible
  time in total, or a deepest scroll under 30 % with under 60 s
  (`isPortfolioBounce`, `src/lib/portfolioEngagement.ts`). Updated after
  every tracker report (a later real look turns a bounce into `viewed`) and
  nightly for everyone. Bounced agents leave "Opened, no reply" for their own
  Follow Up tab, "Opened, bounced".

`scripts/backfill-agent-signals.mts` fills all three (safe to re-run).

Matching people: match on phone or email first. Names repeat (there are 60+
Lisas), and one person can have a phone-only and an email-only record.

### Templates

Every text and email body/subject/second text is rendered by one engine,
`src/lib/template/` (parser, validator, fail-closed renderer); the compatibility
entry points are `renderMessageBody` / `renderSubject` in
`src/lib/messageTemplate.ts`. One context builder,
`buildTemplateContext(agent, listing, market, …)` in
`src/lib/template/context.ts`, fills every variable for every path (send
dialogs, quick actions, emails, queue, MCP, follow-up feeds, previews), so a
token can't be filled one way in one place and another way somewhere else.
There are no ad-hoc `replaceAll` passes left.

**Syntax**

- `{{firstName}}` — a variable.
- `{{firstName|there}}` — a default used when the value is empty/null. Registry
  defaults also exist for the old stock fallbacks: `firstName` → "there",
  `street` / `streetLower` → "your property", `city` → "your area", `office` →
  "your office", `officeClient` → "someone in your office".
- `{{#if market == "portland"}}Portland wording{{else if market == "sacramento"}}CA wording{{else}}Everything else{{/if}}`
- `{{#unless street}}no listing{{else}}{{street}}{{/unless}}`
- Conditions: `name`, `!name`, `name == "x"`, `name != "x"`,
  `name in ["x", "y"]`. A condition may test any variable below (`market`,
  `variant`, `channel`, `leadSection`, `hasListing`, `featuredShoot`,
  `comingSoon`, `priceCut`, `isClient`, `newsKind`, `newsShot`, `visitWhen`…).
- No loops, expressions or HTML. `{{photos}}` is a variable whose rendered form
  is a photo slot for email (`lib/mailer.ts` puts the inline images there).
- `{{area}} as well as most of the state` is kept as a compatibility phrase:
  it renders like `{{areaWholeState}}` (drops "most of the state" outside
  Oregon, and with no town reads "around most of Oregon").

**Variables** (`src/lib/template/variables.ts`; this is the whole list — an
unknown name is rejected when the template is saved)

| Group | Variables |
|---|---|
| Agent | `firstName`, `fullName`, `office`, `officeClient` |
| Listing | `street`, `streetLower`, `address`, `city` |
| Market | `market`, `marketName`, `area`, `areaWholeState`, `state`, `photoPrice`, `videoPrice`, `dronePrice`, `bundlePrice`, `lukasPhone` |
| Send | `variant`, `channel`, `leadSection`, `hasListing`, `featuredShoot` |
| Follow up feeds | `comingSoon`, `priceCut`, `isClient`, `newsKind` (`under_contract` / `pending` / `sold`), `newsShot`, `distance`, `town`, `visitWhen` |
| Links/content | `portfolioLink`, `recentWork`, `photos` |

`{{portfolioLink}}` renders from the agent's newest existing portfolio page
(`src/lib/portfolioLinkEmail.ts`); previews/renders never make one. The send
paths that render at send time — inbox thread quick actions, quick-action
emails, auto-reply dispatch — create the page on send when the agent has
none (`ensurePortfolioLinkForAgent`, `src/app/portfolio-links/actions.ts`):
stored auto-reply parts carry the `PORTFOLIO_LINK_PLACEHOLDER` sentinel until
then. Composer paths (web `sms:` link, iPhone Messages composer) send the
previewed text as-is, so they still need an existing page and refuse a
placeholder. `{{recentWork}}`
is the nearby-shoot line from `src/lib/recentWork.ts`. `{{market}}` is the
send's market key, `{{variant}}` the variant label (A–E…), and prices come from
the market's `prices`.

**Follow up feed templates.** Every text the Follow up page suggests is an SMS
preset (`type follow_up`, `channel sms`), read by name in
`src/lib/feedTemplates.ts` — nothing is hard-coded in the feed modules and
there is no code fallback. A feed selects its variant the same way every send
does: the agent's market's own enabled variants when the preset has any, else
the regular (null-market) ones, then the weighted A/B rotation
(`variantsForMarket` + `pickNextVariant`). The render goes through
`buildTemplateContext`; if the preset is missing/disabled, has no variant for
the market, or the render fails closed, the card shows `Template error: …`
instead of text.

The presets are "Feed: Back on the market", "Feed: Opened, bounced", "Feed:
Shot one near you", "Feed: Opened, no reply", "Feed: Photo offer replies",
"Feed: Photo touch-ups", "Feed: Virtual staging", "Feed: Twilight gift", "Feed:
Link not opened", "Feed: Drone shots", "Feed: Saved contact check-in", and one
per board reason: "Feed: Weak photos", "Feed: Samples follow-up", "Feed: Just
listed", "Feed: Congrats", "Feed: Price cut", "Feed: Check-in". The offers that
already had presets keep them: "Free drone with booking", "Free flyers with
booking", and the cold "Cold follow-up: …" / "Cold pitch: …" set. Seed the new
ones with `scripts/seed-feed-templates.mts` (dry run by default prints every
template; `--write` creates the missing presets with variant A and never
touches an existing one). `scripts/feed-copy-equivalence.test.mts` checks every
template against the copy the feeds used to build in code.

**Fail closed.** The renderer returns `{ok:true,text}` or `{ok:false,errors}`.
A missing variable with no default, an unknown variable, unbalanced
`{{#if}}/{{/if}}`, a stray `{{`/`}}`, or a value that would put `undefined`,
`NaN`, `[object Object]` or a tag into the output refuses the render. Every send
path checks that result before sending or recording anything (send dialogs,
quick actions, queue, MCP, cold-outreach API, cold follow-ups, new-agent texts);
previews show the error text instead. The Messaging page's variant editor
validates bodies, subjects and second texts on save with the same engine.
`scripts/check-templates.mts` validates and sample-renders every live template
against every market (read-only, text columns only):

```
npx tsx --env-file=.env.local scripts/check-templates.mts
```


- `message_presets` / `message_preset_variants`: text and email templates,
  A/B variants with `enabled`. A variant's `market` (any `markets.key`, e.g.
  `local` / `regional` / `portland` / `central_coast`, null = regular wording) limits it to that market's listings: a
  listing in a market whose template has enabled variants of its own rotates
  through only those (`variantsForMarket`, `src/lib/markets.ts`), everyone else
  gets the regular ones. Email (with a listing) and reply quick actions do the
  same since 2026-11-14: a quick action's market is its send's listing's, else
  the agent's (`agentMarkets`); an agent-only queue (no listing) uses the
  agent's market too. A template attachment can carry `market`
  (`PresetAttachment.market`): it goes out only with that market's variants,
  replacing the untagged file of the same name (`attachmentsForMarket` in
  `src/lib/attachments.ts`, applied on every send path, the MCP email tools
  included). Portland pricing
  (photos $324, video $424, rest unchanged): "Send pricing sheet" text and
  "Response to Text Message" email have "Portland A" variants quoting $324,
  and both carry a Portland "Hahn Media Pricing Sheet.pdf" ($324 / $424;
  drone, social edit and the $700 Full Package unchanged). Everyone else keeps
  $300 / $400. The market-tagged sheets are generated from `markets.prices`
  by `scripts/market-pricing-sheets.mts` (see Packages and add-ons), which also
  puts them on every other template carrying the regular sheet.
  Recommended texts (2026-11-30): Backup Option (`lead_section`
  backup,video,photo, no other criteria) is the recommendation in the Photo,
  Video and Backup sections; Luxury Video & Photo (was video, min price
  750001), Bad Photos (photo, not coming soon), Coming Soon (photo, coming
  soon) and AI Draft (photo, sitting) had their criteria cleared so they're
  still offered but never win. The iPhone lead card's main button is "Text
  {name}": it opens Messages with the recommended template (falling back to
  the contact sheet when that's the AI draft, Blank or nothing); a small
  pencil button on the left opens the full contact sheet
  (`ios/LeadFinder/Features/Messages/LeadTexter.swift`).
  Portland variants (2026-11-12): Backup Option "Portland A–D" and Bad Photos
  "Portland A" ("I do real estate photography", no "some"; Bad Photos ends
  "I'd love to get it shot as soon as possible for you!"). Set on the variant
  form's Market field. Central Coast variants (2026-11-16): the same wording
  as "Central Coast A–D" / "Central Coast A" on Backup Option, Bad Photos and
  Coming Soon; no Central Coast pricing variants or sheet, so its agents get
  the regular $300 / $400 prices. Sacramento variants (2026-11-30): Backup
  Option "Sacramento A–D" have the same wording as the regular A–D
  (since 2026-12-02; before that "My business does…" / "We do…"). "Sacramento E"
  and "Portland E" do say "My business does real estate media". "Response to Text Message" has a "Sacramento A" email variant:
  variant C with `{{photoPrice}}` / `{{dronePrice}}` and the (916) 820-4640
  signature. Backup Option was cut to one variant per market on 2026-12-01 and
  restored on 2026-12-02: identical texts trip carrier spam filters, so keep
  several wordings enabled even when a test has a winner. Every market's A–D
  are enabled at weight 0.25 each, "Portland E" and "Sacramento E" at 1, so E
  goes out as often as A–D together. **Since 2026-12-21 Backup Option runs
  mostly on parts** (see Parts): P1 (greeting · what_i_do · listing_hook ·
  backup_pitch · services, then ask) 0.3, P2 (same + soft_closer text) 0.2,
  new shapes G (listing first) / H (question first) / I (one text) 0.1 each,
  and the old A–D 0.025 / E–F 0.05 each (a fifth of sends together). Near
  your shoots P (weight 3), New agent P and New agent: office client P use
  parts too. backup_pitch C/D ("Photos look great…") are disabled while
  Bad Photos is off, since weak-photo listings get Backup Option. Seeded by
  `exports/message-parts/seed-2026-12-21.mts`. Across markets the
  "Hey {{firstName}}! I'm Lukas," opener (C/D) got more replies than "Hey
  {{firstName}}, I'm Lukas!" (A/B): about 28% vs 23% pooled. "you probably
  have" vs "I'm sure you have" made no difference. Same day: "Portland E" added to test
  against Portland A, a single text that asked for samples itself. Since
  2026-12-03 both E's are a double text like A–D: the question is out of the
  body and the template's second text asks it, so E sends before that date
  tested a different format. "Sacramento
  E" (the same text) ran alone in Sacramento for an afternoon, was
  disabled the same day, and came back on 2026-12-02 alongside A–D. Rotation: each variant has a `weight` (default 1, above 0,
  "Weight" on the variant form), its share of the sends relative to the other
  enabled variants of the same template + market. The next one is whichever is
  furthest behind its share (`pickNextVariant`, `src/lib/variantRotation.ts`;
  send dialogs, iPhone app, quick actions and the queue all use it). Only
  sends since the group last changed count: a variant added or restored, or a
  weight or market edited (`rotation_since`, null = `created_at`; set it
  yourself when changing `enabled` or `weight` in SQL), so a change takes
  effect without catching up on history. Stats still count every send. Archived
  templates and variants (`message_presets.archived_at` /
  `message_preset_variants.archived_at`) are hidden from the Messaging lists in
  one collapsed "Archived (N)" section with an Unarchive button, never rotated,
  and never read by the send dialogs, queue, follow-up feeds or MCP list tools;
  their `message_sends` rows stay because they're those agents' contact
  history. Deleting a variant that has sends archives it (`archived_at` plus
  `enabled` false) rather than removing it, and unarchiving a variant leaves it
  disabled so it has to be switched back on deliberately. A variant's
  `skip_second_message` and the preset's `second_message` are no longer read
  (2026-12-09): a text variant's own `more_messages` are its extra texts — see
  "Multi-text templates and categories" below. Out-of-state market pricing sheets print that market's number
  (`resolveLukasPhone`; Oregon sheets keep 541). Placeholders include `{{firstName}}`,
  `{{streetLower}}` (the street all lowercase), `{{area}}`, `{{city}}`, `{{photoPrice}}`, `{{videoPrice}}`, `{{dronePrice}}`,
  `{{bundlePrice}}` (the send's market's prices), `{{recentWork}}`, `{{portfolioLink}}` (`src/lib/messageTemplate.ts`;
  in the "Portfolio link" template's second text, and in emails: since
  2026-12-07 an email's `{{portfolioLink}}` is filled as it sends with the
  agent's newest existing portfolio link (since
  2026-12-08 one link per agent) — `src/lib/portfolioLinkEmail.ts`. A
  quick-action email send with no page creates it on send (see above);
  previews, both compose dialogs and the MCP email tools still fail with
  "No portfolio link for <agent name>, make one first" and nothing goes out;
  the quick-action preview shows that sentence instead of a URL). The
  "Samples + portfolio link" email (a quick
  action next to "Response to Text Message") uses it: regular variant A says
  flash photography and signs with 541 (local, regional, coast — Christian
  shoots flash); "Portland A" (971) and "Sacramento A" (916) drop the flash
  claim, since their shooters do HDR. It replaced "Response to Text
  Message" as the email quick action on every outreach text (and the New agent
  ones) on 2026-12-07. On the iPhone an email quick action is a sheet
  (`EmailQuickSendView`): the address (prefilled, editable; a different one
  replaces theirs on send unless another agent has it), then the Create
  portfolio summary when the template has `{{portfolioLink}}`
  (`usesPortfolioLink`; Next saves or opens their newest link, never a
  duplicate), then the exact email
  from `POST /api/app/v1/messages/:id/quick-actions/:presetId/preview`, then
  Send (the same POST without /preview, with `portfolioLinkId` and the
  previewed `variantId`). `{{area}}` is the send's
  shooter market's own `area_phrase` when it's in one (so a town only in the
  market's radius, like Winters, still says "in the Sacramento area"; AI
  drafts too, via `placeAreaPhrase`), else it uses the
  listing's city, else the agent's `home_city` in reply quick actions; with
  neither it's "around Oregon" ("{{area}} as well as most of the state"
  becomes "around most of Oregon").
  `same_office` templates (`{{officeClient}}`) are only offered when the
  lead's agent shares an office with a client; one with `office_brokerage`
  (+ optional `office_city`) set is for that office only and replaces the
  general one there (RE/MAX Integrity, Roseburg). Cloud brokerages (eXp,
  Real Broker, Fathom, LPT, Epique) never count as a shared office.
- `agent_status_changes`: every change to an agent's `relationship_status`
  since 2026-11-09 (`from_status`, `to_status`, `changed_at`), written by a
  database trigger (`drizzle/0006_agent_status_changes.sql`, applied with
  `scripts/apply-sql.mts`), so no app code writes it and every path is caught.
  `attribution` is the outreach in the 14 days before: `feed:<FollowUpFeedKey>`,
  `template:<preset name>`, `outreach:<channel>` (an untemplated text/call/email)
  or `manual`; the ids of that send, outbound interaction and latest reply are kept.
- `message_sends`: one row per templated send (`sent_at`, `responded_at`,
  `result`: `pending | quoted | booked | declined`). This is the per-variant
  stats source. `part_picks` is `{ partName: versionId }` for the send's
  `{{> part}}` picks (null when the template used no parts) — the per-part
  version stats source.
- `message_parts` / `message_part_versions`: interchangeable message parts
  (2026-12-21). A part has a unique `name` and enabled, weighted `body`
  versions; archived parts/versions are hidden from rotation and sends but kept
  for history (see **Parts** below).
- `agent_interactions`: the full contact timeline. `channel` is `call | text
  | email | in_person | other | instagram_dm`, `direction` is `outbound | inbound`, and
  `outcome` is `answered | no_answer | voicemail | sent | not_sent`.
  `pending_since` set means he opened Messages but hasn't confirmed the send.
  `follow_up_feed` records which Follow Up tab a text came from. `source_key`
  is a unique idempotency key for externally synced rows (Instagram DM job);
  `source` is `app`, `manual`, `backfill` or `instagram`.
- `queued_messages`: legacy drafts (`status`: `queued | sent | skipped`).
  The web /queue page is gone (2026-12-08); only the MCP queue tools still
  read/write it, and auto-outreach eligibility counts its rows as contact.

**Parts (since 2026-12-21).** A template text — a variant body, each
`more_messages` entry, an email subject/body — can contain `{{> partName}}`
(optional spaces; the name is `[A-Za-z][A-Za-z0-9_]*`). Each send picks ONE
enabled version of every part name it references and substitutes that version's
body BEFORE the normal validate/render pass; a part may appear several times
(body, extra texts, subject) and always gets the same version in that send.
Part bodies are ordinary template text (variables and `{{#if}}` allowed) but
cannot contain another `{{>` tag. The renderer itself knows nothing about
parts — every preview/send path expands first; helpers and the loader live in
`src/lib/template/parts.ts` (`expandParts`, `loadPartsIndex`,
`partPicksForMessageSend`).

- **Deterministic pick.** `pickPartVersion` hashes FNV-1a 32-bit of
  `${seed}|${partName}` to `[0, 1)` and walks the part's enabled versions by
  cumulative `weight`. The seed is
  `partSeed({ agentId ?? phone/email ?? "anon", presetId })` — the linked
  agent id when known, else the recipient phone/email, plus the template id.
  Same seed = same pick, so previews and sends agree with no extra plumbing
  while different agents get different openers. Changing weights or versions
  changes future picks; the Messaging page's variant preview
  (`previewVariantWithParts(variantId, { seed?, market? })` in
  `src/app/messaging/partActions.ts`) uses the variant form's sample
  agent/listing and returns the rendered messages plus the picks with version
  labels (a random seed when none is given, for a shuffle button).
- **Fail closed.** An unknown/archived part, a part with no enabled versions,
  or a chosen version body that contains `{{>` refuses the whole expansion;
  callers stay fail-closed and send nothing. An empty version body is allowed;
  after substitution doubled spaces are collapsed and spaces before
  punctuation/line ends that the empty part left are trimmed. Saving a variant
  checks `{{> name}}` references against non-archived part names and validates
  the rest of the template with the part tags stripped. `scripts/check-templates.mts`
  expands with a fixed seed before validating/rendering.
- **Picks on sends.** Every `message_sends` insert sets `part_picks`
  (`{ partName: versionId }`) — null when the template has no parts — using
  `partPicksForMessageSend`; frozen auto-reply steps carry their picks through
  the run snapshot. `listPartsWithStats()` aggregates sends / replied /
  replyRate / booked per version in one SQL query from
  `message_sends.part_picks`.
- **Editing.** Actions live in `src/app/messaging/partActions.ts`:
  `listPartsWithStats`, `createPart`, `updatePart`, `archivePart`,
  `createPartVersion`, `updatePartVersion`, `deletePartVersion`,
  `previewVariantWithParts`. Renaming a part refuses (with a clear message)
  while any non-archived variant text references the old name; archiving
  refuses while a non-archived enabled variant references it; deleting a
  version archives + disables it if any `message_sends.part_picks` used it,
  otherwise deletes it. Version bodies are validated with `validateTemplate`
  (and reject `{{>`).
- **Why.** Carrier/iMessage filters flag repeated openers in first cold texts
  (`exports/warmup-research/REPORT.md`); swapping interchangeable opener
  parts per agent keeps first texts from all starting with the same words
  without splitting every template into near-duplicate variants.

Email is plain text by choice: no HTML, no tracking pixels.

### Multi-text templates and categories (since 2026-12-09)

- **Messages per variant.** A text variant is an ordered list: `body` is text
  1, `message_preset_variants.more_messages` the rest; each goes out as its
  own text. It replaced the preset's `second_message` + the variant's
  `skip_second_message` (backfilled from them; neither is read any more,
  except that AI Draft presets still append the preset's `second_message`,
  since their variants are made per send). Every send path renders each
  message separately with the strict engine (one refusal refuses the send),
  then `splitLinkMessages` (`src/lib/template/messages.ts`) puts **every link
  in a text of its own** ("Portfolio link" is now "Thanks!" / the link /
  "Here's a link to my pricing…"). APIs keep `text`/`suggestion` = text 1 and
  `secondText`/`secondMessage` = the rest joined by a blank line for older
  iPhone builds, and add `messages: string[]` (the full list). The web's sms:
  links can only prefill one text, so the rest are copied to the clipboard.
- **Typing pauses + interruption.** A multi-text outbox row stores
  `part_delays_ms` (`partDelaysMs`: 1.2 s + 40 ms/char, max 7 s, ±20%; a link
  0.8–1.6 s). Bridge 1.3.0 waits that long before each text and polls chat.db
  every 700 ms; if the recipient texts mid-job it sends nothing more (no
  attachments either) and reports `{ ok: true, interrupted: true, sentParts }`.
  The result route records it as sent with `error = "interrupted after k of n
  parts"` (never counts toward pausing the line; a wrong-sender confirmation
  still fails). Typing indicators aren't possible from AppleScript (would need
  SIP off). `POST /inbox/send` takes `parts: string[]` (1–20, ≤2000 chars).
- **Categories.** `message_presets.category`: `outreach` (first cold text or
  email), `outreach_follow_up` (cold follow-up openers and pitches), `reply`
  (after an agent answers: portfolio link, samples email, auto-reply texts),
  `follow_up` (the Follow up page's feeds). `type` stays in step
  (`typeForCategory`: outreach → initial_outreach, else follow_up) because
  every send path filters on it. The Messaging page groups Texts / Emails by
  category; so does the iPhone templates list. The old name prefixes ("Feed:",
  "Cold follow-up:", "Cold pitch:", "Auto:") were dropped from the names.
- **`system_key`.** Code that looks templates up (every `FEED_TEMPLATE_NAMES`
  entry in `src/lib/feedTemplates.ts`: the feeds, cold follow-ups and pitches,
  Free drone/flyers with booking) matches `message_presets.system_key`, which
  holds the template's old name, never `name`. Names are free to edit.
  "Portfolio link" / "Portfolio link: featured shoot" / "New agent…" are still
  read by name — don't rename those.

### Automated iMessage outreach (since 2026-12-07)

Cold first texts go out on their own from a dedicated number per market,
paced like Lukas's best days. **Turning a market's automation on is Lukas's
call alone** (hard rule: never flip `auto_send`, queue manual texts to agents,
or test-send to an agent without his explicit ask).

- **Lines** (`imessage_lines`): one row per automated number, tied to a
  market. Edited per market on `/markets/[key]` (Phones & lines) and all together
  in the **Texting lines** card on `/settings` (same dialog, plus a market picker). Sacramento's is (916) 820-4640 on its own Apple ID
  (hahn.media.cali@icloud.com, iPhone 12 Pro) signed into the macOS user
  `sender` on Lukas's Mac. 541 and 971 are never automated. Pacing columns:
  `send_days` (0 = Sunday), `send_start_minute`/`send_end_minute` in
  `time_zone` (Mon–Fri 9:00–17:00 PT), `daily_cap` 40 ramped from
  `ramp_started_at` (5/day week 1, 10 week 2, 20 week 3, 30 week 4 since
  2026-12-20 to match iMessage vendor ramps — was 5/10/20 — and 5/15 before
  that), a random `min_gap_seconds`–`max_gap_seconds` (60–300) gap
  (`next_send_at`); cold sends use `coldGapMs`, which spreads the day's
  allowance over the open window (5/day ≈ 42–92 min apart early in a ramp)
  instead of just the random gap, and the day's first cold text waits a
  deterministic 0–44 min jitter after window start per line per day
  (`firstSendOffsetMinutes`). The numbers come from `exports/send-timing/REPORT.md`
  (days with 26–50 sends replied 33%, 51+ days 15%). Since 2026-12-08 Lukas
  set the caps to his recent daily volume instead, with no ramp: Portland 53,
  Sacramento 88 (median of Nov 30–Dec 7; `exports/send-timing/daily-by-market.mts`).
  Switching a line on no longer starts a ramp; set `ramp_started_at` by hand
  for one. Since 2026-12-14 the lines send plain SMS from iPhones over
  Bluetooth, so caps are 50 (Inland Empire 25 for its first week), gaps
  300–660 s (50 texts spread across the day), and an optional mid-day
  **break** `break_start_minute`/`break_end_minute` (set to 13:00–14:00, the
  hour with the lowest first-touch reply rate in both the Dec 7 report and the
  Dec 8–10 automated sends) holds cold texts only — replies and auto-replies
  still use the plain window. During the break `coldSendDue` reports
  `outside_window` with `nextAt` = the break's end (the iOS app decodes a
  fixed set of states). Edited in the same line dialog.
- **Numbers as of 2026-12-16.** The 909 (+19094965572) and the old Portland
  971 (+19714803552) were carrier-blocked for outgoing SMS and are retired
  from outreach (the 909 is a hotspot SIM now; the old 971 sits on Lukas's
  iPhone 16e for incoming only). Their line rows were repointed, not
  replaced: **Inland Empire 951** (+19519059425, iPhone 11, iMessage on) and
  **Portland 971** (+19718712900, iPhone SE 2, iMessage on), both on the
  iMac; the bridge configs' `expectedPhone` changed with them
  (`~/.leadfinder-map-{ie,pdx}.json`, old copies `.bak-*`). The Inland Empire
  market's `phone`/`website_phone` is the 951, Portland's is the new 971
  (`LUKAS_PHONE_971`; Portland area codes resolve to it again, and a page whose
  `myPhone` is still the old 971 shows the new one). `LUKAS_OWN_NUMBERS`
  (lib/lukasPhones.ts) keeps the retired numbers as Lukas's, so texts from
  them are never matched to an agent. Sacramento's 916 is unchanged but its
  iPhone 12 Pro was reset: the Mac's stale pairing was removed with
  `btctl unpair` (new, `bridge/hub/btctl`), and it needs pairing, Show
  Notifications and WebDriverAgent again.
- **Warm-up for new numbers** (since 2026-12-16): a fresh number that only
  sends cold texts gets blocked fast, so new lines first send ordinary two-way
  traffic. `scripts/warmup-lines.mts` (dry run unless `--write`; `--list`,
  `--cancel`) schedules casual texts from each line to Lukas's 541, to
  friends' numbers passed with `--to` (they agreed to reply; agent numbers are
  refused), and scripted conversations between the lines (4–7 texts, 15 s–2
  min apart, then a ≥ 25 min break), 10:00–19:30 PT. They are
  `imessage_outbox` rows of kind `warmup` with `send_after`; the bridge's
  `next` claims them after manual rows once `send_after` passes, ignoring
  pause/auto_send and pacing, and they never count as cold texts. Lukas
  switched all three lines on early (2026-12-17, 5 cold/day); the 951/971
  keep `ramp_started_at` = Mon 2026-12-21. Warm-up traffic is scheduled
  through 2026-12-30 (14 days, the iMessage-vendor minimum) alongside cold
  sends. Vendor/carrier norms behind this (steady cap 30–40 new contacts/day,
  50 hard max; reply-rate floor ~15%; ≥1 inbound per 2–3 outbound; no links
  or repeated openers in first texts) are in
  `exports/warmup-research/REPORT.md`; Portland's `daily_cap` went 50 → 40 for it.
- **Line chat v2 — the lines text four friends and each other** (since
  2026-12-26; replaces the 2026-12-16/17 personas, tools, shell/SQL,
  `send_text` and cross-thread digests, which Lukas found odd). Friends:
  Lukas's 541, (541) 375-0022, (541) 733-7873 and (541) 900-2699
  (`LINECHAT_CONTACTS` in
  `lib/lineChat.ts`; the `linechat_contacts` table is unused). Each line is a
  generic guy (916 Mike, 951 Dave, 971 Chris, 916 (2) Matt — daemon config
  `names`), named only when asked; if asked whether it's a bot it says it's an
  AI Lukas set up. Every model call sees only that one thread (this line ↔
  this number, last 12 texts, check codes stripped) — never other threads,
  people or the business. DeepSeek V4.1 Flash via the OpenCode Go API,
  `reasoning_effort: "low"`, short system prompt, no tools. **Replies:** a
  friend's text is answered 15–60 s after their last one (another line's after
  1–5 min). **Openers:** 10 per day *total* across all lines and all friends,
  at random times 09:30–21:00 PT ≥ 35 min apart; each is a model-written text
  about a topic the daemon picks — Roseburg, OR weather (Open-Meteo), a
  friendly local news story, or a fun fact (last 15 passed as "already
  used") — kinds rotate (`weather → news → fact`), weather once per friend per
  day. **News** (restored 2026-12-27, with context): Google News RSS items
  (`when:14d`) are filtered to things a friend would text about — local
  events, sports (real stories; not MaxPreps/SI schedules, previews or stats
  pages), weather-adjacent news, openings/local businesses, outdoors and
  human interest — and reject obituaries, crime/police blotter, job postings,
  real-estate ads, legal notices and national politics; headline must be fresh
  (14 days) and unused. The daemon parses the RSS description, follows/decodes
  the Google News link to the publisher article and extracts its summary
  (meta description / JSON-LD / first paragraphs), so the opener has real
  details; if the article is unreachable it uses a non-empty RSS description,
  otherwise tries the next story (never a headline-only opener). The model
  instruction includes the summary; the full story context (headline, source,
  published date, summary, link) is saved per thread in
  `state-v2.json` (`threadContexts`) and passed into follow-up replies for 14
  days, so "wdym, where at?" can be answered from what the agent actually
  knows. A line's first text to a friend other than Lukas is verbatim "This
  is one of Lukas' phone numbers. It's an dumb AI. Please respond to it, and
  occasionally say hi and text it. Don't be mean." **Quiet friends (per
  line, 2026-12-27):** after 2 texts from the *same* line to a friend with no
  reply from the friend to that line, only that line stops texting that friend
  first — other lines keep texting normally. A reply to that line clears that
  line's count and pause; a reply to a different line doesn't. The daemon posts
  `/api/linechat/v1/flag` (with `lineId`) → bridge event `linechat_quiet`
  (warn) in the activity feed naming the line and friend, once per (friend,
  line) pause; legacy friend-wide quiet state is dropped on load. **Line ↔
  line:** 3 conversations a day (random pair, same opener topics), ≤ 6 texts
  each. `bridge/linechat/linechat.mjs` (+ `lib/`) runs on imac-server
  (LaunchAgent `com.leadfinder.linechat`, config
  `~/.leadfinder-linechat/config.json`, state `state-v2.json`, log
  `~/Library/Logs/leadfinder-linechat.log`; `--dry-run`, `--once-opener`;
  `--once-opener --force --to <phone> --topic weather|news|fact` is the
  one-off test send: bypasses active-thread/quiet guards, targets one
  configured friend, forces topic kind, and doesn't add to the quiet streak). API
  (bearer, `LINECHAT_TOKEN_HASH`): `GET inbox?since=` (inbound from friends or
  lines), `GET thread?lineId=&handle=`, `POST send {lineId, to, texts}` (`to`
  must be a friend or a line; ≤ 60/line/number/hour; outbox kind `warmup` due
  now), `POST flag`. `scripts/warmup-lines.mts`'s scripted line-to-line chats
  are retired in favour of this.
- **Deliverability check** (since 2026-12-17, `lib/deliverability/`, table
  `deliverability_checks`). A run texts a 6-digit code ("check 482193 👍")
  from every line to every other line and, once env
  `DELIVERABILITY_TWILIO_NUMBER` is set, to a Twilio number (real SMS, the
  only test an iMessage path can't hide). Outbox kind `check` (claimed like
  `warmup`: after manual rows, ignoring pause/pacing). Runs: weekdays 07:00
  and 13:00 PT from `cron/imessage-lines` (2-hour dedupe per reason; per line
  for `health_hold`), after every early-stop hold (`checkLineHealth` →
  `health_hold`, held line only), and on demand (`POST
  /api/deliverability/v1/run`, bearer CRON_SECRET; or the line card's
  "Check delivery" button on /server, which runs from that line only, at any
  hour, skipping the 2-hour dedupe — the one-click check for a new line).
  Check texts ignore send windows, pause and pacing on both the server and
  the bridges. A run holds at most 30 texts. The same cron settles
  rows: received when the code shows up inbound on the receiving line
  (`imessage_messages`) or at Twilio (`POST /api/deliverability/v1/twilio?k=`
  `TWILIO_HOOK_SECRET`), missing 15 min after sent, not_sent if the bridge
  never took it within 20 min of its `send_after` (row cancelled). Verdict per sender line
  (`verdict.ts`): none of its texts arrived, or its Twilio text missing →
  send fail; none of the texts to it arrived → receive fail; either holds the
  line until the next day's window + push "{market} texts not arriving";
  everything not_sent = offline (warn event only). A `health_hold` run that
  passes pushes "texts are arriving" (slow day, not a block). Results are
  `bridge_events` kind `deliverability`. The Twilio receiver is **(279)
  296-0744** (bought 2026-12-17 on the Hahn Media account, env
  `TWILIO_ACCOUNT_SID`, Primary Business Profile approved; SmsUrl = the
  webhook above). It only receives: Twilio texting back needs A2P 10DLC
  registration (not done). First live test: all three lines' SMS arrived.
- **Daily cold plan** (since 2026-12-17, `lib/autoOutreach/plan.ts` +
  pure `mix.ts`). The line's `queue_snapshot` is no longer the Leads board in
  section order: the pool (`listColdQueue`, same exclusions) gets each lead's
  template from the cold_outreach graph (skips dropped), is ranked current
  photo data first (unscored listings after scored), newest pull, then board
  order, and the day's remaining quota (`effectiveCap` − sent today, or
  tomorrow's full quota once the day is over) is filled by mix: same office
  ≤ 30%, Bad Photos ≤ 25%, Near your shoots ≤ 15%, New agent ≤ 10% (shares
  of the whole day, today's sends counted), Backup Option the rest; if
  Backup runs short the others go past their caps. **Bad Photos is off for
  automated sends since 2026-12-17** (`BAD_PHOTOS_ENABLED` in mix.ts, Lukas:
  it replies often but usually no — Backup converts ~2× per text): the graph's
  Bad Photos picks are remapped to Backup Option in plan.ts and again at send
  time in pick.ts (`automatedColdTemplate`), and the legacy fallback never
  picks a Bad Photos option either; manual Send-dialog picks are unaffected.
  Picks are interleaved
  across the day. Entries carry `planned`, `template`, `mix`, `reason`,
  `preview` (rendered read-only, simulating the variant rotation) and
  `variantLabel`; 40 reserve leads follow the planned ones. Rebuilt hourly by
  `cron/imessage-lines` (and inline by `getColdQueue` when older than an
  hour); `claimNextCold` walks it in order and still re-checks eligibility
  and the graph at send time. Shown on `/messaging` and the Leads panel as
  "Today's plan" (`AutoOutreachPanel`). Sections now only matter for the
  Leads page and as exclusions.
- **Mac offline** (asleep, off the hotspot): nothing sends and nothing piles
  up; the bridge backs off and resumes alone, one text then normal gaps. A
  text in flight when it dropped is failed as "bridge timeout" after 10 min,
  but a late "sent" from the bridge still books it. Replies reach the Mac
  only when it reconnects, so the inbox logs and pushes anything up to 3 days
  old. `/api/cron/imessage-lines` (every 5 min) pushes "{area} Mac offline"
  once when a switched-on line's Mac is quiet for 15 min in sending hours. `paused_reason` stops it
  until cleared: 3 failed sends in a row with a Mac-side error, 8 undelivered
  in a row, or the Mac signed into the wrong account.
- **Bluetooth MAP bridge — what runs the 916 and 971 since 2026-12-11.** The
  Mac no longer sends through Messages: it drives each line's **iPhone over
  Bluetooth MAP** (the car-kit message profile), so texts leave from the
  phone itself and no Apple ID is signed in on the Mac. All of it runs as the
  macOS user `phonectl` on `macbook-server` (sac01/pdx01 are retired and logged
  out; their tokens were rotated, so they get 401s). Per line: a LaunchAgent
  `com.leadfinder.map-bridge.<sac|pdx>` runs `node map-bridge.mjs --config
  ~/.leadfinder-map-<line>.json` (`bridge/imessage/map-bridge.mjs`, version
  `map-1.x`, same `/api/bridge/v1/*` contract and token auth as below), which
  spawns `mapd` (`bridge/imessage/mapd/mapd.swift`, IOBluetooth) for that
  phone: 916 → iPhone 12 Pro `E8-A7-30-12-CF-D3`, 971 → iPhone SE 2
  `60-7E-C9-C0-A1-48`, MAP on RFCOMM channel 2. Install/reload with
  `~/leadfinder-bridge/mapd/install-map-line.sh <line>`; logs in
  `~/Library/Logs/leadfinder-map-<line>.log`. Behaviour and limits:
  heartbeat always says `accountOk: true` (a Bluetooth drop must not pause the
  line) and reports `info.transport = "bluetooth-map"` and
  `info.phoneConnected`; `next` is only polled while the phone is connected;
  the phone only acknowledges *accepting* a text, not delivery (the SE 2 once
  accepted texts it never sent); MAP cannot tell iMessage from SMS
  (`service` is null on these rows); attachments are refused ("attachments not
  supported over Bluetooth"); **mark-read works over MAP** (since 2026-12-17:
  mapd's `markread` command sends SetMessageStatus read=yes for the sender's
  latest inbound handle, and the bridge calls it right before sending a reply
  job — the sender sees a read receipt when the line's Read Receipts toggle is
  on; verified on the 12 Pro, response 0xA0 + unread dot cleared; best-effort,
  never blocks the send); there is no Messages-history check before cold
  texts. Inbound is live (mapd checks the inbox every 3 s); on connect some
  iPhones also hand over recent inbox history (`initial` events), which is
  uploaded only if newer than the bridge's last heartbeat (first run:
  `historySince` in the config), so nothing already ingested is duplicated.
  Guids are `map-out:<outboxId>:<i>` / `map-in:<sha1>` (the sha1 hashes the
  timestamp, and MAP sometimes reports one incoming text twice a second
  apart, so ingest drops a `map-in` row matching another incoming row's
  handle + body within 3 s: `dropMapEchoes`, since 2026-12-17). Every 5 min (idle,
  connected) the bridge runs `mapd --snapshot` — a separate short process that
  opens the phone's Hands-Free channel (RFCOMM 8), reads battery/signal bars
  (0–5), service, roaming, call state, carrier (`AT+COPS`) and the phone's own
  number (`AT+CNUM`; `numberMatches` = it is the line), then hangs up; no
  charging state exists over Bluetooth. It must stay a separate process and
  must complete the SLC (`AT+CMER`): done inside the MAP process without it,
  iOS dropped both phones' links and the process never reconnected
  (2026-12-11). A watchdog restarts `mapd` after 3 min disconnected. The
  heartbeat carries `info.bluetooth` (connectedSince, lastDisconnectAt,
  disconnects24h, last 20 events) and `info.phone` (plus
  `numberMismatchSince` / `batteryLowSince`, when a wrong number or ≤1/5
  battery began); `/server` (`lib/serverStatus/data.ts`) shows one card per
  line built from them. **Alerts** (`lib/autoOutreach/phoneAlerts.ts`, run by
  `/api/cron/imessage-lines` every 5 min, push kind `line-phone`, opens
  /server): bridge heartbeat quiet 15 min, phone off Bluetooth 15 min, phone
  reports a number that isn't the line, battery ≤1/5 — each once per
  occurrence (the cron pushes only while the problem's age is inside one
  5-minute band, so no alert state is stored), for every Bluetooth line,
  paused or not, any hour. The old "Mac offline" push now skips Bluetooth
  lines. **Delivery:** iOS moves a pushed text from the MAP `outbox` folder to
  `sent` (`sent="yes"`) within ~3 s, but on 2026-12-11 it did so for an SE 2
  text too, so "sent" may only mean Messages took it.
  Pairing a new phone:
  pair it with the Mac (the system pairing popup must be accepted on the Mac's
  screen, or by `IOBluetoothDevicePair` from a logged-in session), make one MAP
  connect attempt (iOS answers Forbidden), then turn on **Show Notifications**
  for the Mac under the phone's Bluetooth settings — the toggle only appears
  after that first attempt. **Re-pairing a reset iPhone** (2026-12-16, 12 Pro):
  `btctl unpair <addr>` first (the Mac's stale keys make every link fail with
  `rfcomm open failed 0xe00002d6`), then **stop that line's map-bridge**
  (`launchctl bootout gui/$(id -u)/com.leadfinder.map-bridge.<line>`) — its
  reconnect attempts make `btctl pair` fail at once with 0x1f — pair from the
  hub (`POST :8790/api/phones/<id>/pair-bluetooth`), bootstrap the bridge
  again, then Show Notifications. A reset phone also needs Trust This Computer,
  Developer Mode (`pymobiledevice3 amfi enable-developer-mode` when it has no
  passcode; the toggle is hidden until then), a hub `resign`, and the "Trust
  developer" tap before WebDriverAgent launches. Pairing can't be started from
  the iPhone ("not supported"). Classic Bluetooth allows ~7 links per Mac, so plan
  3–5 phones per Mac. The Mac must auto-login `phonectl` (the LaunchAgents and
  the Tailscale app live in that session). The older Messages-based bridge
  below is kept for reference.
- **Wi-Fi watchdog on imac-server (since 2026-12-21).** After the
  2026-12-20 power cut the iMac booted and logged in but sat "searching" for
  Wi-Fi for a day (all lines offline). `bridge/hub/wifi-watchdog.sh`, run every
  60 s by LaunchAgent `com.leadfinder.wifi-watchdog` (installed as
  `~/leadfinder-bridge/wifi-watchdog.sh`, no sudo): online = router or 1.1.1.1
  pings; after 2 failed checks it power-cycles Wi-Fi, then joins the first
  preferred network if still offline; one repair per 5 min. Log
  `~/Library/Logs/leadfinder-wifi-watchdog.log`. Tested by switching Wi-Fi off:
  back online ~2.5 min later. Same day: linechat's pid lock now only counts a
  live `linechat.mjs` (a stale pid reused by another process kept it down after
  the reboot). The iMac's `~/linechat/linechat.mjs` carries local 2026-12-20
  edits (friend auto-texting off) not in the repo — patch it, don't overwrite.
- **Phone hub (`bridge/hub/`, since 2026-12-13) — the phone Mac's one
  supervisor.** Spec: `bridge/hub/SPEC.md`. A Node LaunchAgent
  `com.leadfinder.phonehub` on `imac-server` (user `lukashahn`, config
  `~/.leadfinder-hub/config.json`) that, per USB iPhone: keeps WebDriverAgent
  plus its usbmux forwards up (restart with backoff; a phone with
  `wdaTransport: "wifi"` + `wdaHost` instead gets in-process TCP forwards to
  its own WDA over Wi-Fi — see "Wi-Fi phones" in SPEC.md, since 2026-12-26),
  re-signs and reinstalls free-Apple-ID WebDriverAgent builds nightly at 01:00
  (plumesign + rcodesign), reads battery over USB, checks the Bluetooth link
  (`btctl`) and each line's MAP link (map-bridge ≥ map-1.3.0 writes
  `~/.leadfinder-map-<line>-status.json`), and can restart a line's
  map-bridge. It never sends texts; the map-bridge LaunchAgents still do. It
  serves a wall dashboard on port 8790 (localhost + Tailscale IP): one column
  per phone with the live screen, controls, the line's queue and stats; an
  unknown USB phone can be adopted there. Every 60 s it POSTs
  `/api/hub/v1/report` (token per Mac: `phone_hosts.token_hash`), which stores
  `last_report`, fills `phones.udid/model/ios_version/host_id`, and answers
  with each phone's line/market (and, only while the dashboard is open, the
  queue: outbox rows + the first 10 `queue_snapshot` entries sliced in SQL).
  Alerts (re-sign failed, WDA down 10 min, bridge down, MAP down while
  Bluetooth is up, profile expiring) go to `/api/hub/v1/alert` → push kind
  `phone-hub`, once per occurrence (6 h per key). **Phones ↔ markets:**
  `phones.line_id` is the number the phone carries and the line's
  `market_key` its market; both are set from the phone cards on /server
  (`app/server/actions.ts`). A hub phone is matched to its `phones` row by
  id, else by udid (a phone adopted on /server has a random id while the hub
  config names it, e.g. `iphone-6s-plus`). The card's Control phone button
  opens that phone's own WebDriverAgent page on the hub, `/p/<hub phone
  id>/` (`bridge/hub/web/control.html`: live screen, tap/swipe/type, Home,
  Lock), not the all-phones dashboard. Line cards on /server are titled
  "Hahn Media <line label> · <iPhone model>". Since 2026-12-14 the dashboard is also the
  office wall display (monochrome, iOS 6-style flip tiles and dot-matrix
  clock/ticker; the iMac runs it full screen in `HubDisplay.app`,
  `bridge/hub/kiosk/`): one panel per line with the live screen and only
  Home/Wake, sent/replies/reply rate, and a recent-replies list, first name +
  last initial only. Its per-line numbers come from `lib/phoneHub/lineStats.ts`
  (sent, replies, per-line reply rate on cold texts ≥ 12 h old, bookings,
  warn/error `bridge_events`), returned by `report` as `stats` only when the
  hub sends `wantStats` — at most every 5 min, so the always-on display
  doesn't keep Neon busy.
- **Bridge events (`bridge_events`, since 2026-12-14) — the lines' hardware
  history in the activity feed.** One row per thing that happened, idempotent
  by `dedupe_key` (`lib/bridgeEvents.ts`, `recordBridgeEvents` = insert … on
  conflict do nothing). Writers: the bridge heartbeat (from
  `info.bluetooth.events`: `bt_drop` per drop+reconnect with its duration,
  `info` under 60 s / `warn` over; `bt_down` while still off Bluetooth after
  2 min; `bridge_started`), `/api/hub/v1/alert` (`hub_alert`), the 5-minute
  Bluetooth-line alerts in `cron/imessage-lines` (`line_alert`), and the
  nightly text check (`sms_sync`). `GET /api/app/v1/activity` puts them on the
  timeline as `bridge_<kind>` (brief `info` drops collapsed into one
  `bridge_bt_blips` item per line per day), lists the raw rows in
  `sections.bridgeEvents`, and flags a failed check or missing texts in
  `attention.textCheck`. Left out when `?agent=` is set.
- **Nightly text check (sms.db sync, since 2026-12-14).** MAP only sees texts
  while the phone is connected, so a text that arrives during a drop never
  reaches LeadFinder. At 03:00 the hub (`bridge/hub/lib/smssync.mjs`) makes an
  incremental local backup of each USB phone (`pymobiledevice3 backup2 backup
  --only sms`, into `~/.leadfinder-hub/backups/<udid>`; unencrypted, the
  phones' backup encryption is off), copies `sms.db` out of it
  (`HomeDomain/Library/SMS/sms.db`, file id `3d0d7e5f…`), reads the 1:1
  messages since `max(smsSyncSince = 2026-12-14, now − 7 d)` and POSTs them
  to `/api/hub/v1/sms-sync`. The server keeps only conversations with a known
  agent (non-agent texts are never stored), matches them to the line's
  `imessage_messages` (same handle and direction, same text within 6 h —
  MAP guids differ from the phone's), and records one `sms_sync` event with
  the still-missing texts and outbound texts the phone marks as failed
  (`error ≠ 0`). Newly missing texts (not already reported in the last 14
  days) push kind `sms-sync`; so does a failed check. It reports only — it
  never inserts the missing texts. Run one by hand from the hub dashboard
  ("Check texts") or `POST :8790/api/phones/<id>/sms-sync`.
- **Bridge** (`bridge/imessage/`, Node, no deps, LaunchAgent): runs as the
  line's macOS user, only calls out to `/api/bridge/v1/*` with the line's
  token (`imessage_lines.token_hash` = sha256; `lib/autoOutreach/bridgeAuth.ts`).
  `heartbeat` (60 s; refuses to send unless that user's only phone alias is
  the line's number), `next` (10 s; manual inbox texts first, then one cold
  text when pacing allows), `result`, `messages` (5 s; every new chat.db row,
  either direction). It tries iMessage first and falls back to SMS from the
  same number (Text Message Forwarding on the line's iPhone), checking the SMS
  really left from that number. Messages can upgrade the fallback to **RCS**
  for an Android recipient; RCS counts as the SMS family, so a delivered RCS
  row confirms the send instead of looking like a failure that pauses the line
  (2026-12-08). SMS confirmation re-polls until the rows have stayed
  complete, verified and error-free for 20 s (bridge 1.4.2, 2026-12-10):
  a relayed row can flip to error 4 seconds after it first shows clean when
  the forwarding iPhone fails the line's SIM and retries that part from its
  other line — the Mac's `destination_caller_id` always names the line, so
  the bridge cannot see that retry, only the error flip. A dual-SIM relay
  iPhone must therefore not be trusted for SMS fallback (2026-12-10: nine
  Portland part 2s went out from the personal number while booked as sent
  from 971); each line's relay iPhone must carry only that line (the
  Sacramento 12 Pro pattern). Since 2026-12-10 the 971 is on its own
  iPhone SE 2 (Red Pocket eSIM, Apple ID lukas@lukashahn.art); the 16e keeps
  only the personal 541 and must not forward SMS to pdx01. The phones are
  rows in the `phones` table (since 2026-12-13; see "Phone hub" below), and
  the Mac servers in `MAC_REGISTRY` (`lib/serverStatus/data.ts`) (MacBook Pro
  `macbook-server` 100.71.58.44 with the bridges; iMac `imac-server`
  100.113.63.78, nothing running yet as of 2026-12-11). Only a Mac running a
  bridge sends telemetry; the others show their Tailscale status from the
  peer list the MacBook reports. A phone's `controlUrl` adds a "Control phone" button
  there: a WebDriverAgent page (live screen, tap/swipe/type) served on the
  MacBook by the macOS user `phonectl` (root LaunchDaemon
  `com.leadfinder.phonectl`, `~/wda/control/run.sh`), Tailscale IP only. The
  SE 2 has one (http://100.71.58.44:8780; WebDriverAgent via TrollStore; USB
  only in practice — iOS 16 drops the Wi-Fi lockdown heartbeat). The 12 Pro
  (iOS 26) has http://100.71.58.44:8781: WebDriverAgent signed with Lukas's free
  Apple ID by `plumesign` (Plume Impactor CLI) plus `rcodesign` for the nested
  .xctest, launched through pymobiledevice3's no-root `--userspace` tunnel and
  re-signed every 6 days by `control/resign.sh` while on USB. Never run
  anything as `blackout`. An inbound RCS reply on a shared Apple ID can name the iPhone's
  other number in chat.db instead of the line's; the bridge accepts the whole
  thread when the line has ever texted that handle from its own number, so the
  reply reaches the inbox (2026-12-08).
- **Who gets a cold text** (`lib/autoOutreach/pick.ts`, `eligibility.ts`):
  the market's cold Photo → Video → Backup cards in board order, with a
  newly licensed agent every third slot. Never anyone already reached from
  any number with a text, call or in-person touch: not cold, an outbound
  interaction on any channel except email, an SMS `message_sends` row (by
  agent or by listing phone), any `imessage_outbox` row for the agent or
  number (any status, except a transport failure that never left — see below),
  any `imessage_messages` thread (inbound or delivered), a queued message, a
  non-cell line, Lukas's own numbers, or a teammate
  on the same number who fails any of these. **Email doesn't count**: nearly every agent
  got the cold-email run, and a first text after it is the next touch, not a
  repeat — the same rule as "Texted before" (`leadSection()`). Treating an
  email send (`message_sends.channel = 'email'`) or an email-stamped
  `last_contacted_at` as contact is what emptied Portland's queue on
  2026-12-08, when all 60 board leads had only the September email. Rechecked
  right before each send. Already-reached agents are removed **before** the
  list is cut to 60, so a snapshot can't fill up with people who can never be
  texted. The queue is saved on the line (`queue_snapshot`, rebuilt hourly —
  a board read is ~3 MB of Neon transfer).
  Text = the Send dialog's recommended template and rotated variant plus its
  second text (`getMessageOptions` / `getAgentLeadOptions`).
  **Retryable transport failures** (`lib/autoOutreach/retry.ts`): a failed
  auto_cold row is normally a permanent block, but one whose message never
  left — `not delivered (no iMessage; SMS off for this line)`, `not delivered
  (no iMessage, SMS forwarding off)` or `not delivered (sms code 4)` — is not
  contact, and the lead comes back once the line can send — but only after a
  24h cooldown (`RETRY_COOLDOWN_HOURS`), so one failing lead can't be claimed
  on every gap and pause the line. A bridge that can't read chat.db reports
  `chat.db unreadable`, a Mac-side failure (3 in a row pause), never an
  account mismatch.
  The account check reads the newest outbound chat.db row by date (not
  ROWID: iCloud-synced history gets high ROWIDs and once paused the 916). "SMS send not
  confirmed", "bridge timeout" and "already in Messages history" stay blocked,
  since the text may have gone. The bridge's Messages-history guard ignores
  undelivered outbound attempts for the same reason (`countMessagesWithPhone`).
  This recovered 10 Portland leads skipped while its SMS fallback was off
  (2026-12-08).
- **Recording** (`lib/autoOutreach/record.ts`): a confirmed send is booked
  like a manual one — listing contacted/outreach, `message_sends`, a
  confirmed outbound text interaction, `last_contacted_at`.
- **Outbox** (`imessage_outbox`): `kind` auto_cold | manual, `status`
  pending → sending → sent | failed (a `sending` row older than 10 min is
  failed as "bridge timeout", never resent; a transport failure that never
  reached the recipient is tried again — see "Retryable transport failures").
- **Messages / Inbox** (`imessage_messages`, `lib/imessageInbox.ts`): every
  message the Mac sees, keyed by Apple's guid, including ones Lukas types on
  the line's iPhone. An inbound one from an agent logs one inbound
  interaction per 10-minute burst, marks the latest send responded, moves its
  listing to replied, warms a cold agent (not in an approve/live auto-reply
  market — the flow owns the status there, see "Auto replies"). The generic
  "{name} replied" push (`notifyImessageReply`) is now dropped at the
  `lib/push.ts` choke point, which only lets the auto-reply scheduled/sending
  notices through. Messages older than 2 hours (a backfill) are
  stored but never logged or pushed. `/inbox` on the web: "Cold & declined
  agents" (threads with no reply, plus every thread whose agent is
  `declined`, since 2026-12-08) behind a row on top, then (since 2026-12-17)
  "Other chats" (`?other=1`: every conversation with no linked agent —
  friends, warm-up numbers, Lukas's own lines — by stored `messages.agent_id`,
  which stays out of both the main list and Cold), then conversations; every
  row carries the agent's relationship badge (no "Cold" chip inside the cold
  list); typing sends through
  the outbox (`queueManualText`). The thread header's **Screenshot** button
  (since 2026-12-17) asks the phone hub to capture the thread as it appears in
  Messages on the line's real iPhone: a `screenshot_requests` row
  (lib/threadScreenshot.ts) rides the next hub report poll (≤ 60 s), the hub
  drives WDA (unlock → Messages `sms:` deep link → session screenshot →
  Home; `bridge/hub/lib/screenshot.mjs`) and posts the PNG to
  `/api/hub/v1/screenshot-result`; the web polls and shows/downloads it
  (requests expire to failed after 10 min unanswered, images pruned at 7 d).
  A thread's header says which line it's on
  ("from your (916) 820-4640"); each automated text has "Sent automatically ·
  {template} · {variant}" above it (`ThreadBubble.sentBy`, from the outbox
  row the message links to). iPhone API: `GET /inbox`,
  `GET /inbox/thread?line=&h=`, `POST /inbox/send`, `POST /inbox/seen`.
  Auto-reply card (since 2026-12-09, same run as the web card, see "Auto
  replies"): `GET /inbox/auto-reply?line=&h=` (`{ run: null }` or the newest
  run when awaiting_approval/flagged/shadow, with `chosen.steps` rendered),
  `POST /inbox/auto-reply/approve` and `/dismiss` with `{ runId }`
  (`approveRun`/`dismissRun`); the iPhone shows it above the composer.
- **In-thread activity notes** (since 2026-12-08): `GET /inbox/thread` also
  returns `activities` — the agent's tracked portfolio visits
  (`portfolio_sessions.started_at`), the portfolio taps worth knowing
  (`save_contact` → "Saved your contact", `book_shoot` → "Opened the booking
  form"), and client-gallery events on bookings where they're the contact
  (`view`/`share_view` → "Opened gallery for {address}", downloads, invoice
  views, staging requests). The web inbox and the iPhone Messages tab merge
  them with the bubbles by time and draw each as a small centered note, the
  way iMessage shows its own system lines (`lib/threadActivity.ts`). Linked by
  the thread's agent (`portfolio_links.agent_id`,
  `bookings.contact_agent_id`), windowed to the loaded bubbles' span,
  link-preview fetches filtered out (`parseUserAgent`), and repeats of the
  same event within 30 minutes merged so a gallery reload doesn't flood the
  conversation.
- **Reply intents** (`lib/replyIntent.ts`, since 2026-12-08): every live
  inbound burst is still classified as email | yes | decline | complex for
  the auto-decline (rules fitted on 491 of Lukas's first replies;
  `exports/send-timing/reply-history.mts`). An address in a reply is saved as
  the agent's email when they have none on file and no other agent has it
  (`saveReplyEmail`, since 2026-12-08). A **decline from a cold/ignored
  agent** is recorded automatically like the app's Declined button
  (`markSendReply`, interaction "Auto-declined: …"); a warm agent's "no" is
  left to Lukas. The classifier no longer writes
  `imessage_messages.intent`/`intent_email` (2026-12-08) — the first reply
  automation has its own Gemini read in `reply_runs.read` (see "Auto
  replies"). `replyTools.quickActions` are the latest send's quick actions;
  `POST /inbox/quick-action {line, handle, presetId, email?}` sends an email
  one at once, or queues a text one through the line with its preset files
  and `after_send`, booked like the phone's composer once the bridge
  confirms it (`lib/inboxActions.ts`).
- **Web inbox reply tools**: the thread header's Quick actions (confirm
  dialog shows exactly what goes out; email prefills the reply's address,
  else the one on file), Declined pills, and tappable addresses in bubbles
  that open the email actions. Follow Up cards whose agent
  has a LeadFinder conversation link to `/inbox?line=&h=&draft=&feed=`
  instead of sms:; the draft's send is booked on ingest through
  `startPendingInteraction` + resolve with that feed (credits the feed,
  records a cold follow-up's send). Ingest logs one outbound interaction per
  outbox row and none for rows booked elsewhere (`after_send`, or
  `caller_records` — the iPhone compose sheet's caller books it).
- **iPhone compose routing**: `MessageComposer.present` (every text in the
  app) first asks `ConversationRouter.route(for:)`; a number already in a
  LeadFinder conversation gets `LeadFinderComposeSheet` (the thread, an
  editable draft, file chips, "from (916)…") which sends through
  `/inbox/send` with `callerRecords: true` and reports `.sent` to the caller
  like the Messages sheet; anything else opens the Messages sheet as before.
  Files are shrunk to ≤3 MB (`prepareAttachments`), else "Send from my iPhone
  instead". The thread has the bolt Quick actions button and Declined pills
  (`QuickActionSheets.swift`).
- **Compose routing**: `GET /inbox?phone=` → the line already talking to
  that number (`conversationRouteForPhone`), so the iPhone/web send it from
  that conversation instead of the phone. `POST /inbox/send` takes up to 3 MB
  of base64 files (`imessage_files`, deleted once the bridge reports back;
  the bridge fetches each once via `/api/bridge/v1/attachment`).
- **Navigation (outreach-first, since 2026-12-09; web and iPhone alike)**:
  five sections — **Inbox** (default landing; Follow up is its second
  segment/companion page), **Outreach** (web: /messaging + /auto-replies;
  iPhone: the per-market dashboard with Sent & templates a push away),
  **Agents** (portfolio links inside), **Jobs** (web: /booked and /schedule
  with a Booked|Schedule segment switch, `src/app/JobsSegments.tsx`; iPhone:
  the booked jobs list titled Jobs, with a Schedule button top-left that pushes the schedule) and **More**
  (markets, finances, Leads at `/`, settings; web mobile: `/more`). Web:
  iPhone Inbox tab (2026-12-09): one NavigationStack, inline title on both
  pages, the title is a menu (`toolbarTitleMenu`) switching Messages / Follow
  up (remembered in `@SceneStorage("inboxSegment")`), replacing the segmented
  pill. `openRoute` takes `any Hashable` (an `AnyHashable` route matched no
  destination: the Outreach market card opened a warning triangle).
  `src/app/nav-links.ts` holds `NAV_LINKS` (each with its `group`),
  `NAV_GROUPS` and `MOBILE_TABS`; the sidebar groups links by section and the
  bottom bar shows exactly the five tabs. `/` is still the Leads page, but
  signing in without a `next` (and an unauthenticated bare `/`) lands on
  `/inbox` (`src/proxy.ts`, `login/page.tsx`; `safeNextPath`'s own fallback
  in `src/lib/adminSession.ts` is `/inbox` too, so a POST with no `next` can't
  land on `/`); the PWA `start_url` is `/inbox`.
  iPhone: `App/AppTab.swift` (`AppTab` = inbox, outreach, agents, jobs, more;
  `-tab N` in that order). The iPhone Outreach dashboard: Markets
  (`GET /api/app/v1/dashboard`, `lib/marketPerformance.ts`: per market cold
  texts sent, reply rate over the last 100 initial-outreach texts at least
  12 h old, the same rate as it stood a week ago for the up/down note, and an
  automated line's today/cap/next-send status), Portfolio links activity, and
  To do. The classic dashboard (HomeView) was removed. A text's market is its
  listing's, else the agent's (same as the funnel).
- **iPhone app**: an automated market's Leads tab shows `AutoOutreachPanel`
  (same as the web); the Messages tab is the inbox (`InboxView` → Cold
  agents, conversations; `ConversationView` thread, tap the name for the
  agent sheet); the old sent-history/templates screen is behind its
  `doc.text` button. Stores: `AppState.inbox` / `AppState.autoOutreach`.
  The API's `other` list (non-agent chats, since 2026-12-17) is not shown in
  the app yet — those chats are web-only until an iOS folder is added.
- **New line**: `bridge/imessage/create-line-user.sh <user> "<name>"` (from
  Lukas's account: macOS user + Remote Login), then
  `setup-line-user.sh` inside that user walks through Messages sign-in,
  "Start new conversations from", Full Disk Access, and installs the bridge
  from `/Users/Shared/leadfinder-bridge/lines/<user>.json`. A line row with
  `market_key` null authenticates but drives no Leads tab until attached.
- **iPhone API**: `GET /auto-outreach?market=` (the panel: line, sentToday,
  cap, state, nextSendAt, nextWindowStart, queue; `line` null = not
  automated), `POST /auto-outreach/switch {lineId, on}`,
  `POST /auto-outreach/resume {lineId}`.
- **Leads tab**: a market with a line shows its automation panel (sent today
  / cap, next send countdown or next window, on/off switch, pause banner, the
  queue) instead of the sections (`AutoOutreachPanel`,
  `lib/autoOutreach/status.ts`). Since 2026-12-15 the **Newly licensed**
  section still shows under the panel (web `NewAgentsSection` in
  `src/app/page.tsx`; iPhone passes it as the panel's `footer`), so new agents
  can be texted by hand even while a line is off or paused (Portland's was).
- **Early stop** (since 2026-12-15, `lib/autoOutreach/health.ts` pure rules,
  `healthDb.ts` DB side): before each cold text the bridge's `next` route runs
  `checkLineHealth`. Expected replies so far today = Σ market baseline ×
  `replyLatencyCdf(age)` (median reply 9.5 min, 75% by 43 min, ~90% by 3 h);
  hold when expected ≥ 2 and Poisson P(≤ observed) < 0.05, or 0.15 on a
  **probe day** (the line's previous sending day had ≥ 20 texts and under
  half the baseline rate). Also holds on ≥ 5 declines that are ≥ 12% of
  texts and outnumber the other replies. Baseline = the market's cold
  initial_outreach SMS reply rate over 60 days (≥ 12 h old, before today;
  placed like `marketPerformance`), 0.15 under 60 texts, clamped 0.08–0.35,
  cached 6 h in memory (the panel only `peekBaselineRate`s, never loads).
  A hold sets `imessage_lines.held_until` (next day's window) and
  `held_reason`, pushes `outreach-held` once, and `coldSendDue` reports
  `cap_reached` with `nextAt` = `held_until`. It clears itself; **Keep
  sending** (`resumeHeldAction`, `POST /auto-outreach/keep-sending {lineId}`)
  clears it and sets `health_override_until` to local midnight so the check
  stays quiet that day. Status carries `held {reason, until}` and `health
  {observed, expected}`. A check error never blocks sending. Backtest:
  `scripts/early-stop-backtest.mts` (read-only; results in
  `exports/auto-outreach/early-stop-backtest.md`: caught Sacramento Dec 14
  after 32 and Dec 15 after 23; 1 hold in 74 manual days). The Outreach tab (`/messaging`) opens with the
  same panel for every market that has a line.
- Since 2026-12-07 the Leads page is cold agents only on every market:
  "Agents you know" is gone (web and the iPhone API's `known` is always
  empty); warm agents' listings are worked from the Follow Up feeds.

### Automations (since 2026-12-16)

Graph automations for follow-ups, on `/automations` (nav: Automations). Full
design: `docs/AUTOMATIONS.md`; code: `src/lib/automations/`. Each automation
(`automations` row) has immutable spec versions (`automation_versions`, JSON,
shown as YAML) and one `automation_runs` row per agent trip. A source finds
agents (`cold_follow_up`, `link_nudge`, `listing_news`), filter nodes branch on
facts, send nodes send **templates only** (by `system_key`, crediting a Follow
Up feed key), wait nodes pause. Hard rules, in code: only agents whose first
text was an automated `auto_cold` one, from that line; any inbound text ends
every active run for the agent (`replied`) and cancels its pending outbox rows
(`imessage_outbox.automation_run_id`); one active run per agent; send-time
guards (mode, declined/ignored, contact since, 3-day floor, line paused/window).
Modes `off | shadow | approve | live` per automation — **only Lukas changes
them** (page switch; no API). Approve parks each send for one tap on
`/automations` (push kind `automation`). Runs from `/api/cron/imessage-lines`
(enroll, expire approvals after 72 h, dispatch) and the bridge `next` poll
(dispatch). Sends are booked once at ingest: one outbound interaction with
`follow_up_feed` + one `message_sends` row (the last template). Manual Follow
Up feeds hide agents in an active run. Agents can edit specs through
`/api/automations/[key]` (`validate`, `simulate`, `versions` — app API auth),
or `scripts/automation-simulate.mts <key> [spec.yaml]`; seeds in
`scripts/automation-seed.mts` (cold-follow-up, link-nudge, congrats).

**Cold outreach and auto replies on the graph (since 2026-12-16).**
`automations.kind`: `follow_up` (above), `cold_outreach` (key
`cold-outreach`: per cold-queue lead the graph picks the template or skips
it, inside `claimNextCold`; facts from `lib/automations/coldQueue.ts`) and
`first_reply` (key `auto-replies`: the graph replaces `reply_rules` —
filters on the read's intent etc. route to `choose` nodes whose candidate
chains are template sends/waits/statuses; `lib/automations/firstReply.ts`,
called from `lib/autoReply/trigger.ts`). Everything else stays where it was:
queue/eligibility/pacing/recording for cold texts; read, stop/hostile/silent
decline/low confidence, render, AI pick, modes, dispatch, `reply_runs` and the
inbox card for replies. On/off stays `imessage_lines.auto_send` and
`markets.auto_reply_mode`. `automations.engine_active` = the graph decides
(false = legacy `pickRecommendedPreset` / `reply_rules`); any graph error
falls back to legacy for that lead/reply. Equivalence checks before flipping:
`scripts/automation-equivalence-cold.mts` (read-only, every queue entry) and
`scripts/automation-equivalence-reply.test.mts` (exhaustive). The agent API
cannot save versions of an engine-active cold/reply automation.
**Cold outreach v2 (2026-12-17, `exports/automations/cold-outreach-v2.json`):**
coming-soon listings are skipped (Lukas: not for now; they're decided again
once active) → same-office template → Near your shoots → New agent →
**Bad Photos** when photo `score` ≤ 5 **and** `dataFresh` → else Backup
Option (A–F; E/F added 2026-12-17, Near your shoots got E). The automated
runtime remaps the Bad Photos branch to Backup Option while Bad Photos is
off (since 2026-12-17; see Daily cold plan). Photos and score
are captured once, at `found_at`, and never refreshed, so the graph has
`dataAgeDays` (now − found_at), `pulledAfterListedDays` (found_at −
listed_at) and `dataFresh` = pulled ≤ 1 day ago or ≥ 5 days after going
live (`photoFreshness` in `lib/automations/coldQueue.ts`). Unscored → Backup.
v1's Known agent and Texted-before branches were removed: the cold queue
never holds those leads. `reply_rules`
and the `/auto-replies` rule editor are legacy once `auto-replies` is active.

### Auto replies (since 2026-12-08)

The first reply to a cold text can be answered automatically, but **only with
templates**: Gemini reads the reply and later picks one of the already-rendered
candidate replies; it never writes message text. Mode is per market
(`markets.auto_reply_mode`): `off`, `shadow` (record only), `approve` (one tap
in the inbox), or `live`. Nothing flips a market's mode except Lukas.

- **Trigger / pipeline** (`lib/autoReply/trigger.ts`, called from the bridge
  ingest in `lib/imessageInbox.ts`): only a first reply burst on an automated
  line, only where we sent a cold text (`auto_cold` outbox or an SMS
  `message_sends` row), only for a still cold/ignored agent, and only when the
  line's market mode isn't `off`. Each run is one `reply_runs` row. A new
  inbound while a run is `awaiting_approval` or `scheduled` cancels it
  (`cancelled`) and re-evaluates over the whole exchange, so the reply can't
  answer a message the agent already replaced.
- **Read** (`lib/autoReply/read.ts`): one Gemini 3.5 Flash call returns
  `{ intent, confidence 0-1, stop, hostile, email, contactName, contactPhone }`
  using the fixed intent list in `lib/autoReply/intents.ts`. `USE_MOCK_GEMINI`
  returns a deliberately low-confidence mock, so a dev run flags instead of
  sending.
- **Stop / hostile / not-interested-with-stop** (`lib/autoReply/stop.ts`):
  never answered. The agent and latest send are marked exactly like the
  inbox's existing auto-decline (`autoDeclineInboundReply` in
  `lib/imessageInbox.ts`) and the run is `do_not_contact` — no push (only the
  auto-reply scheduled/sending notices reach devices now).
  Since 2026-12-14 a confident plain no (`has_photographer_no`,
  `not_interested`, read confidence ≥ 0.7; `isSilentDecline`) takes the same
  path: declined, no "thanks anyway" text (Lukas: it wastes a text). The old
  "Has a photographer / not interested → thanks" rule is disabled. An unsure
  no is still flagged for Lukas.
- **Rules** (`lib/autoReply/rules.ts`): enabled `reply_rules` with
  `flow_step = 'first_reply'`, walked by `position`. Conditions cover intent,
  market, line, the cold preset/variant, big brokerage
  (`lib/bigBrokerages.ts` + `lib/agentBrokerage.ts`), an active listing, a new
  agent, portfolio link, agent email, an address in the message, weekday and
  local minute in the line's time zone, and how fast the reply came. Matching
  rules add candidates; `handoff` sends the run to Lukas; `stopAfter` ends the
  walk.
- **Render** (`lib/autoReply/renderDb.ts`): every candidate step goes through
  the strict template engine and the quick actions' variant rotation; text
  steps may use `{{portfolioLink}}` (the agent's newest existing page, or the
  `PORTFOLIO_LINK_PLACEHOLDER` sentinel when they have none — dispatch
  creates the page on send and swaps the URL in), and an email step needs an address (from the reply, else the
  agent's) or it is dropped. Any render error drops that whole candidate. A
  `wait` step (`{ type: "wait", minutes }`) has no text and is carried through
  as-is; it never counts as the candidate's message step.
- **Pick** (`lib/autoReply/pick.ts`): a second Gemini call sees the exchange
  and every surviving candidate's full text, with waits shown as
  `[waits 10 minutes]` so it can judge the flow, and returns
  `{ choice, natural, reason }` — an index or null, never text. No matching
  rule, no surviving candidate, a handoff, a read under 0.7 confidence, or no
  natural choice flags the run (inbox dot + needs-attention push).
- **Modes** (`lib/autoReply/modes.ts`): `shadow` records what would have gone
  out; `approve` waits as `awaiting_approval`; `live`/`approve` schedule 1-4
  minutes out (random), moved into the line's
  `send_days`/`send_start_minute`/`send_end_minute`/`time_zone` window when
  outside it. Queueing a run pushes "Auto-reply scheduled" with the first line
  and how soon it sends, so Lukas can open the inbox and cancel inside that
  delay; the first segment going out pushes "Auto-reply sending".
  `approveRun`/`dismissRun` in `lib/autoReply/actions.ts` are the
  server actions; approving starts the flow at step 0. A wait step uses
  `scheduleWait`: its minutes ±20% jitter, then the same window clamp.
- **Dispatcher** (`lib/autoReply/dispatch.ts`): hooked into the bridge's
  `/api/bridge/v1/next` poll and `/api/cron/imessage-lines` (every 5 min).
  Before sending it re-checks the run is still `scheduled`, the market is
  still live/approve, the agent isn't declined, and no newer inbound arrived.
  Text steps become `imessage_outbox` rows through the inbox quick-action
  path (`sendThreadQuickAction`), email steps use its existing email send, and
  a `set_status` step changes the agent. `message_sends`/`agent_interactions`
  are recorded exactly as a manual quick action. Steps run in order from
  `reply_runs.next_step` until the next `wait`: the wait stores the cursor
  past itself, keeps status `scheduled`, sets `scheduled_for` via
  `scheduleWait`, and keeps the accumulated `outbox_ids`; the resumed pass
  repeats the newer-inbound check (a text during a wait cancels the rest) and
  continues at the cursor. No wait left → `sent`.
- **Old suggester removed**: the intent suggestion card and its API fields
  (`replyTools.suggestion`, `InboxConversations.lastInboundIntent`) are gone
  from the web inbox and iOS. Quick actions, tappable email addresses, the
  Declined pills and auto-decline stay. `imessage_messages.intent`/
  `intent_email` remain in the schema but are no longer written (nothing
  reads them).
- **Auto replies page** (`/auto-replies`, nav link after Messaging): per-market
  mode switch (approve/live ask for confirmation; `setMarketAutoReplyMode`),
  the ordered rules list (up/down reorder saves positions 10, 20, …; enable
  toggle; create/edit dialog with every condition, candidates of ordered
  text/email/status/wait steps from non-archived templates, handoff, stop
  after, notes), and the last 50 `reply_runs` with a detail sheet (exchange,
  every candidate's rendered text, the chosen one). A wait step is a minutes
  input and summarizes as "wait 10 min". Writes: `src/app/auto-replies/actions.ts`
  (zod-validated); reads: `src/app/auto-replies/data.ts`.
- **Inbox card**: above the composer, the open thread's newest run shows as
  Approve/Dismiss (`awaiting_approval`, calling `approveRun`/`dismissRun`),
  "Needs you: <reason>" (`flagged`, with Dismiss), or a muted "Would have
  sent" note (`shadow`). Rendered steps show waits as "Waits 10 min" (web and
  iOS).

- **Who sets the status (2026-12-09).** In an `approve`/`live` market ingest
  no longer warms or auto-declines a cold/ignored agent's reply; the chosen
  flow's `set_status` steps do (live rules: "not interested" → thanks then
  declined; office handles it, samples email, portfolio link → warm, set
  before any wait). Fallback warm (`warmIfStillCold`, only while still
  cold/ignored): no run, flagged, shadow, failed, dismissed, cancelled because
  the agent texted again, or sent with no `set_status` step. STOP/hostile keeps
  stop.ts's decline. `off`/`shadow` markets keep the old ingest behavior.
- **Needs attention.** The inbox dot / unread count is still `seen_at IS NULL`
  on inbound, but automation now marks a burst it fully handled as seen
  (a live run scheduled/sent, approved and sent, or do-not-contact in
  approve/live), so those never show a dot. Everything else stays unseen:
  flagged, awaiting approval, shadow, no run (automation off, not the first
  reply, any reply after the flow), interrupted. **Pushes (2026-12-09):** only
  four kinds reach a device, all dropped at the `broadcast()` choke point
  in `lib/push.ts` otherwise — plus "saved your contact" when an agent
  saves his contact from a portfolio page for the first time. Those four are
  "Auto-reply scheduled" the instant a
  live/approved run is queued, "Auto-reply sending" when its first segment
  goes out, and **needs-attention**: a flagged run (the engine doesn't know
  what to do, incl. evaluation failures) and any reply automation didn't
  handle (shadow, no run, a text after the flow finished — the generic
  "{name} replied" via `pushReplyIfUnseen`/immediate ingest push, now
  kind-tagged needs-attention). Awaiting-approval alone doesn't push, and
  texts from declined agents never push at all (dot only).
- **Interrupted flows.** Text steps go out as one outbox row per step with
  `reply_run_id`. Any inbound from the agent cancels the run's still-pending
  rows and the run ("Interrupted: the agent texted while the reply was going
  out"); a job already on the bridge stops between texts (bridge 1.3.0).
- **Pick prompt** (2026-12-09): natural/human first; answer the agent's last
  message; for samples/pricing/"sure" only a candidate that actually sends
  them; when in doubt return null. Also returns `agent_wants`, stored in
  `ai_reason` as "They want: …".
- **Render fix** (2026-12-09): `renderDb` compared a template's channel
  (`sms`) with the step type (`text`), so every text candidate was dropped and
  every run flagged before this date.
- **Replay check**: `npx tsx --env-file=.env.local scripts/auto-reply-eval.mts
  --limit 40 [--pick] [--market key]` replays real first replies through the
  read, the rules and (with `--pick`) the render + pick, read-only, into
  `exports/briefs/templates-2026-12-09/eval.md`. 2026-12-09 run: 36 replies,
  every send/abort judged right (e.g. "I won't click on links" and "email them
  to me" refused the portfolio-link text; questions handed off).

### Bookings (jobs)

`bookings`: `listing_id` (when linked, the listing's address wins over the
booking's own), `contact_agent_id`, `job_date`, `date_tentative`,
`lockbox_code`, `notes`, line items in `booking_line_items` (`description`,
`amount` in whole dollars, negative for a deduction; the total is their sum), `dropbox_folder_link`,
`dropbox_upload_link` / `dropbox_upload_path` / `upload_token` (a shooter's raw-file folder and upload page), `media_share_link` / `media_share_link_at` (a Dropbox/Drive link a shooter pasted instead; the copy is tracked in `media_imports` / `media_import_files`), `gallery_token`, (the gallery folder's videos go to YouTube: `youtube_uploads`, see **YouTube auto-upload**),
`invoice_number`, `square_invoice_id` / `square_invoice_url`,
`paid_at`, and the hours columns.

Invoices: the first open of `/api/bookings/[id]/invoice` ("Create invoice")
assigns `invoice_number` (`src/lib/invoice.ts`) and makes its Square copy
(`src/lib/squareInvoice.ts`): same number, line items (deductions become order-level fixed discounts,
since Square rejects negative prices), plus an "Online payment processing
fee" line (`onlinePaymentFeeCents`: Square's 3.3% + 30¢ grossed up so Lukas
nets the full total; only on the Square copy, the printable invoice and
cash/check stay at the plain total), and note, the property
address as its title, delivered `SHARE_MANUALLY` so Square never emails or
texts the client. Its `public_url` is the invoice's and gallery's "Pay
Online". `square_invoice_sync` fingerprints what it was made from; when the
line items, note, address or agent change, the next sync (opening the invoice,
"Copy pay link", or editing the booking) cancels it and makes a new one, so
only the current total can be paid. A number Square already holds gets a
`-2`, `-3`… suffix. No Square copy is made for a completed job's invoice.
Deleting the invoice cancels its Square copy. `paid_at` is set by
`/api/webhooks/square` (`invoice.payment_made`, needs
`SQUARE_WEBHOOK_SIGNATURE_KEY`) or when a sync finds it paid, or by a Titus
pay-at-close payment (see **Titus pay at close**); `paid_via` records which
(`square`, `titus`, `manual`). Each agent is
their own Square customer (`reference_id` `agent:<id>`); with no email on file
Lukas's own stands in, so the receipt comes to him.

Lifecycle: `bookings.stage`, one state at a time (`src/lib/bookingStages.ts`),
and the Booked page sections (`groupBookings` in `src/app/booked/data.ts`):

| Stage | Meaning | Moves on by |
|---|---|---|
| `tentative` | said yes, day not settled | "Confirm date" (or unticking date-tentative) |
| `scheduled` | day set, not shot | "Mark shot" |
| `editing` | shot, photos not delivered | creating the client gallery link (web or Flambient), or "Mark invoice sent" |
| `invoice_sent` | gallery + invoice out, waiting for payment | Square payment (webhook/sync), a Titus pay-at-close checkout `succeeded` (verified webhook/API read), or "Mark paid" (cash/check/$0; asks the job's hours) |
| `completed` | **paid** — never completed while unpaid | — |

"Reopen" steps back one stage. Only `src/lib/bookingStage.ts` writes `stage`
(`setBookingStage`, `advanceBookingTo`, `reopenBookingStage`,
`applyDateTentative`); it stamps/clears `shot_at`, `invoice_sent_at`,
`completed_at`, `paid_at` and `date_tentative` to match, so those still read
correctly but must not be written directly. MCP: `update_booking` takes
`stage`; `complete_booking` = mark paid. Phone API: `PATCH bookings/[id]`
takes `stage`; GET buckets add `scheduled`. The Booked page shows revenue
(line-item totals), not profit; profit lives in the booking's Time & money
and on Finances.

Client gallery: `gallery.lukashahn.media/<gallery_token>` (old links on gallery.lukashahn.art still work), photos served live
from Dropbox. `gallery_views` logs `view`, `download_all`, `download_video`,
`invoice_view`, and `staging_request` (only when `staging_requests_enabled`
is on for that booking).

Share link: `share_token` is a second link to the same gallery for people who
aren't the client (showing a listing off), made on first use by **Copy share
link** in the booking dialog (`getOrAssignShareToken`; phone:
`POST /api/app/v1/bookings/[id]/share-link`, and `shareUrl` on a booking). It
shows no invoice, payment, staging or greeting, puts the first photo as a hero,
and logs `share_view` instead of `view`. `byGalleryToken()` (`src/lib/galleryToken.ts`)
resolves either token.

`hide_pay_online` (booking dialog: **Hide pay online**) leaves the Pay online button off
the gallery and the invoice; "Paid, thank you!" still shows once paid.

Adding `?hideName` (any value) to the client's own gallery link swaps the greeting's
first name for "Hi there!"; everything else stays the same.

Flambient (the Mac photo app) makes galleries with `POST /api/app/v1/bookings/[id]/gallery`
`{ dropboxFolderLink, replace? }` → `{ url }`: sets the folder link and assigns the gallery token,
sends nothing. A different folder already on the booking answers 409 `{ existing }` unless `replace`.
The folder must be in the same Dropbox account as `DROPBOX_REFRESH_TOKEN` (thumbnails load by path).

Shooters (subcontracted photographers for the shooter markets: Chris and
Elijah in Portland, Jenny Bocko and backup Emily Castleberry on the Coast;
Christian was dropped 2026-11-19; where each is based, their role and rates are
on the `shooters` row, see Markets; Lukas still edits): `shooters` (`name` unique, `phone`, `email`, `notes`, plus the market columns) and on the
booking `shooter_id`, `shooter_pay` (whole dollars) and `shooter_expense_id`.
The shooter's `phone` is entered in the booking dialog's shooter form (the
MCP/phone callers only send name + pay, which leave it alone).
Paid = `shooter_expense_id` set: **Paid <name>** (`setShooterPaid` in
`src/lib/shooters.ts`; MCP `mark_shooter_paid`; phone `POST
bookings/[id]/shooter-paid`) logs the pay as a `contract_labor`
(Subcontractors) expense on the job, so it comes off the job's profit and off
Profit First's real revenue; unpaying deletes that expense. Set the shooter
with `shooterName` / `shooterPay` on create/update (web dialog, MCP, phone
PATCH). `loadShooterSummary()` (Finances card; phone `GET finances/shooters`)
lists pay owed on shot jobs and each shooter's year total, flagged at the
1099-NEC threshold.

Upload page (2026-11-21): the first time a shooter is put on a booking
(`setBookingShooter`), it gets `bookings.upload_token` and the shooter's link
is `gallery.lukashahn.media/upload/<upload_token>` (`src/app/upload/[token]`,
gallery styling, public, token = access). Files go straight into the job's
Dropbox folder `<DROPBOX_JOBS_ROOT>/<address>/1 Shooter Upload` (default
`/Subcontracted Jobs`; made right after assigning, in `after()`, the job
folder autorenamed " (1)" for a reshoot; the "1 Shooter Upload" path is in
`bookings.dropbox_upload_path`), so editing starts from Dropbox as before.
`dropbox_upload_link` is now just a view link to that folder (Flambient
import); older jobs' editor links are resolved back to their legacy
`/Media Uploads` folder, which stays where it is. The app API's booking JSON
carries `dropboxUploadPath` and `dropboxJobFolderPath` (the parent when the
path ends in `1 Shooter Upload`, else null) so Flambient can reuse the job
folder for `2 To Editor` / `3 From Editor`.
The old "anyone can edit" Dropbox links made shooters sign in to Dropbox.
Engine (`uploadEngine.ts`): files ≤150 MB upload browser → Dropbox through
temporary upload links (`POST /api/upload/[token]` `action: links`), 6 at a
time; bigger ones as a Dropbox concurrent upload session in 4 MiB chunks
(4 at once per file, 2 big files at once) via `/api/upload/[token]/large`.
The page's folder listing (`uploadFolderListing`) lists the stored folder
straight away and only re-makes it when that fails, so uploads start sooner.
Retries with backoff, pauses while offline,
aborts a transfer with no progress for 60 s, keeps the screen awake, and
skips files already in the folder with the same path and size (so reopening
the link resumes). Nothing is ever overwritten (`add` + autorename).
Tracking: `upload_batches` (one run: files/bytes total, done, failed,
skipped, `last_activity_at`, `finished_at`) and `upload_events` (`view`,
`start`, `finish`, `file_failed`, `link`). Push to Lukas on a batch's start
("Chris started uploading 212 files (9.8 GB)") and finish (or "finished with
errors"); more files added within 15 min of finishing reopen the same batch.
A shooter whose raw files are already in Dropbox or Google Drive can paste
that share link above the dropzone (after an "OR" divider) instead of
uploading: `parseMediaShareLink` only accepts http(s) links on Dropbox or
`drive.google.com` / `docs.google.com`, the latest wins in `media_share_link`
with `media_share_link_at`, and it's logged as a `link` upload event.
It is not just a saved link: `startMediaShareImport` (`src/lib/mediaImport.ts`)
lists the source (`listSharedLinkFiles` walks Dropbox subfolders;
`src/lib/googleDrive.ts` reads Drive's public `embeddedfolderview` pages),
skips files already in the job's `1 Shooter Upload` folder by path/size,
records the rest in `media_imports` / `media_import_files`, and starts a normal
`upload_batches` row so the booking dialog shows "Uploading — x/y files".
The copy runs in the request's `after()` and continues in
`/api/cron/media-imports` (every minute, `vercel.json`, up to 3 imports side
by side). One run owns an import at a time (status/`last_activity_at` claim,
refreshed by a 15 s heartbeat; a run that ends with files left sets it back
to `queued` so the next cron minute picks it straight up). Inside a run six
lanes copy files at once, each claiming one with `FOR UPDATE SKIP LOCKED`.
Google Drive files and Dropbox single-file links first try the cheap path: a
one-byte probe checks the source really returns file bytes, then
`files/save_url` makes **Dropbox fetch the URL itself**, so those bytes never
pass through Vercel (up to 20 jobs in flight per import; past that, lanes
stream instead so both paths stay busy). The job id lives in
`media_import_files.dropbox_job_id` (`job_started_at` when submitted; a job
still running after 30 min is abandoned and streamed), and a poller settles
finished jobs every 3 s during the run. Anything without a direct per-file
URL (notably a Dropbox *folder* link), or whose `save_url` job fails, streams
source → this app → a Dropbox upload session in 8 MiB chunks. After every
chunk the file's `upload_session_id` / `uploaded_bytes` are saved, so a run
that hits its deadline (or dies) mid-file resumes there with a Range request
(both Drive and Dropbox honour it) instead of starting a multi-GB video over;
a source silent for 90 s is dropped and retried. A file gets 3 tries (a
deadline hand-off doesn't count), then counts as failed; subfolders are
preserved, and nothing is overwritten (`add` + autorename; `save_url`
auto-renames conflicts too). Links are capped at 5,000 files.
Private/password-protected links fail on the shooter's page with a "make sure
it's Anyone with the link" message.
The booking dialog shows the upload batch state live
(`getBookingUploadStatus`: not opened / opened / uploading / stalled = no
progress for 10 min / finished), an Open in Dropbox link, and "Sent a Google
Drive link … · Open Drive link" when a share link is on file. **Copy upload
link** / **Text upload link** give the page link (`getOrCreateBookingUploadLink`,
`src/lib/mediaUploads.ts`); clearing the shooter keeps the token and folder.

Dropbox calls go through `withDropboxRetry` (`src/lib/dropbox.ts`): 429 (with
Retry-After), 5xx and network errors retry, so a big gallery's burst of
thumbnail calls no longer shows broken photos.

Booking page (2026-12-06, moved onto the agent dashboard 2026-12-29): agents
book online instead of texting. It lives at `/a/book` (public,
`src/app/a/book`, served on `gallery.lukashahn.media`) and `/a/<token>/book`
(inside an agent's dashboard, "Book a shoot" in its sidebar). The old `/book`
308-redirects to `/a/book` keeping the query (`?p=<agent page slug>` prices and
prefills from that agent page, `?a=<area slug>` from an area page), so agent
and area page links keep working; `lukashahn.media/book` redirects there too
(main site `next.config.ts`, `lib/dashboard.ts`). An agent signed in by text
who opens `/a/book` or `/a/login` is sent to their own dashboard (proxy).
The page is a five-step carousel (`src/app/a/BookingFlow.tsx`): address →
package → add-ons → day + time of day → name/phone/email. The address step
fetches `GET /api/book/menu?address=&p=&a=&t=` (public), which builds the
market's menu (`buildBookingMenu` in `src/lib/bookingMenu.ts`, client-safe):
packages = Photos + that market's `markets.pricing_menu` packages, add-ons =
the pre-checked free **social kit**, every offered service (drone, floor plan,
Zillow 3D tour, listing reel, social walkthrough, walkthrough film), twilight
and virtual staging (per image) and **printed flyers** (the agent picks a run
of 100, 150, 200, 250 or 300, priced live: `flyerTiers`), each with a one-line
note (`ADD_ON_NOTES`, from `SERVICE_NOTES`), drone marked Popular. On a
package the flow shows only the add-ons it doesn't include
(`addOnsForPackage`) at their price on that package (`addOnPriceFor`: drone
+$99 on the Social Package). See **Packages and add-ons** for the ladder and
pricing rules. `menu.addOns` is the
one list of add-ons: the carousel, its upsell and the booking page's Add-ons
(`postBookingAddOns`) all read it, so they can't drift apart (2026-12-29:
Sacramento showed no social anything and the booking page offered a social
video and flyers the flow hadn't). Nothing
is hardcoded: prices are `resolveBookingPricing()` in
`src/lib/bookingRequests.ts`: the `?p=` agent page's prices, else the
typed address's city market (`pageFacts`), else the signed-in/dashboard
agent's market (`agentMarketPricing`), else the area page/default. Submit
prices from the same function, so the live price bar (`quoteBooking`: the
cheapest legal combination, same as the server) always equals what's charged.
`upsellFor` offers one package that covers everything picked: an upgrade for
at most +$150, or the same and more for less; never +$0. Calendar:
multi-select (tap to toggle a few days that work), today to +59 days, or
"Flexible"; time of day = `PREFERRED_TIMES` (Morning 8 to
11, Midday 11 to 2, Afternoon 2 to 5, Any time). Copy speaks as the business:
"We'll reach out to confirm the booking." Design inputs come after booking,
not in this flow. Save contact stays an agent page's one call to action
(Lukas, 2026-12-06): Book is a quiet secondary link there (`bookHref` in
`AgentPageView`, tracked as `book_shoot`); don't add Book buttons to an agent
page's pricing or closing sections. Area pages and the main site lead with
**Book a shoot**; the main site's secondary is **View your bookings**
(`/a/login`, replaced Save contact 2026-12-29).

Submit = `POST /api/book` (`packageKey`, `addOns`, `flyerQuantity`, `dates`
(several; a single `date` still works), `preferredTime`,
`email`, optional `t` = dashboard token; the old `services`/`dates` body still
works) → `submitBookingRequest`. The agent: the dashboard token's or the
signed-in cookie's agent wins; else whoever owns the typed phone, else the
link's agent, else `resolveAgentId` (phone, then a unique name, else it
**creates the agent** from the typed name and phone). A typed email is saved
on an agent without one. Every agent who books gets a dashboard
(`getOrCreateAgentDashboard`) so they can sign in by text later. The booking
is always **tentative** (`initialStage(true)`, `job_date` = the picked day at
the earliest picked day at the time of day's start hour Pacific, 10:00 for
Any time); never confirmed or paid automatically. Notes: "Booked online|from
dashboard <date>: <package> + <add-ons>. Preferred days: Tue Jan 6, Wed Jan 7
· Morning (8 to 11)." Line items from the quote (flyers as "Printed flyers
(250)" at that run's price). After a booking inside the dashboard the
flow calls `router.refresh()`: the dashboard layout (sidebar) is a persistent
server layout that a fetch POST doesn't re-render, which is why the sidebar
said "No listings yet" right after booking. It links an existing listing only on
an exact unbooked address match, logs an inbound interaction, bumps the
relationship to booked, credits the send, pushes Lukas "<name> booked a
shoot", and stores the request in `booking_requests` (`package_key`,
`add_ons`, `flyer_quantity`, `preferred_time`, `email`, `services`, `preferred_dates`, the
address as typed, `portfolio_link_id` / `area_slug`). Lukas then matches the
day to a shooter and **Confirm date**. The social kit is never a line item
(it's free): it shows in the notes ("Social kit (free)") and
`booking_requests.add_ons` (`socialKit`); an unchecked kit isn't there. `website` in the body is a honeypot.

Agent dashboard (`src/app/a/[token]`, `src/lib/agentDashboard.ts`,
`agent_dashboards`): an agent's bookings and galleries. Two ways in: the
per-agent link `/a/<token>` (the token is the credential), or **text sign-in**
at `/a/login` ("View your bookings" on the main site's header and booking
section). Sign-in: `POST /api/a/login/start {phone}` →
`startAgentLogin` (`src/lib/agentLogin.ts`): rate limits per number (3 per
15 min, 8 per day) and per IP (10 per hour), stores an `agent_login_codes`
row (expires in 10 min), and sends a code through **Twilio Verify** only if
the number is an agent on file; the answer is the same either way (no
revealing who's on file). `POST /api/a/login/verify {phone, code}` checks it
(5 tries per code), creates the dashboard if missing, and sets the `hm_agent`
cookie (`src/lib/agentSession.ts`: HMAC-signed agent id, httpOnly, 90 days,
key from `AGENT_SESSION_SECRET` or `SESSION_SECRET`). `POST /api/a/logout`
clears it ("Sign out" in the sidebar). Env: `TWILIO_VERIFY_SERVICE_SID` plus
the API key pair (`TWILIO_API_KEY_SID`/`SECRET`) or account SID + auth token;
without them `/api/a/login/start` answers 503 "Text sign-in isn't set up yet"
and nothing is sent. Tests: `npx tsx --test scripts/test-agent-login.mts`.

A booking's page (`/a/<token>/<bookingId>`): **Add-ons** are
`postBookingAddOns(menu, booked, shot)` over the same menu the carousel
builds for that address (`resolveBookingPricing` + `buildBookingMenu`), minus
what the booking already has (its `booking_requests` package + add-ons, else
read from its line items; an old saved `socialVideo` key reads as `reel`).
Before the shoot that's the carousel's list; once shot only what's made from
the photos: social kit, listing reel, twilight, staging, flyers
(`AFTER_SHOOT_ADD_ONS`). The social kit shows under "Included" with the
flow's exact wording only when the booking has it (`socialKit` in its
request's add-ons, or a booking from before 2026-12-29 / without a request);
an agent who unchecked it gets it offered back as a free add-on. `POST
/api/a/<token>/addons {bookingId, key, quantity?}` accepts only an offered
key (`normalizeAddOnKey`), prices it like the flow (`addOnPriceFor` on the
booked package), adds "<name> (add-on)" to an unpaid booking's line items
once, records a listing reel / flyers as a draft `booking_media` request
(`video` / `flyer`), and pushes Lukas. The social kit adds no line item; it's
appended to the request's `add_ons`. **Photo countdown**
(`DeliveryCountdown`, `src/lib/photoDelivery.ts`): photos are due by 10:00
Pacific the day after the shoot (`photoDeadline`). States: requested (a
tentative day: "You asked for <the days they picked>. We'll confirm"), upcoming (shoot day + due time), editing (a
bar filling from shoot to deadline with time left), late (past 10:00 and not
delivered: neutral "final touches", never a negative countdown), delivered
(gallery has photos). Tests: `npx tsx --test scripts/test-photo-delivery.mts`.

#### Booking media: where every file lives (audit 2026-12-30)

One booking's media is spread over four stores. Nothing ties them together
except the booking id (and, for Dropbox, the shared link on the booking).

| Media | Where the bytes are | How the booking points at it | Shown on |
|---|---|---|---|
| Delivered photos | Dropbox folder behind `bookings.dropbox_folder_link` (a shared-folder **link**, no path or folder id stored) | that link + `gallery_token` (gallery live once set) | client gallery, share view, agent dashboard, listing cards (`highlight_photos`) — listed live, cached 60 s (`listGalleryMedia`) |
| Delivered videos (walkthrough film, social cut, drone) | same folder, top level, any of `.mp4 .mov .m4v .webm` | same | gallery (player + download), dashboard Video tab; YouTube copies in `youtube_uploads` |
| Raw shooter files | `<DROPBOX_JOBS_ROOT>/<address>/1 Shooter Upload` (`dropbox_upload_path`); legacy `/Media Uploads/<address>`; pasted Drive/Dropbox links copied in via `media_imports` | `dropbox_upload_path`, `upload_token`, `media_share_link` | booking dialog upload status only |
| Social kit | Vercel Blob `kits/<bookingId>/<mediaId>/…` (source); a copy in `<gallery folder>/Social/` made by `scripts/sync-kit-dropbox.mts` | `booking_media` kind `social_kit` | dashboard Social tab; the Dropbox copy only through the gallery zip |
| Reels / films / flyers made outside Dropbox | Vercel Blob URLs | `booking_media` kind `reel` / `video` (`data.url`) / `flyer` (`data.files`), `approved` to show | dashboard only |
| Thumbnails | none stored: Dropbox thumbnails on demand (`/api/gallery/<token>/thumbnail`) | — | everywhere |
| YouTube links | YouTube | `youtube_uploads` (since 2026-12-30; before that only pasted into texts by hand) | dashboard + gallery "Link for MLS" |

Findings (severity; none block YouTube upload, which keys on the Dropbox file id):

1. **Folder roots drifted (low).** Aug–Oct galleries are top-level nicknamed
   folders (`/Wingfoot`, `/SouthBank`, `/Arline Way`); Nov on they're
   `/Real Estate Galleries/<name>`, where names drift too (`122 Lebleu`, `55th
   St`, `Umpqua`, a client's name, three `test` folders). The app never reads
   the path, only the link, so this only hurts humans. Follow-up: store the
   folder id/path next to the link when it's set.
2. **Old gallery links are public *edit* links (medium).** At least the Aug/Sept
   ones (`/Wingfoot`, `/SouthBank`) are `access_level: edit`, audience public;
   newer ones are view-only. Anyone holding the raw Dropbox link could change
   delivered files. Follow-up: re-share them view-only and update the column.
3. **Video naming has no convention (low).** `Video.mov`, `video.mp4`,
   `Timeline 1.mp4`, `Social.mov`, `Full Length.mov`. Horizontal and vertical
   cuts are only told apart by name, so YouTube titles say "Social Video" only
   when the name has social/reel/short/vertical/story ("Drone Video" for
   drone/aerial), else "Video Tour". Follow-up: export as `Video Tour.mov` /
   `Social Reel.mov`.
4. **Videos outside any booking (low).** `/Arline Way/Timeline 1.mp4`,
   `/Summit Sky/Social.mov`, `/Southview/*.mov` (another account's shared
   namespace) and `/Trucks` aren't any booking's gallery, so nothing tracks them.
5. **Two video systems on the dashboard (medium).** The Video tab merges
   Dropbox gallery videos with approved `booking_media` reel/video Blob URLs;
   the client gallery shows only the Dropbox ones. And `booking_media` kind
   `video` doubles as an **add-on request** (a draft with `{label, price,
   requested}` and no url, written by `/api/a/<token>/addons` for a *listing
   reel*), while the schema comment says requests/reels are `reel`. Follow-up:
   record reel requests as `reel` (or in `booking_requests`), and deliver all
   finished video through the gallery folder so one place feeds both views.
6. **Social kit lives twice (low).** Blob is the source; the Dropbox `Social/`
   copy is synced by hand and goes stale after an agent edits a post.
7. **Completed jobs with no media record (low).** 425 W Maple St, 321 Arcadia
   Dr, 535 Oak Terrace: paid, no gallery folder (delivered outside the app).
8. **No delivery email exists.** Delivery is "Copy gallery link" (texted by
   Lukas), which also moves the booking to `invoice_sent`. So the YouTube link
   reaches agents through the gallery page and the dashboard, not an email.
9. **Dropbox secrets are Vercel-sensitive:** `DROPBOX_*` don't come down with
   `vercel env pull`, so nothing Dropbox runs locally; use the production
   dry run below to see real folders.

#### YouTube auto-upload (2026-12-30)

Agents need a YouTube link for the MLS. Videos in a booking's delivered
gallery folder upload to Lukas's channel and show as a copyable **Link for
MLS** under each video on the agent dashboard (Video tab, and the Overview's
Video card) and the client gallery. Code: `src/lib/youtube/` (`pipeline.ts`
the state machine, `meta.ts` titles/descriptions, `googleClient.ts`,
`dropboxSource.ts`, `store.ts`, `links.ts`), table `youtube_uploads` (see its
schema comment for the statuses), setting `app_settings.youtube_privacy`.

- **Inert without credentials.** `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`,
  `YOUTUBE_REFRESH_TOKEN` (Vercel env, production; never in the DB or logs).
  Missing any → `youtubeDeps()` is null: the cron answers `{enabled:false}`,
  delivery hooks do nothing, no rows, no links. Optional: `YOUTUBE_AUTO_SINCE`
  (ISO date, default 2026-12-30), `YOUTUBE_OAUTH_ORIGIN` (override the OAuth
  redirect origin).
- **Detection** (`detectBookingVideos`): top-level video files in the gallery
  folder, keyed by Dropbox file id + `content_hash` (unique per booking), so a
  file is never queued twice, a rename isn't a new video, and a re-export is a
  new version (an older version that hadn't uploaded yet is marked `ignored`;
  one already on YouTube is left alone). A file saved < 5 min ago waits.
- **Triggers.** (1) Delivery: a new gallery token (`getOrAssignGalleryToken`,
  web or Flambient) or a swapped folder on a live gallery runs detect + upload
  in `after()`. (2) **Sweep**: `/api/cron/youtube-uploads` every 10 min
  (`vercel.json`) re-checks galleries delivered since `YOUTUBE_AUTO_SINCE` and
  in the last 60 days, continues uploads, and re-checks privacy. A sweep, not
  Dropbox webhooks: webhooks fire per account with no folder, need a cursor
  per folder and a public endpoint, and a 10-minute delay doesn't matter for
  an MLS link. Older galleries (videos Lukas already put up by hand) are only
  touched from the booking dialog. (3) Manual: booking dialog → YouTube.
- **Upload.** `videos.insert`, resumable, 8 MiB chunks streamed from a Dropbox
  temporary link (Range reads) through the function to YouTube; the session
  URL is saved **before** the first byte and `uploaded_bytes` after each chunk,
  so a run that hits its 260 s budget or dies resumes where it was, and one
  that died after YouTube finished recovers the id by querying the session
  instead of uploading again. A row with `youtube_video_id` is never uploaded
  again, by Retry or anything else. `notifySubscribers=false`, category 22,
  not made for kids. Thumbnail = the booking's first highlight photo (else
  first gallery photo), best-effort.
- **Title/description** (`meta.ts`): "<address>, <city>, <state> | Video Tour"
  (numbered when two share a label), description "<label> of <address>.
  Filmed <Month YYYY> by Hahn Media…" + lukashahn.media. Nothing about the
  agent.
- **Privacy**: Settings → YouTube, default **unlisted** (MLS links work, the
  channel stays clean). YouTube reports back what it actually set; agents see
  a link only when it's unlisted/public (or Lukas pasted it). **An API project
  that hasn't passed YouTube's compliance audit gets every upload locked
  private**; those rows show "YouTube set this video to private" in the dialog
  and the activity feed, and the sweep retries setting the requested privacy
  every 6 h (Retry re-checks at once).
- **Failures** (`error_kind`): `auth` (token missing/revoked → reconnect),
  `quota` (waits until 00:05 Pacific, not counted as a try), `too_large`
  (> 256 GB), `missing` (file moved out of Dropbox / gallery removed / video
  deleted on YouTube), `rejected` (YouTube refused the metadata or file),
  `other` (network/5xx: retried with backoff, `failed` after 5 tries). They
  show in the booking dialog's YouTube section, Settings → YouTube, and the
  activity API's `attention.youtubeFailed` (with privacy-locked uploads);
  agents only ever see "Preparing your YouTube link…". No push.
- **Booking dialog → YouTube** (`src/app/booked/YouTubeSection.tsx`, actions
  in `youtubeActions.ts`): per video status/progress, Copy/Open, **Retry**,
  **Skip** (`ignored`), **Paste link** (attach a video Lukas uploaded by hand:
  `manual`, never re-uploaded), **Find videos** (detect now; works before the
  token exists, rows then wait as pending).
- **Settings → YouTube** (`YouTubeCard.tsx`): connected or which env vars are
  missing, **Connect YouTube** (→ `/api/youtube/oauth/start`, admin session;
  scope `https://www.googleapis.com/auth/youtube`, offline, consent), privacy,
  counts and failures. The callback (`/api/youtube/oauth/callback`) shows the
  channel name and the refresh token **once** with the `vercel env add`
  command; it stores nothing.
- **Dry runs.** No network: `npx tsx scripts/youtube-dry-run.mts` (fake
  Dropbox + fake YouTube + in-memory store, end to end, asserts 2 uploads and
  no duplicates). Real folders, no writes, works before the token:
  `curl -H "Authorization: Bearer $CRON_SECRET" "https://realestate.lukashahn.art/api/cron/youtube-uploads?dryRun=1[&booking=<uuid>]"`
  lists each video, whether it's tracked, and the title/description it would
  get. Tests: `npx tsx --test scripts/test-youtube.mts`.
- **Quota**: 10,000 units/day by default; check the project's Quotas page for
  what `videos.insert` costs (it decides uploads/day). A quota hit just waits
  for the reset.

Google Cloud setup (once): project → enable **YouTube Data API v3** → OAuth
consent screen: External, app name, Lukas's email, add the scope above,
**Publish app → In production** (in Testing, refresh tokens die after 7 days;
an unverified app just shows a warning to Lukas, the only user) → Credentials
→ OAuth client ID, type **Web application**, authorized redirect URI
`https://realestate.lukashahn.art/api/youtube/oauth/callback` (plus
`http://localhost:3000/api/youtube/oauth/callback` for local) → put the id and
secret in Vercel production env as `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET`,
redeploy → Settings → YouTube → Connect YouTube (pick the Hahn Media channel)
→ add the shown token as `YOUTUBE_REFRESH_TOKEN`, redeploy. Then file the
**YouTube API Services audit** form (support.google.com/youtube/contact/yt_api_form)
to lift the private lock, and phone-verify the channel (custom thumbnails,
videos over 15 min).

Booking credit: `attributeBookingToSend()` in `src/lib/agentIdentity.ts`
links a booking to the outreach send that won it.

#### Titus pay at close (2026-12-30)

Hahn Media takes **Titus** (gotitus.com) "pay at close": the agent (or seller)
defers the invoice until the home closes (or 6 months), Titus pays Lukas the
next business day minus a flat 3.99% and carries the collection risk. Square
stays the pay-now route; Titus is pay at close only. Docs:
docs.gotitus.com (business integration). Code: `src/lib/titus/` (`config.ts`
modes and env, `eligibility.ts` gating and the dashboard's button rules,
`checkout.ts` the API client, `webhook.ts` signature check and the
idempotent state machine, `store.ts` its Drizzle side, `service.ts` start /
refresh a checkout), routes `POST /api/a/<token>/titus` and
`POST /api/webhooks/titus`, Settings → **Titus** card. Tests:
`npx tsx --test scripts/test-titus.mts`.

- **Two paths, picked by config** (`titusStatusFrom`):
  - **`api` (hosted checkout, preferred)** when `TITUS_API_KEY`,
    `TITUS_WEBHOOK_SECRET` and `TITUS_API_BASE_URL` are all set (Vercel env;
    never in the DB or logs; no default base URL on purpose, so it can't turn
    on by accident). Production `https://api.gotitus.com`, staging
    `https://api.gotitus.dev` (own account, key and webhook secret).
  - **`link` (fallback)**: the business **Financing link**
    `https://www.gotitus.com/pay/hahn-media` (`app_settings.titus_pay_link`,
    pasted in Settings → Titus; env `TITUS_PAY_LINK` wins) with
    `?amount=<invoice total>`. The agent can change the amount, there's no
    order reference and **no webhook**: a link payment never marks a booking
    paid — Lukas sees it in the Titus dashboard and uses "Mark paid".
  - **`off`**: neither → no button, no prompts, nothing.
- **Who sees it** (`eligibility.ts`): Oregon markets (Local, Regional,
  Portland incl. its WA towns, Coast). Hidden in **California** (Sacramento,
  Southern California) by Lukas's call — Titus's own rule is that a CA
  business/home/listing needs home *and* listing in CA, and Titus Lending
  doesn't originate in CA, so we keep it off until he decides otherwise
  (`TITUS_HIDDEN_STATES`). Also hidden in Titus's unsupported agent states
  (ND, RI, SD, VT). A booking's state = its listing's, else its own, else the
  agent's market; unknown → hidden.
- **Agent dashboard** (`/a/<token>/<bookingId>`, Invoice tab; rules in
  `paymentActions`): unpaid → **Pay now online** (the Square invoice's
  `public_url`; hidden when the booking has no Square copy yet — Lukas makes
  it by opening/creating the invoice — or the total is $0), **Pay at close
  with TITUS** (Titus's own button art; only once invoiced: an invoice number or `invoice_sent`), **View invoice** (the printable
  invoice). `hide_pay_online` hides both pay buttons. Paid (any route) →
  "Paid. Thank you." and no pay buttons. A processing Titus checkout hides
  both; an application under review or declined hides the Titus button
  (Square stays) with a plain note. Amount = the line-item total (no Square
  processing fee; Titus's 3.99% comes out of Lukas's payout).
- **Checkout** (`startTitusCheckout`): server-side `POST /v1/checkouts`,
  `orderId` = booking id, `idempotencyKey` `booking-<id>-<total cents>`
  (`-2`, `-3`… after a canceled/expired one; Titus cancels unpaid checkouts
  after 7 days), `payNowEnabled: false`, `prefillData.preferredPaymentMethod:
  "pay-at-close"`, `project.address` from the listing (ZIP5) and
  `project.contact` from the agent, success/cancel URLs back to the
  dashboard booking (`?titus=done` / `?titus=back`). Saved on the booking:
  `titus_checkout_id`, `titus_checkout_url`, `titus_idempotency_key`,
  `titus_status`. An open checkout for the same total is reused.
- **Paid only when Titus says so.** `checkout.updated` with
  `payload.status = "succeeded"` (the payment completed; Titus pays out next
  business day) → `paid_at`, `paid_via = 'titus'`, stage `completed`, the
  Square copy canceled so it can't be paid twice (and a Square payment or "Mark paid" cancels an open Titus checkout, `cancelOpenTitusCheckout`), push "Paid at close
  (Titus)". The `?titus=done` return does a verified `GET /v1/checkouts/<id>`
  (never trusts the redirect). `processing` / `requires-payment` / `canceled`
  only update `titus_status` and never undo a succeeded one; `refundedAmount`
  only goes up and never un-pays. Loan application events set
  `titus_application` (`under_review`, `approved`, `denied`) and push Lukas.
  Titus paying a booking already paid via Square → push "refund one".
  Every verified delivery is stored in `titus_events` (id = Titus event id,
  so retries apply once); unmatched events still answer 200.
- **Webhook**: `https://realestate.lukashahn.art/api/webhooks/titus`, events
  `checkout.updated` (required), `checkout.loan_application_under_review`,
  `checkout.loan_application_approved`, `checkout.loan_application_denied`.
  Signature: `x-webhook-signature` = HMAC-SHA256 hex of
  `<x-webhook-timestamp>.<raw body>` with `TITUS_WEBHOOK_SECRET`; older than
  5 min → 401. No secret → 503 (Titus retries for about a day).
- **How it got paid**: `bookings.paid_via` = `square` (webhook/sync), `titus`,
  or `manual` ("Mark paid"; set by `stageUpdate`); null on jobs paid before
  2026-12-30. Shown in the booking dialog, the activity feed's paid
  milestones and the phone API's booking JSON (`paidVia`, `titusStatus`,
  `titusApplication`); unpaid bookings with a Titus application in review or
  declined are an activity attention item.
- **Prompts** (Titus requires a "$0 due" prompt next to prices; only Titus's
  own SVGs, `public/agent-page/titus/`, never our own words about rates,
  approval or cost): the agent/area pages' pricing hero (`PricingOverview`
  `titus` prop) and the dashboard invoice total, each opening Titus's
  estimate modal (`https://assets.gotitus.com/sdk/v1/titus.js`,
  `showEstimateModal({ businessShortCode, amount })`). Short code = env
  `TITUS_BUSINESS_SHORT_CODE`, else the Financing link's last segment
  (`hahn-media`). Same market gating. The main site (lukashahn.media) has no
  pricing page; its area pages are this app's and carry the prompt.

### Schedule

`loadScheduleItems(today)` in `src/lib/scheduleItems.ts` feeds the web
Schedule page, the iPhone app and the MCP tool. It shows:

- reminders (`reminders`: `title`, `date`, `time`, `agent_id`, `booking_id`,
  `completed_at`): open ones on any date, done ones from today on;
- bookings from today on that are **not tentative, not shot and not
  completed**;
- listings with a `follow_up_at`.

### Follow Up feeds

`src/app/follow-up/feeds/` holds one module per tab: New listings, Relaunch
(price cuts and back on market), Photo offer replies
(`feeds/photoOfferReplies.ts`: replied in the last 45 days to a "Bad Photos",
"Coming Soon" or photo-offer AI draft text, then 3+ days of nothing either way,
listing still for sale and not shot by him, agent not cold/declined, send not
marked booked/declined),
Samples, Link not opened (`feeds/unopened.ts`:
Portfolio link sent 3–21 days ago, never opened, no contact since), Opened, no
reply (`feeds/opened.ts`: same window, opened, nothing from them since; offers free
drone shots on a first shoot; bounced agents excluded), Opened, bounced
(`feeds/bounced.ts`, key `opened_bounced`: the same, but `portfolio_engagement`
is `bounced`, so a lighter "did the link come through?" nudge with a couple of
shoots), Saved your contact, quiet 3 weeks (`feeds/savedContact.ts`:
`agents.saved_contact_at` (saved from their portfolio page or marked by hand)
21+ days ago and no
text, call or reply either way in 21 days; not declined or snoozed; since
2026-12-01 the text is the "Free flyers with booking" template's, same as
that feed, except for agents already offered flyers or at a big brand, who
get the plain check-in), Free flyers for portfolio link not opened
(`feeds/flyersUnopened.ts`, key `flyers_unopened`, 2026-12-01: Link not
opened's agents with the "Free flyers with booking" text instead of the
nudge, minus agents already offered flyers or at a big brand), Shot one near you (`feeds/nearShoot.ts`: warm and interested
agents with a for-sale listing near a home he shot in the last 30 days, no
contact in 10 days, not offered in 45; he texts a photo from that shoot),
Free drone with booking
(`feeds/droneBooking.ts`: warm/interested agents he has texted, no contact in
3+ weeks, not offered yet, most deals/yr then highest avg price first; text
from the "Free drone with booking" SMS template, whose second message rides
along as the card's `secondText`: copied on the web Text tap, a second Messages
sheet on iOS), Free flyers with booking (`feeds/flyersBooking.ts`, key
`flyers_booking`: the same rules and order as Free drone with booking, text
from the "Free flyers with booking" SMS template — 100 free custom flyers with
any shoot booked until February — and agents at a big brokerage left out:
RE/MAX, Keller Williams, Coldwell Banker, Berkshire Hathaway, Windermere,
Century 21, Better Homes and Gardens, ERA, Compass, Redfin, Sotheby's, John L.
Scott (`src/lib/bigBrokerages.ts`; brokerage is the agent row's typed
`brokerage`, else their latest listing's `broker_name`; unknown stays in)),
Congrats, Twilight gift, Virtual
staging, Graphics, Drone shots (`src/app/follow-up/droneOffers.ts`: free drone
shots near upcoming jobs), and Check-ins. **Archived tabs:** `ARCHIVED_FEEDS`
in `feeds/index.ts` hides a tab (web and iPhone) and skips fetching the offer
data only it uses, but keeps its code; since 2026-11-30 that's New listings,
Relaunch, Twilight gift, Virtual staging, Drone shots and Check-ins. Take a key
out of the set to bring a tab back. Every tab follows three rules, applied once in `buildFeeds` from
`feeds/history.ts`: (1) **Pass**: the X on a card (web and iPhone, `POST
follow-up/pass` with `agentId`, `feed`, optional `listingId`) writes
`follow_up_passes` and takes the card off that feed only. With a listing it
covers that listing in that feed; without one it covers the agent in that
feed. It replaced the per-agent snooze on feed cards (`follow_up_snoozed_until`
is still honoured until old snoozes run out). (2) **No repeat**: once a text or
call went out from a feed (`agent_interactions.follow_up_feed`), that agent
doesn't come back to it; Congrats, New listings, Check-ins and Graphics can
come back, but only if the agent has replied since the last one. (3) **Texted
before only**: every card is a text, so an agent shows only with text
history (a text interaction either way, or a send from an SMS template).
Drone shots is exempt, since it has an email template.
`feeds/stats.ts` measures each tab
over 30 days: agents reached from it (texts/calls started on its cards,
`agent_interactions.follow_up_feed`), how many replied within a week, how many
were warm when reached, and how many of those turned interested or better
since (from `agent_status_changes`). A tab with nobody due still shows when it
has numbers. On the iPhone, Follow up is a tab (Agents and Portfolio links
hang off its header) and lists the tabs as categories with those numbers; on
the web it's a mobile tab too. `src/lib/funnelSplit.ts` gives Home's funnel
card its Cold row (first outreach texts in 30 days: replied, now interested)
and Follow up row (the same stats across all tabs, each agent once), served
as `funnel` on `GET /api/app/v1/messages`, plus `byMarket` (the same two
rows per market; an agent's market is that of the listing their first cold
text was about, else `agentMarkets()` in `src/lib/agentMarket.ts`: latest
listing, then `home_city`, then the phone's area code against each shooter
market's `areaCodes`: 503/971/360 = Portland; the Central Coast has none,
541 being all of southern Oregon). The daily texting target (`DAILY_TARGET` in
`src/app/follow-up/data.ts`) moves with live reply rates on purpose.

The texting quota (`src/lib/goal.ts`, the Messages goal card and Home's goal
section; `goal` on `GET /api/app/v1/messages`) is `quotas.home` plus one
quota per live shooter market in `quotas.markets` (each with `key`;
`quotas.portland` is kept for older iPhone builds: the Portland quota, else
the first, else a zero one). Home (exactly Local + Regional; shooter markets,
paused or not, and Other never count)
works the $ `MONTHLY_GOAL` back into texts using only home bookings and home
outreach texts; the top-level `thisWeek` / `today` / `plan` are the home
numbers. Each shooter market is on top of it, worked back from its
`jobs_per_week` (Portland 2, Coast 1 to start) with its own reply rate
once it has 50+ sends in 28 days. Sends are placed by market the same way as
the funnel split, so shooter-market texts never count toward home.

### Funnel and portfolio pages

The funnel: cold text → reply → samples (email template variant C, or a
personal portfolio link) → the agent saves his contact → a booking when their
next listing comes up (usually 1–4 weeks after first contact).

- `portfolio_links`: one personal page per agent: their newest link
  (`created_at`, then id, descending). `slug`, `agent_id`,
  `content` JSON with photos, video and houses,
  sent as `lukashahn.media/portfolio/<slug>`. Since 2026-12-08 a new-link flow
  for an agent who already has one returns/opens that link instead (the web
  goes to `/portfolio-links/<id>/edit`), and an older duplicate's public slug
  307-redirects to the agent's newest link before any view is counted or
  tracker runs, so visits and sessions land on the newest one (proxy.ts and
  `src/app/portfolio/[slug]`; `newestPortfolioLinkForAgent` in
  `src/lib/portfolioLink.ts`). `agent_id` null links are unaffected: they
  belong to nobody, so several can exist. Since 2026-12-01 a new slug is
  three lowercase letters with exactly one vowel and no q/x/y/z ("saf",
  "toj"; 4,335 of them, a few rude ones blocked; `uniqueSlug` in
  `src/lib/portfolioLink.ts`). Earlier links keep their word slugs (from
  `src/lib/portfolioWords.ts`, "cedar" / "cedar-ridge"). The main site is
  a separate Vercel project (`lukashahnart`) whose `next.config.ts` forwards
  `/portfolio/*`, `/lf/*` (this app's assetPrefix), `/api/portfolio/*`,
  `/api/portfolio-image/*` and `/agent-page/*` to `r.lukashahn.media`, where
  the page is served. Older random slugs still work there: 6 chars as
  `r.lukashahn.media/<slug>`, 4 chars as `r.lukashahn.media/portfolio?i=<slug>`.
  The page never shows who it's for.
- **Launch-kit design** (2026-12-28, the page Lukas is now testing; files
  `src/app/portfolio/[slug]/launch-kit*.tsx`): pitches time saved, not photo
  quality. MLS-ready photos/drone/video, printed flyers and a **free social
  kit** (7 posts, 3 stories, captions written; Pending/Sold posts sent the day
  the listing changes) from one booking; listing reel +$99, flyers from the
  market's `flyers` price. The pricing section is the shared, simplified
  pricing (see "Agent-page pricing" above): three package rows, the free
  social kit line, the Titus prompt and the tracked "All prices & add-ons"
  toggle. A phone mockup of an
  Instagram feed pins centred
  and the page scroll drives the feed (CSS scroll-driven animation, JS
  fallback; viewport height locked once in JS because iOS 26 Safari changes
  even `svh` with its toolbar). On by `content.launchKit`; preview any page
  with `?preview=1&design=kit` (plus `&listing=<listings.id>` /
  `&listing2=`), which saves nothing. Content fields: `kitListingId` (the
  agent's listing the sample posts are built from, live ports of Lukas's
  ReVideo social templates), `kitListingId2` (optional, the "Pending" post),
  `kitPhotos` (`KitPhotoPicks`: cover / page / figure / inset / pending photo
  URLs, picked by Gemini 3.5 Flash-Lite from up to 24+12 small Zillow photos —
  `src/lib/kitPhotoPick.ts`, `pickKitPhotosAction` — and swappable in the
  builder). No listing = the feed is only our own real McMillan/Alameda renders
  posted as hahn__media, never placeholders. `agents.headshot_url` (empty
  until a profile scrape fills it) is the posts' avatar, else a generic icon.
  **Every new link uses it:** the builder's checkbox starts ticked on new
  links (and preselects the agent's newest listing with photos, then picks
  photos), and `ensurePortfolioLinkForAgent` (auto replies, inbox actions)
  sets `launchKit: true`, the newest listing with photos and Gemini's picks
  (≤15 s, else none). Existing links keep their design. Images live in Blob
  under `agent-page/social/{mcmillan,alameda}/`, `agent-page/flyers/` and
  `agent-page/video/listing-reel-*`. **Interaction tracking** (2026-12-28):
  besides sections and taps, the tracker records `feed_carousel`,
  `feed_reel_play`, `feed_reel_watch`, `kit_posts_scroll`,
  `kit_stories_scroll` and `gallery_scroll` (details in the
  `portfolio_sessions` / `portfolio_events` bullet below); `?preview=1` and
  link-preview crawlers still record nothing. Links with no `content.ogImage`
  preview with a 1080x1080 launch-kit card (JPEG): `/api/portfolio/<slug>/og`
  (`next/og` `ImageResponse`, converted with sharp; `src/lib/launchKitOg*.ts*`)
  draws that link's own kit listing in the phone (kitPhotos.cover or the
  listing's first photo, address, city/state/zip, price, agent name +
  brokerage, headshot as the IG avatar, handle from the agent name), two story
  tiles from kitPhotos.page/figure (else the listing's next photos), the
  headline, pill, subline, Hahn Media brand and @hahn__media. **Square on
  purpose** (2026-12-29, iPhone 11 DM tests): Instagram DMs showed a 1200x630
  with no declared size as a big centre-cropped square, and the same image
  with `og:image:width/height` declared as the whole wide card letterboxed
  small. Lukas wants the big one, so the card is square (fills that square
  whole either way) and the page declares **no** `og:image:width/height`
  (alt text only); don't add them back. Cost: Facebook may show no image on
  a link's very first share (these links go out in DMs and texts, not feeds).
  Wide crops (Facebook/LinkedIn 1.91:1, X 2:1) keep the middle band: the
  stories and the phone's post, not the headline. One image for every
  platform, no wide twitter:image (iMessage's fetcher says `Twitterbot`, so
  it could pick a wide one; Meta's DM crawler sends a plain Chrome user agent,
  `lib/metaPreview.ts`; Meta/Apple cache images by URL). ~100–130 KB, under
  WhatsApp's 600 KB large-preview cap. Its `?v=<hash>` URL changes with the
  rendered data and `LAUNCH_KIT_OG_DESIGN` (bump it on any layout change) and is
  cached `immutable`. No kit listing, a listing with no photos, or a render
  error falls back to the static `public/agent-page/og/launch-kit-v3.jpg`
  (same renderer and layout with our real hahn__media McMillan renders;
  regenerate with `npx tsx scripts/make-launch-kit-og.mts`; the old
  `launch-kit.jpg` and `launch-kit-v2.jpg` stay for previews already sent). `content.ogImage` still
  overrides either. A featured shoot does not replace
  the card on launch-kit links.
- Sending one: the **Portfolio link** quick action (first on every outreach
  text template) opens the builder for that agent; an agent who already has a
  link opens its editor instead. After saving, **Text it to
  …** sends two texts: the template body ("Thanks!") then its second
  message, the agent's newest link plus a line. Web opens Messages with the
  first and copies the second. On the iPhone every message to an agent gets a **Create
  portfolio** quick action, whether or not its template lists Portfolio link
  (the app adds it; the API still hides the template's own builder action from
  the app). It opens a short summary of the page it would make (area template,
  listings, toggles from `/prefill`): **Send** saves the link (their newest
  existing, else a new first one) and sends both texts in turn, then closes
  back to the message history; **Edit** opens the
  builder on that page (`.draft` start, Done hands it back) and a link
  already made by a cancelled Send is re-saved before texting
  (`GET`/`POST /api/app/v1/portfolio-links/[id]/text`; create/save return the
  link `id`). If the agent has no link the text send fails with
  "No portfolio link for <agent name>, make one first" and nothing is queued.
  Recorded by
  `recordPortfolioLinkText` (replyActions.ts): one send in message history
  with both texts, and the agent's last message marked replied.
- `portfolio_sessions` / `portfolio_events`: visits (active seconds, scroll
  depth) and actions (`save_contact`, `book_shoot`, `reviews` = opened Google
  reviews, `reviews_scroll` = swiped the review cards on a phone, detail
  "2 of 3", …). Launch-kit pages also record `feed_carousel` (user-swiped a
  feed post carousel, detail "<post> · 2 of 5"; auto-advance doesn't count),
  `feed_reel_play` (reel started actually playing, detail "muted autoplay"),
  `feed_reel_watch` (media seconds actually played while the reel is ≥60%
  inside the phone feed, the phone is on screen and the tab visible, detail
  "3.2s (13%)" or "completed, 25s (100%)"), `kit_posts_scroll` /
  `kit_stories_scroll` (swiped the mixed kit row; counts of its 7 post cards /
  3 story cards reached, detail "2 of 7" / "2 of 3"), and `gallery_scroll`
  (recent-work gallery slides reached, detail "2 of 4" on mobile / "2 of 3"
  on desktop). Every page with a pricing menu records `pricing_more` (opened
  the pricing section's "All prices & add-ons" toggle, detail `kit` /
  `classic`; every open, not closes; 2026-12-30). Depth events fire once per new furthest position; labels are in
  `src/lib/portfolioEvents.ts`. Only a first `save_contact` and `book_shoot`
  send him a push.
  **Link-preview fetches are not visits** (2026-12-27): the page skips the
  view count / first-last viewed / push / tracker, and the track route drops
  the report, for a bot user agent (`parseUserAgent().isPreview`) or **Meta's
  Instagram/Facebook DM crawler**, which uses a real Chrome UA and runs the
  JS. That needs all three of: `fbclid` in the URL (the page's query; the
  tracker's referer), no Meta in-app browser token in the UA (`Instagram`,
  `FBAN`/`FBAV`…, so a real tap inside Instagram always counts), and a
  datacenter (Meta AS32934 IP, a Meta/AWS datacenter town like Prineville,
  Forest City, Altoona, Clonee, Boardman, or the headless 2000x2000 screen).
  `isMetaLinkPreview`, `src/lib/metaPreview.ts`; tests
  `scripts/meta-preview.test.mts`. The 7 crawler sessions recorded before
  (jvu, jwu, nbp, dxv, oya) were deleted and their links' counts/engagement
  recomputed.
- `portfolio_images`: stored page images (link previews and town photos). `portfolio_town_images`:
  per-town hero images.
- `portfolio_templates`: area defaults for the builder (`name`, `towns` text[]
  lowercased, `content` = listings, showOffer, showTourOfHomes, video,
  leadPhoto, ogImage, prices). `content.prices` sets the agent-page prices
  for its towns (defaults: photo $300, drone +$100, floor plans +$50,
  staging +$50, twilight +$50, video $400, photo+video+drone $650; empty in
  the editor = default). Edited on `/portfolio-links/settings`. When a picked
  agent's area matches a town, `getPortfolioPrefill` returns it as `template`
  and its listings replace the nearest jobs. A shooter-market agent's area
  prefills as the market's `portfolioArea` ("the Portland area", "the central
  Oregon coast"), not their town — unless the market has a `town_phrases`
  entry for that town, then the page uses the same wording the cold text did
  minus "in" (`marketPortfolioArea`; Inland Empire: "the Victorville area",
  "the Temecula area"; since 2026-12-14). `shooterMarketForArea` recognizes
  those phrase areas, so the market's template and prices still apply. The
  "Inland Empire" template (2026-12-14) copies Sacramento's (street only, no
  offer or tour, Oregon showcase); towns = every IE market city plus
  "southern california" and "inland empire". The "Central Coast (Lincoln County)"
  template (2026-11-16) copies the Eugene one, default prices. The "Portland
  metro" template (2026-11-12; towns = every Portland-market city from
  `shooterMarketTowns("portland")`, Vancouver-area WA cities and "the portland area") starts
  from the Mid-Valley one with Tour of Homes off. `content.ogImage` on a link
  overrides the link preview image (default: the launch-kit card for launch-kit
  links, else the lead photo).
- Main website "Recent listings": `app_settings.site_listing_ids` (booking ids,
  in order; null = the three newest finished jobs), picked under **Website
  listings** on `/portfolio-links/settings`. `GET /api/site-listings` (public)
  returns the same cards as an agent page, built live, with photos from
  `/api/site-listings/photo` (only jobs currently shown). The `lukashahnart`
  project's home page fetches it from `r.lukashahn.media` every 5 minutes
  (`app/(real-estate)/RecentListings.tsx`) and hides the section when empty.
- Featured shoot (2026-11-15): a link's `content.featuredBookingId` makes the
  page lead with one of his shoots — its photos (the same `listingCardPhotoNames`
  picks as a card, served by `/api/portfolio/[slug]/listing-photo`, which also
  allows that booking), address (the linked listing's wins) and what he charged
  (`booking_line_items`, whole dollars), read live by `getFeaturedShoot`
  (`src/lib/portfolioFeatured.ts`). The builder prefills it from the agent's
  latest `message_sends` row when that send had `featured_booking_id` and went
  out in the last 30 days: a cold follow-up about a shoot Lukas marked
  **showcase** (`bookings.showcase`, `setBookingShowcase` on the web, `showcase`
  on `PATCH /api/app/v1/bookings/[id]`). Builder saves keep the id.
- Card photos (agent pages and the website alike): `bookings.highlight_photos`
  (Dropbox file names, in order, max 10), picked with **Highlight photos** in
  the booking dialog (`src/app/booked/HighlightPhotosButton.tsx`, thumbnails
  from admin-only `/api/bookings/[id]/photo`). Null = 10 photos spread evenly
  across the gallery (`src/lib/listingCardPhotos.ts`); picks no longer in the
  folder are skipped.
- Agent page styles: `content.newStyle` (the **New style** checkbox in the
  link builder). Since 2026-11-26 every link is new style (the last 10
  classic ones were switched) and it's the default everywhere a link is made:
  the builder (web and the Portfolio link quick action) and the iPhone API
  (`newStyle` omitted = true). The original layout only shows 4 photos on a
  phone, so don't make new links in it. New style: a compact hero (headline, then
  "Featured in the Eugene Tour of Homes" under it; no tagline, guarantee or
  discount) → portfolio, where the video is the self-hosted MP4 on Vercel
  Blob (`AGENT_PAGE_VIDEOS[*].mp4`, a bare `<video>`, no YouTube UI) → recent
  listings (no address line; only Pending and Sold get a badge, both the
  small tag's size; on a phone the carousel arrows, counter and dots are
  smaller) → four tiles (scheduled for
  tomorrow; in and out in as little as 45 minutes, next morning turnaround;
  real edits; licensed and insured; since 2026-11-27 a shooter-market page
  (Portland, Coast, Sacramento) drops the 45-minutes tile and shows three, as
  other photographers shoot those; below md the tiles become one small card
  of three bullets: next day delivery, hand edited no AI, licensed and
  insured — 2026-12-01) → testimonial (quote 17px on a phone) → pricing →
  the save-contact section (only 36px above it on a phone, so the agent's
  name sits right under the pricing). On both styles the footer and the
  vCard (`lukasVcard`) name the shooter market `shooterMarketForArea(content.area)`
  finds (Portland, Oregon Coast), else Eugene & Roseburg.
- Lukas's number on an agent page (the "Save my contact" vCard, the number
  under it and the "Book a shoot" text): `content.myPhone`, the **My number
  on the page** select in the builder (web, quick action, agent profile's
  Create portfolio; the iPhone API takes `myPhone`, omitted on update = keep).
  Null = Auto (`resolveLukasPhone`, `src/lib/lukasPhones.ts`), worked out on
  every view so it applies to old links too: by the linked agent's area code
  — the market whose `area_codes` hold it → its `phone` (541/458 → (541) 430-3372; 503/971 → (971) 871-2900; California →
  its market's number) — else the page's market `phone`, else 541. Area
  pages, `/book` without a link, and their vCards (`/api/area/...`) use
  `website: true` → the market's `website_phone` (Portland: the new 971; rest of Oregon: 541), else 916 for CA, else 541. The lukashahn.media home
  page (repo `lukashahnart`) hardcodes the same 541.
- Agent page pricing (both styles, above the last section): a highlighted
  "Most booked" Interior & Exterior Photography $300 box with "Edited by
  hand, not AI" and "Next morning turnaround" as bullets under the name, and
  add-ons drone +$100, floor plans +$50, virtual staging +$50, virtual
  twilight +$50; then Walkthrough Video $400 and Photo + Video + Drone $650
  (no agent on-camera video, no "save" callout). Those are the defaults
  (`DEFAULT_PORTFOLIO_PRICES` in `src/lib/portfolioPrices.ts`); the area
  template's `content.prices` (`photo`, `drone`, `floorPlans`, `staging`,
  `twilight`, `video`, `bundle`, dollars, missing key = default) overrides
  them, resolved at render time from the link's `content.area` (exact town
  match like `templateForArea`; a shooter-market area falls back to its base town).
  A link's own `content.prices` (a full set) wins over the template: it locks
  what an agent has already seen, and `updatePortfolioLinkAction` keeps it
  across builder saves. Portland metro template since 2026-11-14: photo $324,
  video $424 (drone and the rest default); the 8 Portland links already opened
  then were locked at the old prices. Listing cards on the original
  style: a Pending badge is the biggest (orange block), Just listed a small
  white tag; the listing agent's name and brokerage are large under the
  address.
- The last section on both styles (`SaveContact`) only asks for the save:
  "Thanks for taking a look, {first name}!" (the only place the greeting
  appears; the hero no longer has it), "Save my contact for when your next
  listing comes up.", the Save my contact button (vCard, tracked as
  `save_contact` / `bottom`), then a preview of the contact card (headshot
  from `LUKAS_PHOTO` once set, else "LH" initials), and the $50-off line
  when `showOffer`. No "Let's work on your next listing" heading or Book a
  shoot card.
- Portfolio photos on every agent page: `public/agent-page/pf-01…pf-20.jpg`
  (new style, `FullGallery`: video → 8-photo grid → the flyers mockup full width (`public/agent-page/flyers-mockup.jpg`, made by `exports/flyer-mockup/mockup.py`, Lukas 2026-11-30) → 8-photo grid → pf-01 full width (`AGENT_PAGE_PHOTOS` order; the 10th photo and the last two unused). Below lg (phones, 2026-12-01) each grid is 4, so agents reach pricing: grid 1 = its first four; grid 2 = its 1st and 6th plus grid 1's 5th and 6th; and on a shooter-market page the shooter's own (credited) photos in the closing row are replaced by grid 1's 7th and 8th (`ShooterPhotos` `mobileSwap`). Desktop unchanged; the main site's gallery matches; the original shows 6),
  Lukas's 2026-11-12 set in the main website's order. Card carousels preload
  every photo after the first loads, so the arrows flip instantly.
- Portland shooter samples (2026-11-20): every Portland-market page
  (`shooterMarketForArea(content.area)` = portland, both styles) closes its
  portfolio with a small 4-photo row of Chris's own work
  (`PORTLAND_SHOOTER_PHOTOS` in `src/lib/agentPage.ts`; files in
  `public/agent-page/portland/chris-01…04.jpg`, his full-size originals from
  longlightproductions.com, never re-encoded), each tile carrying "Chris"
  tiny and slightly transparent in its bottom-left corner (`ShooterPhotos`
  in the page) — a credit that doesn't interrupt the page. Same on old-style
  Portland pages, after their closing full-width photo.
- The page itself is `AgentPageView` (`src/app/portfolio/[slug]/view.tsx`),
  shared by personal links (`page.tsx`: loads the link, counts the view,
  tracker) and the public area pages below. Change the agent page there.

#### Public area pages (SEO, 2026-11-29)

- One per area at `lukashahn.media/<slug>` (portland, eugene, salem,
  roseburg, medford, oregon-coast, sacramento, inland-empire — labelled
  Southern California — and, since 2026-12-14, the Inland Empire city pages
  riverside, san-bernardino, ontario, temecula, palm-springs, victorville),
  for search. Defined in
  `src/lib/areaPages.ts` (`AREA_PAGES`: area, template town, title,
  description, towns, intro); served by `src/app/area/[slug]`, card photos
  and vCard under `/api/area/[slug]/…`. The main site (lukashahnart repo)
  forwards each slug (`lib/areas.ts` there: keep the two lists in sync) and
  lists them in its sitemap and Service Areas section.
- Each is the agent page as a new link for that area would be built (area
  template's video, lead photo, prices, Tour of Homes badge; the market's
  footer, phone, shooter photos), with no agent, no offer, no tracking, plus
  an intro paragraph under the headline, a "Serving …" towns line and links
  to the other areas in the footer, and canonical / JSON-LD
  (ProfessionalService + BreadcrumbList) pointing at www.lukashahn.media.
- Listings are picked live (`areaPageContent`): Lukas's newest finished jobs
  in the area's towns (its own list plus the template's towns), then the
  template's picks, then his newest jobs anywhere, three cards in all.
- `/api/area/vcard` is the main site's own "Save contact" card (no market,
  541 number, every area in its note).

### Finances

The app is the books (since 2026-10-16).

- `trips`: `date`, `purpose`, `category` (`shoot | client | outreach |
  supplies | office | other`), `miles`, `stops`. Linked to bookings through
  `trip_bookings`. This table is the mileage log for the standard mileage
  deduction.
- `expenses`: `date`, `amount_cents`, `vendor`, `category` (see
  `EXPENSE_CATEGORIES` in `src/lib/finance/categories.ts`; gas and car upkeep
  are 0% deductible because the mileage rate covers them),
  `refunded_cents` / `refunded_on` (a full or partial refund, set in the expense
  dialog; every total uses `amount_cents - refunded_cents`; API: `refunded`,
  `refundedOn`, `netAmount`),
  `deductible_percent`, optional `booking_id` / `trip_id`. Receipts are in
  `receipts` (bytea).
- Income comes from booking line items, earned once a job is shot, invoiced or completed (`earnedDate` in `ledger.ts`).
  Income is the full invoice even when Square takes a cut: the fee is its own `fees` expense
  (vendor `Square`, `booking_id` set), logged by `recordSquareFee()` in `src/lib/squareInvoice.ts`
  when the payment comes in, or by the nightly market-status cron once Square settles it.
  The logic is in `src/lib/finance/` (`ledger.ts`, `reports.ts`, `tax.ts`).
- Profit First (`/finances/profit-first`, `src/lib/finance/profitFirst.ts`): cash
  collected (a booking's line items on its paid date, completed stage only) minus
  `contract_labor` (Subcontractors) expenses is real revenue, split by
  `app_settings.pf_profit_pct / pf_owner_pay_pct / pf_tax_pct / pf_opex_pct`
  (sum 100, edited on that page). OpEx spent is business costs like "Real
  profit" counts them. Allocation days are the 10th and 25th: the page shows
  what to move on the next one, this quarter, year to date, and month by month.
  Each allocation window runs from one allocation day through the day before
  the next. `/api/cron/profit-first` (daily, 16:00 UTC) on the 10th/25th adds a
  "Profit First: move $X" reminder to the Schedule (notes: dollars per account)
  and pushes it to Lukas's devices; once per day.

## Example queries

```sql
-- This week's outreach (Mon–Sun, Pacific)
select count(*) filter (where direction='outbound' and channel='text') texts,
       count(distinct agent_id) filter (where direction='inbound') agents_replied
from agent_interactions
where (occurred_at at time zone 'America/Los_Angeles')::date >= date_trunc('week', now() at time zone 'America/Los_Angeles');

-- An agent's full history
select channel, direction, outcome, occurred_at, note from agent_interactions
where agent_id = '<uuid>' order by occurred_at;

-- Open jobs with their totals
select b.id, coalesce(l.address, b.address) address, b.job_date, b.date_tentative, b.shot_at,
       (select sum(amount) from booking_line_items li where li.booking_id=b.id) total
from bookings b left join listings l on l.id=b.listing_id
where b.completed_at is null order by b.job_date nulls last;

-- A shooter's uploads for a job
select started_at, finished_at, files_done, files_total, files_failed, bytes_done from upload_batches where booking_id='<uuid>' order by started_at;
select event, detail, at, city from upload_events where booking_id='<uuid>' order by at;

-- Gallery activity for a job
select event, detail, at, city, user_agent from gallery_views where booking_id='<uuid>' order by at;

-- Business miles by month
select to_char(date::date,'YYYY-MM') m, sum(miles) from trips group by 1 order by 1;

-- Warm -> interested by what caused it
select attribution, count(*) from agent_status_changes
where from_status = 'warm' and to_status = 'interested' group by 1 order by 2 desc;

-- Portfolio page engagement
select l.slug, a.name, l.view_count,
  (select string_agg(event, ',') from portfolio_events e where e.link_id=l.id) actions
from portfolio_links l left join agents a on a.id=l.agent_id order by l.created_at desc;
```

## Where things live

| Thing | Code |
|---|---|
| Schema and enums | `src/db/schema.ts` (`npm run db:push` applies changes) |
| Leads board | `src/app/leads-data.ts`, `src/lib/leadSections.ts`, `src/lib/pipeline.ts` |
| Sync and photo scoring | `src/lib/sync.ts`, `src/lib/photoScore.ts` |
| Market status, booking↔listing matching | `src/lib/marketStatus.ts`, `src/lib/bookingListingMatch.ts` |
| Messaging and stats | `src/app/messaging/`, `src/lib/messageTemplate.ts`, `src/lib/messageStats.ts` |
| Instagram DM sync | `src/lib/instagramDm.ts`, `src/app/api/app/v1/agents/instagram-dm/route.ts`, `scripts/log-instagram-dm.mjs` |
| Shooter upload page | `src/app/upload/[token]/`, `src/app/api/upload/[token]/`, `src/lib/mediaUploads.ts`, `src/lib/dropbox.ts` |
| Bookings, galleries, invoices | `src/app/booked/`, `src/app/gallery/[token]/`, `src/app/api/bookings/[id]/invoice/` |
| Schedule | `src/lib/scheduleItems.ts`, `src/app/schedule/` |
| Follow Up | `src/app/follow-up/` |
| Portfolio pages | `src/app/portfolio/[slug]/`, `src/app/portfolio-links/`, `src/lib/portfolioLink.ts` |
| Finances | `src/lib/finance/`, `src/app/finances/` |
| Push to Lukas's devices | `src/lib/push.ts`, `scripts/notify-me.mjs` |
| MCP tools (same rules, for reference) | `src/mcp/tools/` |
| Crons | `vercel.json`, `src/app/api/cron/` |
