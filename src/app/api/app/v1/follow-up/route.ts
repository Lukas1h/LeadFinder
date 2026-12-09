import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getFollowUpBoard, type FollowUpItem } from "@/app/follow-up/data";
import { buildFeeds, getOfferFeeds, type FeedItem } from "@/app/follow-up/feeds";
import { FOLLOW_UP_GROUPS } from "@/app/follow-up/groups";
import { listingCountsByAgent, listingDatesByAgent } from "@/app/agents/actions";
import { resolveAvgDaysBetweenListings } from "@/app/agents/stats";
import { getMarkets } from "@/lib/marketsData";
import { agentJson, listingJson } from "../serialize";

/**
 * The Follow up page: everyone due to hear from him, strongest reason first,
 * split into today's few and the rest (getFollowUpBoard).
 *
 * `today` and `later` are the page. `news`, `justListed` and `groups` are the
 * same people in the shape app builds from before 2026-10-11 read, so an older
 * build still shows everyone; a newer one ignores them.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const [board, offers, counts, dates, mk] = await Promise.all([
    getFollowUpBoard(),
    getOfferFeeds(),
    listingCountsByAgent(),
    listingDatesByAgent(),
    getMarkets(),
  ]);
  const { today, later, doneToday, dailyTarget, upcoming } = board;
  const feeds = buildFeeds(board, offers);

  // `headline` is the reason, in the words to use ("Pending since Oct 5"). A
  // home he shot that was booked by address alone has no listing, so its
  // address leads the headline instead.
  const item = (e: FollowUpItem) => ({
    agent: agentJson(e.agent),
    lastReplyAt: e.lastReplyAt,
    listing: e.listing ? listingJson(e.listing, "first", mk) : null,
    headline: [e.listing ? null : e.address, e.label].filter(Boolean).join(" · "),
    reason: e.reason,
    suggestion: e.suggestion,
    // Every text to send, first included (links split). Older builds read secondMessage only.
    messages: e.messages,
    secondMessage: e.messages.slice(1).join("\n\n") || null,
    // The card's "N listings · ~Nd between listings", as the web's AgentCard shows.
    listingCount: counts[e.agent.id] ?? 0,
    avgDaysBetweenListings: resolveAvgDaysBetweenListings(e.agent, dates[e.agent.id] ?? []),
  });
  // A feed item in the same shape, with `reason` the feed's key and where to edit its photos.
  const feedItem = (key: string) => (e: FeedItem) => ({
    agent: agentJson(e.agent),
    lastReplyAt: e.lastReplyAt,
    listing: e.listing ? listingJson(e.listing, "first", mk) : null,
    headline: e.label,
    reason: key,
    suggestion: e.suggestion,
    // Every text to send, first included (links split). Older builds read secondMessage only.
    messages: e.messages ?? [e.suggestion, ...(e.secondText ? [e.secondText] : [])].filter(Boolean),
    secondMessage: e.secondText ?? null,
    listingCount: counts[e.agent.id] ?? 0,
    avgDaysBetweenListings: resolveAvgDaysBetweenListings(e.agent, dates[e.agent.id] ?? []),
  });
  const entry = (e: FollowUpItem) => ({ agent: agentJson(e.agent), lastReplyAt: e.lastReplyAt });

  const all = [...today, ...later];
  const by = (...reasons: FollowUpItem["reason"][]) => all.filter((e) => reasons.includes(e.reason));
  const quiet = by("quiet");

  return NextResponse.json({
    today: today.map(item),
    later: later.map(item),
    doneToday,
    dailyTarget,
    // Everyone not due yet and when they will be; dueAt is null once only a listing or sale brings them back.
    upcoming: upcoming.map((u) => ({ agent: agentJson(u.agent), dueAt: u.dueAt, note: u.note })),
    // The page as the web has it since 2026-10-21: one tab per feed (follow-up/feeds), items shaped like
    // today's, and the day/week counter. `today`/`later` above are the same people for builds before that.
    stats: board.stats,
    feeds: feeds.map((f) => ({
      key: f.key,
      title: f.title,
      blurb: f.blurb,
      // A cold follow-up (an agent who never replied to the first text): the app groups these apart. Absent means false on the app's side.
      cold: f.cold ?? false,
      // How the feed has done lately: reach, replies, and warm agents turned interested (feeds/stats.ts).
      stats: f.stats ?? null,
      groups: f.groups.map((g) => ({ title: g.title, heldBack: g.heldBack, items: g.items.map(feedItem(f.key)) })),
    })),
    // The drone feed alone, in the shape builds from before feeds read (2026-10-11 to 10-21).
    droneOffers: (feeds.find((f) => f.key === "drone")?.groups ?? []).map((g) => ({
      title: g.title,
      heldBack: g.heldBack,
      items: g.items.map(feedItem("drone")),
    })),

    news: by("news").map(item),
    justListed: by("weak_photos", "just_listed", "price_cut").map(item),
    groups: [
      { label: "Samples sent, no word", entries: by("samples").map(entry) },
      ...FOLLOW_UP_GROUPS.map(({ label, match }) => ({
        label,
        entries: quiet.filter((e) => match(e.agent)).map(entry),
      })),
    ].filter((g) => g.entries.length > 0),
  });
}
