/**
 * Old vs new: every Follow up feed's suggested text, before 2026-12-08 (copy
 * pasted below as the reference) against the engine rendering of the DB
 * template now seeded by scripts/seed-feed-templates.mts.
 *
 *   npx tsx scripts/feed-copy-equivalence.test.mts
 *
 * Read-only; no database. The templates are the seed copy from
 * src/lib/feedTemplates.ts.
 */
import assert from "node:assert/strict";
import { suggestFollowUpText } from "../src/app/follow-up/suggest";
import {
  FEED_TEMPLATE_COPY,
  FEED_TEMPLATE_NAMES,
  type FeedPreset,
} from "../src/lib/feedTemplates";
import { buildTemplateContext } from "../src/lib/template/context";
import { renderTemplate } from "../src/lib/template/render";
import { firstName, naturalStreetName } from "../src/lib/sms";

type Ctx = Parameters<typeof buildTemplateContext>[0];
const templates = new Map(FEED_TEMPLATE_COPY.map((t) => [t.name, t.body]));

function render(name: string, ctx: Ctx): string {
  const body = templates.get(name);
  assert.ok(body, `no seed template named ${name}`);
  const r = renderTemplate(body, buildTemplateContext(ctx));
  assert.ok(r.ok, `${name} render failed: ${r.ok ? "" : r.errors.join("; ")}`);
  return r.text;
}

let passed = 0;
function check(label: string, oldText: string, name: string, ctx: Ctx): void {
  const got = render(name, ctx);
  assert.equal(got, oldText, `${label}\n  old: ${oldText}\n  new: ${got}`);
  passed++;
}

const AGENT = { name: "Sarah Nantucket", homeCity: "Eugene", licenseState: "OR" };
const LISTING = { address: "827 N Nantucket Ave", city: "Eugene", state: "OR" };

const hey = (name: string | null) => {
  const n = firstName(name);
  return n ? `Hey ${n}!` : "Hey there!";
};
const hi = (name: string | null) => {
  const n = firstName(name);
  return n ? `Hi ${n}!` : "Hi there!";
};

// ---------------------------------------------------------------------------
// The old code, copied verbatim (with small named helpers for its inputs).
// ---------------------------------------------------------------------------

function oldBackOnMarket(name: string | null, address: string | null): string {
  const greeting = hey(name);
  const street = naturalStreetName(address);
  return `${greeting} Saw ${street ?? "your listing"} is back on the market, sorry the deal fell through! If you want some fresh photos for the relaunch I'd love to help, I can get out there this week.`;
}

function oldNearShoot(name: string | null, address: string | null, distance: string): string {
  const street = naturalStreetName(address);
  return `${hi(name)} I just shot a home ${distance} ${
    street ? `your listing on ${street}` : "your listing"
  }, thought you'd like to see!`;
}

function oldPhotoOfferReply(name: string | null, address: string | null): string {
  const street = naturalStreetName(address);
  return `Hey ${firstName(name) ?? "there"}, just checking back on ${street ?? "your listing"}. Still want some photos for it? I've got some openings this week if so!`;
}

function oldPhotoTouchUp(name: string | null, address: string | null, cut: boolean): string {
  const greeting = hey(name);
  const street = naturalStreetName(address);
  const on = street ? ` on ${street}` : "";
  return cut
    ? `${greeting} Saw the price change${on}. I edited one of the photos to show what fresh ones could do for the relaunch, want me to send it over? Happy to reshoot it this week if you'd like!`
    : `${greeting} Hope things are going well! I edited one of the photos${on} just to show what some fresh ones could do, want me to send it over? Happy to reshoot it if you'd like!`;
}

function oldStaging(name: string | null, address: string | null): string {
  const street = naturalStreetName(address);
  return `${hey(name)} Saw ${street ?? "your listing"} is vacant — I can virtually stage a photo of it for free, just to show how the space could look furnished. Want me to send one over?`;
}

function oldTwilight(name: string | null, address: string | null): string {
  const street = naturalStreetName(address);
  return `${hey(name)} I made a twilight version of the front photo of your ${street ? `${street} listing` : "new listing"} just for fun, it came out really nice. Want me to send it over? No strings attached!`;
}

