import { Suspense } from "react";
import { listingCountsByAgent, listingDatesByAgent } from "@/app/agents/actions";
import { AgentsSkeleton } from "@/app/agents/loading";
import { getMarkets } from "@/lib/marketsData";
import { withDriveLines } from "@/lib/driveLines";
import { conversationRouteForPhone } from "@/lib/imessageInbox";
import { getFollowUpBoard } from "./data";
import type { InboxRoute } from "./FollowUpList";
import { buildFeeds, getOfferFeeds } from "./feeds";
import { FollowUpList } from "./FollowUpList";

/**
 * Everyone Lukas knows who is due to hear from him, as feeds: one tab per
 * reason or offer (see feeds/index.ts and getFollowUpBoard). Its own page so it can take Pipeline's
 * place next to Leads on mobile — the work is keeping relationships warm now,
 * not moving properties through stages.
 */
export default function FollowUpPage() {
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      <Suspense fallback={<AgentsSkeleton />}>
        <FollowUpContent />
      </Suspense>
    </main>
  );
}

async function FollowUpContent() {
  const [board, offers, counts, dates, mk] = await Promise.all([
    getFollowUpBoard(),
    getOfferFeeds(),
    listingCountsByAgent(),
    listingDatesByAgent(),
    getMarkets(),
  ]);
  // Every feed listing gets its drive lines here, on the server, so the
  // ListingRow cards and their modals show the same line as the Leads page.
  const feeds = buildFeeds(board, offers).map((feed) => ({
    ...feed,
    groups: feed.groups.map((group) => ({
      ...group,
      items: group.items.map((item) => ({
        ...item,
        listing: item.listing ? withDriveLines(item.listing, mk) : null,
      })),
    })),
  }));

  // Agents already talking to a LeadFinder line get their Text button routed
  // to that inbox conversation instead of an sms: link. One small lookup per
  // distinct phone on the page; a failed lookup just keeps the sms: link.
  const phoneByAgent = new Map<string, string>();
  for (const feed of feeds)
    for (const group of feed.groups)
      for (const item of group.items) if (item.agent.phone) phoneByAgent.set(item.agent.id, item.agent.phone);
  const routes: Record<string, InboxRoute> = {};
  await Promise.all(
    [...phoneByAgent].map(async ([agentId, phone]) => {
      const route = await conversationRouteForPhone(phone).catch(() => ({ lineId: null }) as const);
      if (route.lineId) routes[agentId] = route;
    })
  );

  return (
    <>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Follow up</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Agents you know with a reason to hear from you, one feed per reason. Nobody shows up within 10 days of your
          last text, and each follow-up that goes unanswered doubles the wait.
        </p>
      </header>
      <FollowUpList feeds={feeds} upcoming={board.upcoming} stats={board.stats} counts={counts} dates={dates} routes={routes} />
    </>
  );
}
