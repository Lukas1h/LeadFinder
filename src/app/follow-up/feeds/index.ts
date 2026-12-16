import { connection } from "next/server";
import type { FollowUpBoard, FollowUpItem, FollowUpReason } from "../data";
import { getDroneOffers } from "../droneOffers";
import { getBackOnMarketGroup } from "./backOnMarket";
import { getGraphicsGroups } from "./graphics";
import { getPhotoTouchUpGroups } from "./photoTouchUps";
import { byPriority } from "./shared";
import { FEED_STATS_DAYS, getFeedStats, type FeedStats } from "./stats";
import { getStagingGroup } from "./staging";
import { getTwilightGiftGroup } from "./twilightGifts";
import { getUnopenedLinkGroup } from "./unopened";
import { getOpenedNoReplyGroup } from "./opened";
import { getOpenedBouncedGroup } from "./bounced";
import { getSavedContactGroup } from "./savedContact";
import { getDroneBookingGroup } from "./droneBooking";
import { getFlyersBookingGroup } from "./flyersBooking";
import { getFlyersUnopenedGroup } from "./flyersUnopened";
import { getPhotoOfferRepliesGroup } from "./photoOfferReplies";
import { getNearShootGroup } from "./nearShoot";
import { COLD_FEED_BLURBS, COLD_FEED_TITLES, getColdFollowUpGroups } from "./coldFollowUps";
import { COLD_FEED_KEYS, type ColdFeedKey } from "@/lib/coldFollowUp/pool";
import { agentsInActiveAutomation } from "@/lib/automations/active";
import { feedAllows, loadFeedHistory, type FeedHistory } from "./history";
import type { FeedGroup, FeedItem, FollowUpFeed, FollowUpFeedKey } from "./types";

/**
 * Archived tabs (Lukas, 2026-11-30): left in buildFeeds and their modules, but
 * not shown, and the offer data only they use isn't fetched. Take a key out of
 * this set to bring its tab back.
 */
export const ARCHIVED_FEEDS: ReadonlySet<FollowUpFeedKey> = new Set<FollowUpFeedKey>([
  "new_listings",
  "relaunch",
  "twilight_gift",
  "staging",
  "drone",
  "check_ins",
]);
const live = (key: FollowUpFeedKey) => !ARCHIVED_FEEDS.has(key);
const noGroup = (): FeedGroup => ({ title: "", items: [], heldBack: 0 });

export type { FeedGroup, FeedItem, FollowUpFeed, FollowUpFeedKey } from "./types";

/** The offer feeds: the ones not found by the board. Fetched alongside it, then merged by buildFeeds. */
export interface OfferFeeds {
  touchUps: FeedGroup[];
  backOnMarket: FeedGroup;
  twilight: FeedGroup;
  staging: FeedGroup;
  unopened: FeedGroup;
  openedNoReply: FeedGroup;
  openedBounced: FeedGroup;
  savedContact: FeedGroup;
  photoOfferReplies: FeedGroup;
  nearShoot: FeedGroup;
  droneBooking: FeedGroup;
  flyersBooking: FeedGroup;
  flyersUnopened: FeedGroup;
  graphics: FeedGroup[];
  drone: FeedGroup[];
  /** One group list per cold feed key (per pitch); buildFeeds appends each as its own "Cold" tab. */
  cold: Record<ColdFeedKey, FeedGroup[]>;
  stats: Map<string, FeedStats>;
  /** Passes and who's already had each feed's text (history.ts), applied to every feed in buildFeeds. */
  history: FeedHistory;
  /** Agents with an active automation run (lib/automations/active.ts): hidden from every feed in buildFeeds. */
  activeAutomation: Set<string>;
}