function oldSuggest(input: {
  name: string | null;
  address: string | null;
  reason: "weak_photos" | "samples" | "just_listed" | "news" | "price_cut" | "quiet";
  comingSoon?: boolean;
  news?: { kind: "sold" | "pending" | "under_contract"; shot: boolean };
  isClient?: boolean;
}): string {
  const { name, address, reason, news, isClient = false } = input;
  const greeting = hey(name);
  const street = naturalStreetName(address);
  const comingSoon = input.comingSoon ?? false;

  switch (reason) {
    case "weak_photos":
      if (comingSoon) {
        return `${greeting} Saw ${street ? `${street} is` : "your new one is"} coming soon. Do you have photos lined up for it yet? I'd love to shoot it for you if not!`;
      }
      return `${greeting} Saw your new listing${street ? ` on ${street}` : ""}. If you want some professional photos taken for it I'd love to shoot it for you, I can get out there this week!`;
    case "samples":
      return `${greeting} Just making sure those samples came through okay. No rush at all!`;
    case "just_listed":
      if (comingSoon) {
        return `${greeting} Saw ${street ? `${street} is` : "you have one"} coming soon, congrats on the new listing! Do you have photos lined up for it yet?`;
      }
      return `${greeting} Saw your new listing${street ? ` on ${street}` : ""} went live, it looks great! Congrats!`;
    case "news": {
      const what =
        news?.kind === "sold" ? "closed" : news?.kind === "pending" ? "went pending" : "went under contract";
      const newsGreeting = name ? `Hey there ${firstName(name)},` : "Hey there,";
      const home = street ? `${street} property` : "property";
      return `${newsGreeting} saw that your ${home} ${what} the other day, congrats!!${news?.shot ? " Glad I got to shoot that one!" : ""}`;
    }
    case "price_cut":
      return `${greeting} Saw the price change${street ? ` on ${street}` : ""}. If you want to try some new photos to get fresh eyes on it, I'd love to shoot it for you!`;
    case "quiet":
      return isClient
        ? `${greeting} Hope things are going great! Just checking in, I'm around whenever your next listing comes up.`
        : `${greeting} Lukas here, the photographer. No rush on anything, just staying on your radar for whenever your next listing comes up. Hope things are going well!`;
  }
}

function oldDroneOffer(
  name: string | null,
  address: string | null,
  town: string,
  when: string | null
): string {
  const greeting = hey(name);
  const street = address ? naturalStreetName(address) : null;
  const target = address !== null;
  return target
    ? when
      ? `${greeting} I'm going to be in ${town} ${when} and noticed ${street ? `${street}` : "your listing"} doesn't have any drone shots yet. Want me to grab some while I'm over there? Complimentary, I'd love to help you out!`
      : `${greeting} Noticed ${street ? `${street}` : "your listing"} doesn't have any drone shots yet. I'm doing some complimentary drone shots around ${town} this week, want me to grab some for you?`
    : when
      ? `${greeting} I'm going to be in ${town} ${when}, thought I'd check in and say hi. While I'm over there, do you have any properties that need some complimentary drone shots done? I'd love to help you out if so!`
      : `${greeting} Thought I'd check in and say hi. I'm doing some complimentary drone shots around ${town} this week, do you have any properties that could use some? I'd love to help you out if so!`;
}

/** The old replaceAll renderer's values for the tokens the DB copy used. */
function oldRender(
  body: string,
  values: { name: string | null; address: string | null; city: string | null }
): string {
  return body
    .replaceAll("{{firstName}}", firstName(values.name) ?? "there")
    .replaceAll("{{street}}", naturalStreetName(values.address) ?? "your property")
    .replaceAll("{{city}}", values.city ?? "your area");
}