export async function getOfferFeeds(): Promise<OfferFeeds> {
  // Before anything below reads Date.now(): request-time rendering has to be
  // established before any of these parallel branches touch the clock, or
  // whichever gets there first (not necessarily this one) fails the build.
  await connection();
  const [touchUps, backOnMarket, staging, unopened, openedNoReply, openedBounced, savedContact, photoOfferReplies, nearShoot, droneBooking, flyersBooking, flyersUnopened, graphics, drone, cold, stats, history, activeAutomation] = await Promise.all([
    live("relaunch") ? getPhotoTouchUpGroups() : [],
    live("relaunch") ? getBackOnMarketGroup() : noGroup(),
    live("staging") ? getStagingGroup() : noGroup(),
    getUnopenedLinkGroup(),
    getOpenedNoReplyGroup(),
    getOpenedBouncedGroup(),
    getSavedContactGroup(),
    getPhotoOfferRepliesGroup(),
    getNearShootGroup(),
    getDroneBookingGroup(),
    getFlyersBookingGroup(),
    getFlyersUnopenedGroup(),
    getGraphicsGroups(),
    live("drone") ? getDroneOffers() : [],
    getColdFollowUpGroups(),
    getFeedStats(),
    loadFeedHistory(),
    agentsInActiveAutomation(),
  ]);
  // A twilight gift is for an agent with nothing better on offer: not someone already in Relaunch.
  const relaunching = new Set([...touchUps, backOnMarket].flatMap((g) => g.items.map((e) => e.agent.id)));
  const twilight = live("twilight_gift") ? await getTwilightGiftGroup(relaunching) : noGroup();
  return {
    touchUps,
    backOnMarket,
    twilight,
    staging,
    unopened,
    openedNoReply,
    openedBounced,
    savedContact,
    photoOfferReplies,
    nearShoot,
    droneBooking,
    flyersBooking,
    flyersUnopened,
    graphics,
    drone: drone.map((g) => ({
      title: g.title,
      heldBack: g.heldBack,
      // Named-listing offers first (droneOffers.ts), then Lukas's priority within each half.
      items: [
        ...byPriority(g.items.filter((e) => e.listing).map((e) => ({ ...e, editorHref: null }))),
        ...byPriority(g.items.filter((e) => !e.listing).map((e) => ({ ...e, editorHref: null }))),
      ],
    })),
    cold,
    stats,
    history,
    activeAutomation,
  };
}

/**
 * Every feed, in tab order: the reasons strongest first, the offers, the
 * plain check-ins last. Within a board feed the board's own order holds (it
 * already ranks by Lukas's volume/price/location priority); the offer feeds
 * sort by the same priority themselves. A feed with nobody in it is left out,
 * and an offer never repeats a listing a board feed already shows.
 *
 * Cut 2026-10-21: warm agents' "just checking in" and their good-photo "just
 * listed" (the board no longer raises either), and the separate Price cuts
 * and Photo touch-ups tabs, which were the same moment and now share Relaunch.
 */