function oldSavedContactCheckIn(name: string | null): string {
  const first = name?.trim().split(/\s+/)[0];
  return `Hey${first ? ` ${first}` : ""}, it's Lukas, the photographer. Hope your fall's going well! Anything coming up I can help with?`;
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

// Back on the market
for (const [name, address] of [
  [AGENT.name, LISTING.address],
  [null, null],
  [AGENT.name, null],
] as const) {
  check(
    `backOnMarket ${name ?? "no name"} / ${address ?? "no address"}`,
    oldBackOnMarket(name, address),
    FEED_TEMPLATE_NAMES.backOnMarket,
    { agent: { name }, listing: address ? { address } : null }
  );
}

// Opened, bounced (constant)
check(
  "openedBounced",
  "Hey! Not sure if that link came through alright. Here are a couple of my favorite recent shoots, happy to send pricing too if helpful!",
  FEED_TEMPLATE_NAMES.openedBounced,
  { agent: AGENT }
);

// Near a shoot: each distance wording, with and without a street/name.
for (const distance of ["a few blocks from", "just down the road from", "not far from"]) {
  for (const [name, address] of [
    [AGENT.name, LISTING.address],
    [null, null],
  ] as const) {
    check(
      `nearShoot ${distance} / ${name ?? "no name"} / ${address ?? "no address"}`,
      oldNearShoot(name, address, distance),
      FEED_TEMPLATE_NAMES.nearShoot,
      { agent: { name }, listing: address ? { address } : null, distance }
    );
  }
}

// Opened, no reply (constant)
check(
  "openedNoReply",
  "Anything in the pipeline for the rest of the year? I'd love to include complimentary drone shots on a property if so!",
  FEED_TEMPLATE_NAMES.openedNoReply,
  { agent: AGENT }
);

// Photo offer replies
for (const [name, address] of [
  [AGENT.name, LISTING.address],
  [null, null],
] as const) {
  check(
    `photoOfferReplies ${name ?? "no name"} / ${address ?? "no address"}`,
    oldPhotoOfferReply(name, address),
    FEED_TEMPLATE_NAMES.photoOfferReplies,
    { agent: { name }, listing: address ? { address } : null }
  );
}

// Photo touch-ups: both branches, with and without a street.
for (const cut of [true, false]) {
  for (const [name, address] of [
    [AGENT.name, LISTING.address],
    [null, null],
  ] as const) {
    check(
      `photoTouchUps cut=${cut} / ${name ?? "no name"} / ${address ?? "no address"}`,
      oldPhotoTouchUp(name, address, cut),
      FEED_TEMPLATE_NAMES.photoTouchUps,
      { agent: { name }, listing: address ? { address } : null, priceCut: cut }
    );
  }
}

// Virtual staging
for (const [name, address] of [
  [AGENT.name, LISTING.address],
  [null, null],
] as const) {
  check(
    `staging ${name ?? "no name"} / ${address ?? "no address"}`,
    oldStaging(name, address),
    FEED_TEMPLATE_NAMES.staging,
    { agent: { name }, listing: address ? { address } : null }
  );
}

// Twilight gift
for (const [name, address] of [
  [AGENT.name, LISTING.address],
  [null, null],
] as const) {
  check(
    `twilight ${name ?? "no name"} / ${address ?? "no address"}`,
    oldTwilight(name, address),
    FEED_TEMPLATE_NAMES.twilightGift,
    { agent: { name }, listing: address ? { address } : null }
  );
}

// Link not opened (constant)
check(
  "unopened",
  "Appreciate you taking the time to check it out.",
  FEED_TEMPLATE_NAMES.unopened,
  { agent: AGENT }
);

// The board's reasons.
const suggestCases: Parameters<typeof oldSuggest>[0][] = [];
for (const comingSoon of [true, false]) {
  for (const [name, address] of [
    [AGENT.name, LISTING.address],
    [null, null],
  ] as const) {
    suggestCases.push({ name, address, reason: "weak_photos", comingSoon });
    suggestCases.push({ name, address, reason: "just_listed", comingSoon });
  }
}
for (const [name, address] of [
  [AGENT.name, LISTING.address],
  [null, null],
] as const) {
  suggestCases.push({ name, address, reason: "samples" });
  suggestCases.push({ name, address, reason: "price_cut" });
  suggestCases.push({ name, address, reason: "quiet", isClient: true });
  suggestCases.push({ name, address, reason: "quiet", isClient: false });
}
for (const kind of ["sold", "pending", "under_contract"] as const) {
  for (const shot of [true, false]) {
    for (const [name, address] of [
      [AGENT.name, LISTING.address],
      [null, null],
    ] as const) {
      suggestCases.push({ name, address, reason: "news", news: { kind, shot } });
    }
  }
}
const SUGGEST_PRESETS = {
  weak_photos: FEED_TEMPLATE_NAMES.weakPhotos,
  samples: FEED_TEMPLATE_NAMES.samples,
  just_listed: FEED_TEMPLATE_NAMES.justListed,
  news: FEED_TEMPLATE_NAMES.news,
  price_cut: FEED_TEMPLATE_NAMES.priceCut,
  quiet: FEED_TEMPLATE_NAMES.checkIn,
} as const;
for (const c of suggestCases) {
  check(
    `suggest ${c.reason}${c.comingSoon != null ? ` comingSoon=${c.comingSoon}` : ""}${
      c.news ? ` ${c.news.kind} shot=${c.news.shot}` : ""
    }${c.isClient != null ? ` client=${c.isClient}` : ""} / ${c.name ?? "no name"} / ${c.address ?? "no address"}`,
    oldSuggest(c),
    SUGGEST_PRESETS[c.reason],
    {
      agent: { name: c.name },
      listing: c.address ? { address: c.address } : null,
      comingSoon: c.comingSoon ?? false,
      isClient: c.isClient ?? false,
      newsKind: c.news?.kind ?? null,
      newsShot: c.news?.shot ?? false,
    }
  );
}

// Drone offers: listing or not, a dated trip or home, with and without a name.
for (const when of ["on Thursday", "today", null]) {
  for (const address of [LISTING.address, null]) {
    for (const name of [AGENT.name, null]) {
      check(
        `droneOffers when=${when ?? "home"} / ${address ? "listing" : "no listing"} / ${name ?? "no name"}`,
        oldDroneOffer(name, address, "Eugene", when),
        FEED_TEMPLATE_NAMES.droneOffers,
        {
          agent: { name },
          listing: address ? { address } : null,
          town: "Eugene",
          visitWhen: when,
        }
      );
    }
  }
}

// A named listing with no street address still takes the listing branch.
check(
  "droneOffers listing without a street",
  oldDroneOffer(AGENT.name, "", "Eugene", null),
  FEED_TEMPLATE_NAMES.droneOffers,
  { agent: { name: AGENT.name }, listing: { address: null }, town: "Eugene", visitWhen: null }
);

// DB-reading feeds: their code FALLBACK against the engine rendering of the
// same wording.
const dbCases = [
  { name: AGENT.name, address: null, city: "Eugene" },
  { name: null, address: null, city: null },
  { name: AGENT.name, address: LISTING.address, city: "Eugene" },
] as const;
for (const c of dbCases) {
  for (const name of [
    FEED_TEMPLATE_NAMES.droneBooking,
    FEED_TEMPLATE_NAMES.flyersBooking,
    FEED_TEMPLATE_NAMES.coldNewListing,
    FEED_TEMPLATE_NAMES.coldNearShoot,
    FEED_TEMPLATE_NAMES.coldInArea,
    FEED_TEMPLATE_NAMES.coldShowcase,
    FEED_TEMPLATE_NAMES.coldSamples,
    FEED_TEMPLATE_NAMES.coldVideo,
    FEED_TEMPLATE_NAMES.coldTurnaround,
    FEED_TEMPLATE_NAMES.coldSoft,
  ]) {
    const body = templates.get(name)!;
    check(
      `${name} / ${c.name ?? "no name"} / ${c.address ?? "no address"} / ${c.city ?? "no city"}`,
      oldRender(body, c),
      name,
      {
        agent: { name: c.name, homeCity: c.city },
        listing: c.address ? { address: c.address, city: c.city } : null,
      }
    );
  }
}

// Saved contact's plain check-in (the non-flyers branch).
for (const name of [AGENT.name, null]) {
  check(
    `savedContactCheckIn ${name ?? "no name"}`,
    oldSavedContactCheckIn(name),
    FEED_TEMPLATE_NAMES.savedContactCheckIn,
    { agent: { name } }
  );
}

// The board's entry point: reason → preset, and the address-only fallback for
// a home booked without a listing row.
const fakePresets: Map<string, FeedPreset> = new Map(
  [FEED_TEMPLATE_NAMES.news, FEED_TEMPLATE_NAMES.checkIn].map((name) => [
    name,
    {
      name,
      presetId: "preset",
      secondMessage: null,
      variants: [
        {
          presetId: "preset",
          variantId: "variant",
          label: "A",
          body: templates.get(name)!,
          market: null,
          skipSecondMessage: false,
        },
      ],
      rotation: new Map(),
    },
  ])
);
assert.equal(
  suggestFollowUpText(
    {
      agent: AGENT as never,
      reason: "news",
      listing: null,
      address: LISTING.address,
      news: { kind: "sold", shot: true },
      isClient: false,
    },
    fakePresets,
    new Map(),
    null as never
  ),
  oldSuggest({ name: AGENT.name, address: LISTING.address, reason: "news", news: { kind: "sold", shot: true } }),
  "suggestFollowUpText news with address only"
);
assert.equal(
  suggestFollowUpText(
    { agent: AGENT as never, reason: "quiet", listing: null, address: null, isClient: true },
    fakePresets,
    new Map(),
    null as never
  ),
  oldSuggest({ name: AGENT.name, address: null, reason: "quiet", isClient: true }),
  "suggestFollowUpText quiet client"
);
passed += 2;

console.log(`feed copy equivalence: ${passed}/${passed} passing`);