export function buildFeeds(board: Pick<FollowUpBoard, "today" | "later">, offers: OfferFeeds): FollowUpFeed[] {
  const due = [...board.today, ...board.later];
  // Listings a shown board tab already carries; an archived tab's don't count.
  const boardFeed = (r: FollowUpReason): FollowUpFeedKey | null =>
    r === "weak_photos" || r === "just_listed" ? "new_listings" : r === "price_cut" ? "relaunch" : r === "quiet" ? "check_ins" : null;
  const shown = new Set(
    due.flatMap((e) => {
      const key = boardFeed(e.reason);
      return e.listing && (!key || live(key)) ? [e.listing.id] : [];
    })
  );
  const group = (title: string, match: (e: FollowUpItem) => boolean): FeedGroup => ({
    title,
    heldBack: 0,
    items: due.filter(match).map(fromBoard),
  });
  const reason = (...reasons: FollowUpReason[]) => (e: FollowUpItem) => reasons.includes(e.reason);
  const notShown = (g: FeedGroup): FeedGroup => ({
    ...g,
    items: g.items.filter((e) => !e.listing || !shown.has(e.listing.id)),
  });
  const [touchUpCuts, touchUpSitting] = offers.touchUps;
  const boardCuts = group("Price cut", reason("price_cut"));

  const feeds: FollowUpFeed[] = [
    {
      key: "new_listings",
      title: "New listings",
      blurb: "They just put up a listing and you haven’t been in touch since. Weak photos first: that one is work. Good-photo listings only show for clients and interested agents.",
      groups: [group("Weak photos", reason("weak_photos")), group("Just listed", reason("just_listed"))],
    },
    {
      key: "relaunch",
      title: "Relaunch",
      blurb:
        "A listing that isn’t selling: back on the market after a deal fell through, a price cut, or sitting 3+ weeks with weak photos. Offer one edited photo as a demo, then the reshoot.",
      groups: [
        notShown(offers.backOnMarket),
        {
          title: "Price cut",
          heldBack: (touchUpCuts?.heldBack ?? 0) + boardCuts.heldBack,
          items: byPriority([...boardCuts.items, ...(touchUpCuts ? notShown(touchUpCuts).items : [])]),
        },
        ...(touchUpSitting ? [notShown(touchUpSitting)] : []),
      ],
    },
    {
      key: "photo_offer_replies",
      title: "Photo offer replies",
      blurb:
        "They answered your text offering to shoot a listing, then the conversation stopped: nothing either way for 3+ days. The listing is still for sale and nobody's booked you, so check back on it.",
      groups: [offers.photoOfferReplies],
    },
    {
      key: "near_shoot",
      title: "Shot one near you",
      blurb:
        "Warm and interested agents with a listing for sale near a home you shot in the last 30 days (within a mile in town, 3 miles in the country). Text them a photo from that shoot: fresh local work is a real reason to reach out.",
      groups: [notShown(offers.nearShoot)],
    },
    {
      key: "samples",
      title: "Samples",
      blurb: "You emailed samples two to six weeks ago and neither of you has said anything since.",
      groups: [group("No word since the samples", reason("samples"))],
    },
    {
      key: "unopened",
      title: "Link not opened",
      blurb:
        "They replied and got your portfolio link 3+ days ago, but never opened it. They wanted to see your work and haven’t yet, so a quick nudge.",
      groups: [offers.unopened],
    },
    {
      key: "opened_no_reply",
      title: "Opened, no reply",
      blurb:
        "They got your portfolio link 3+ days ago and opened it, but haven’t said anything since. Thank them for looking and offer a first-time discount on their next listing.",
      groups: [offers.openedNoReply],
    },
    {
      key: "opened_bounced",
      title: "Opened, bounced",
      blurb:
        "They got your portfolio link 3+ days ago and opened it, but left within seconds. A light check that the link came through, with a couple of recent shoots and pricing.",
      groups: [offers.openedBounced],
    },
    {
      key: "saved_contact",
      title: "Saved your contact, quiet 3 weeks",
      blurb:
        "Agents who saved your contact from their portfolio page, with no texts either way in 3 weeks. A friendly check-in so you’re the one they think of for the next listing.",
      groups: [offers.savedContact],
    },
    {
      key: "congrats",
      title: "Congrats",
      blurb: "A listing of theirs, or a home you shot, went under contract or closed since you were last in touch.",
      groups: [
        group("Homes you shot", (e) => e.reason === "news" && e.label.endsWith("you shot it")),
        group("Their sales", (e) => e.reason === "news" && !e.label.endsWith("you shot it")),
      ],
    },
    {
      key: "drone_booking",
      title: "Free drone with booking",
      blurb:
        "Warm and interested agents you’ve texted before and haven’t been in touch with for 3+ weeks. Free drone with any shoot booked through December. Biggest agents first: most deals a year, then highest average price.",
      groups: [offers.droneBooking],
    },
    {
      key: "flyers_booking",
      title: "Free flyers with booking",
      blurb:
        "Warm and interested agents you’ve texted before and haven’t been in touch with for 3+ weeks. 100 free custom flyers with any shoot booked until February. Agents at the big brokerages (RE/MAX, Keller Williams, Compass, …) are left out: their office already prints for them. Biggest agents first.",
      groups: [offers.flyersBooking],
    },
    {
      key: "flyers_unopened",
      title: "Free flyers for portfolio link not opened",
      blurb:
        "The same agents as Link not opened (got their portfolio link 3–21 days ago and never opened it), offered 100 free custom flyers with any shoot booked until February instead of a nudge. Agents already offered the flyers, or at the big brokerages, are left out.",
      groups: [offers.flyersUnopened],
    },
    {
      key: "twilight_gift",
      title: "Twilight gift",
      blurb:
        "Warm and interested agents whose newest listing already has good photos. Make a twilight version of the front photo (it opens in the editor on the sunset preset), then offer it. A yes is what turns warm into interested.",
      groups: [notShown(offers.twilight)],
    },
    {
      key: "staging",
      title: "Virtual staging",
      blurb:
        "Warm and interested agents with a vacant listing. Offer to virtually stage one photo (done outside the app) as a free demo of how the space could look furnished.",
      groups: [notShown(offers.staging)],
    },
    {
      key: "graphics",
      title: "Graphics",
      blurb:
        "Homes you shot that just went live or just changed status: a \u201cjust listed\u201d or \u201cjust sold\u201d moment worth a graphic. You make it yourself; the caption is a starting point.",
      groups: offers.graphics,
    },
    {
      key: "drone",
      title: "Drone shots",
      blurb:
        "Agents you know near where you’re already driving, who haven’t had the offer yet. One free shoot each. To email it instead, pick the “Follow-up: free drone shots” template.",
      groups: offers.drone,
    },
    {
      key: "check_ins",
      title: "Check-ins",
      blurb:
        "Interested agents and clients with nothing new: 2 weeks since you last talked for interested, 4 for clients, doubling with each follow-up that goes unanswered. Warm agents only come back for a reason or an offer.",
      muted: true,
      groups: [group("Gone quiet", reason("quiet"))],
    },
    // Cold follow-ups last, after every warm feed: agent never answered the
    // first text, so the card leads with an excuse and carries the pitch as a
    // second text. One tab per pitch (coldFollowUps.ts,
    // lib/coldFollowUp/messages.ts), with the excuse as a group inside it.
    ...COLD_FEED_KEYS.map(
      (key): FollowUpFeed => ({
        key,
        title: COLD_FEED_TITLES[key],
        blurb: COLD_FEED_BLURBS[key],
        cold: true,
        groups: offers.cold[key],
      })
    ),
  ];
  return feeds
    .filter((f) => live(f.key))
    .map((f) => {
      const s = offers.stats.get(f.key);
      return {
        ...f,
        groups: f.groups
          // In an active automation run, passed on this feed, already sent its text, or never texted (history.ts).
          .map((g) => ({
            ...g,
            items: g.items.filter(
              (e) => !offers.activeAutomation.has(e.agent.id) && feedAllows(offers.history, f.key, e)
            ),
          }))
          .filter((g) => g.items.length > 0 || g.heldBack > 0),
        ...(s ? { stats: { ...s, days: FEED_STATS_DAYS } } : {}),
      };
    })
    // An empty feed still shows when it has a track record: its numbers are
    // how he decides which feeds are worth working.
    .filter((f) => f.groups.length > 0 || (f.stats?.reached ?? 0) > 0);
}

function fromBoard(e: FollowUpItem): FeedItem {
  return {
    agent: e.agent,
    lastReplyAt: e.lastReplyAt,
    label: e.label,
    suggestion: e.suggestion,
    messages: e.messages,
    secondText: e.messages.slice(1).join("\n\n") || null,
    listing: e.listing,
    // The listing-photo reasons are the ones a touch-up could answer too.
    editorHref:
      e.listing && (e.reason === "weak_photos" || e.reason === "price_cut") ? `/photo-editor?listing=${e.listing.id}` : null,
    address: e.address,
    city: e.city,
  };
}
