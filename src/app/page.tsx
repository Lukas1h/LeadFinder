import { Fragment, Suspense } from "react";
import { PartyPopper, ChevronRight } from "lucide-react";
import { AgentLeadCard } from "./AgentLeadCard";
import { LeadActions } from "./LeadActions";
import { RefreshButton } from "./RefreshButton";
import { ImportListingButton } from "./ImportListingButton";
import { PassAllListingsButton } from "./PassAllListingsButton";
import { NewBadge, PhotoScoreBadge, ComingSoonBadge, PriceCutBadge, FewPhotosBadge, AgentDeclinedBadge, AgentIgnoredBadge, AgentSignalBadges, OfficeClientBadge, UnscoredBadge } from "./badges";
import { NearShootBadge } from "./NearShootBadge";
import { milesLabel } from "@/lib/nearShoots";
import { shortDate } from "@/app/follow-up/feeds/shared";
import { FEW_PHOTOS_THRESHOLD, isUnscored } from "@/lib/pipeline";
import { isBuilderListing, LEAD_SECTION_LABELS, LEAD_SECTION_ORDER, type LeadSection } from "@/lib/leadSections";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import { LeadsSkeleton } from "./loading";
import Link from "next/link";
import { FAR_SECTION_LABEL, getLeadsBoard, type LeadGroup } from "./leads-data";
import { getMarkets } from "@/lib/marketsData";
import { NEW_AGENT_SECTION_LABEL, getNewAgentLeads } from "@/lib/newAgents";
import { UNASSIGNED } from "@/lib/markets";
import { getAutoOutreachStatus } from "@/lib/autoOutreach/status";
import { AutoOutreachPanel } from "./AutoOutreachPanel";

// Server Action timeouts are controlled by the maxDuration of the page
// they're invoked from — triggerManualSync (RefreshButton's action, in
// ./actions.ts) needs headroom for fetchAgentInfo's retry/timeout budget
// in src/lib/zillapi.ts, same reasoning as the cron route's maxDuration.
// Raised from 60 to 300 on 2026-09-10 after real cron runs came in at
// 42-62s with zero photo-scoring work (Zillapi's own listing-search
// latency alone), leaving no margin once Gemini scoring is added on top —
// Hobby plan's actual ceiling (with Fluid compute, on by default) is 300s,
// not 60; the old 60 was an unnecessarily tight self-imposed limit, and
// raising it is free since Vercel bills active CPU time, not wall-clock
// time spent waiting on Zillapi/Gemini.
export const maxDuration = 300;

/**
 * This many recent leads without a score means scoring itself is broken, not
 * that a few photos failed to download (a normal day leaves one at most).
 */
const SCORING_DOWN_COUNT = 10;

/**
 * How many cards a section renders before "Show N more". The page was 13 MB
 * with all ~550 cards on it (each is a dozen kilobytes of markup plus its
 * data), and every Pass or Text re-renders the lot. Sections are sorted most
 * worth texting first, so the first sixty are several days of work; the rest
 * are one tap away (?show=backup), and Unlikely, which starts folded shut
 * anyway, renders nothing until asked.
 */
const SECTION_LIMIT = 60;
/** The board's sections top to bottom: "far" is the Farther than 2 hours group (leads-data.ts). */
const DISPLAY_ORDER: (LeadSection | "far")[] = ["photo", "video", "backup", "far", "texted", "unlikely"];

/**
 * "2026-11-24" → "Licensed Nov 24". Parsed as a local date at noon so the
 * timezone can't shift it to the day before.
 */
function licensedLine(licensedOn: string | null): string | null {
  if (!licensedOn) return null;
  const [year, month, day] = licensedOn.split("-").map(Number);
  if (!year || !month || !day) return null;
  return `Licensed ${shortDate(new Date(year, month - 1, day, 12))}`;
}

type LeadsSearchParams = Promise<{ show?: string | string[]; market?: string | string[] }>;

/** Brand-new licensees, one card each. Shown on both the hand-texting board
 *  and under an automated market's sending panel. */
function NewAgentsSection({ newAgents }: { newAgents: Awaited<ReturnType<typeof getNewAgentLeads>> }) {
  return (
    <section>
      <details className="group/details" open>
        <summary className="flex items-center justify-between gap-2 text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3 cursor-pointer select-none list-none">
          <span className="flex items-center gap-1">
            <ChevronRight className="size-4 transition-transform group-open/details:rotate-90" />
            {NEW_AGENT_SECTION_LABEL} ({newAgents.length})
          </span>
        </summary>
        <div className="flex flex-col gap-4 mt-3">
          {newAgents.map((a) => (
            <AgentLeadCard
              key={a.agent.id}
              agent={a.agent}
              agentName={a.agent.name}
              brokerName={a.agent.brokerage}
              contactLine={null}
              badges={<Badge variant="outline">New license</Badge>}
              facts={[licensedLine(a.licensedOn), a.place].filter((f): f is string => !!f)}
              actions={
                <LeadActions
                  listingId=""
                  agentLeadId={a.agent.id}
                  agentName={a.agent.name}
                  agentPhone={a.agent.phone}
                  agentEmail={a.agent.email}
                />
              }
            />
          ))}
        </div>
      </details>
    </section>
  );
}

export default function LeadsPage({ searchParams }: { searchParams: LeadsSearchParams }) {
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      {/* searchParams is request-time data, so it's read below this boundary. */}
      <Suspense fallback={<LeadsSkeleton />}>
        <LeadsContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function LeadsContent({ searchParams }: { searchParams: LeadsSearchParams }) {
  // Deliberately NOT "use cache" — this is a single-user internal tool with
  // no real traffic to serve from a shared cache, and every "use cache"
  // page here was racking up billed Vercel ISR writes on every mutation's
  // revalidatePath (see src/app/actions.ts) plus every deploy's prerender.
  // Plain per-request rendering costs nothing extra at this scale and is
  // always correct, no revalidation bookkeeping required.

  const { show, market: marketParam } = await searchParams;
  // Sections asked for in full: ?show=backup, ?show=backup,unlikely.
  const shown = new Set(([] as string[]).concat(show ?? []).flatMap((s) => s.split(",")).filter(Boolean));
  // Markets come from the database now, so the tabs and the ?market= value
  // are read off one index built for this request.
  const mk = await getMarkets();
  // Local is the default tab: most of his work is there, and it keeps the
  // bare "/" he has bookmarked behaving as it always has.
  const market = mk.parse(marketParam) ?? "local";

  // Cards show a handful of each listing's photos; the listing dialog fetches
  // the whole gallery when it opens (see ListingModal).
  const [board, newAgents, autoOutreach] = await Promise.all([
    getLeadsBoard({
      cardPhotosOnly: true,
      market,
    }),
    getNewAgentLeads(market),
    getAutoOutreachStatus(market),
  ]);
  const { sections, near, far, openLeadCount, queuedCount, agentCount, addressById, unscoredCount, marketCounts, newAgentCounts } =
    board;

  // One tab per live market, plus "Other" only when some lead is out of state
  // and in none of them (the count is what tells it apart from a quiet tab).
  const tabs = [...mk.order, ...(marketCounts[UNASSIGNED] > 0 ? [UNASSIGNED] : [])];

  // "Near your shoots" pulls cards out of their normal sections (they stay in
  // `sections` for the iPhone API) and puts the most recently shot first.
  const nearKeys = new Set(near.keys());
  // "Farther than 2 hours" pulls its cards out of Photo/Video/Backup the same
  // way, and sits just above Texted before.
  const farKeys = new Set(far.map((g) => g.key));
  const groupByKey = new Map<string, LeadGroup>();
  for (const key of LEAD_SECTION_ORDER) for (const g of sections[key]) groupByKey.set(g.key, g);
  const nearGroups = [...near.entries()]
    .flatMap(([key, match]) => {
      const group = groupByKey.get(key);
      return group ? [{ group, ...match }] : [];
    })
    .sort(
      (a, b) =>
        b.near.shoot.shotAt.getTime() - a.near.shoot.shotAt.getTime() || a.near.miles - b.near.miles
    );

  function card(g: LeadGroup, nearMatch?: { near: { shoot: { address: string; shotAt: Date }; miles: number } }) {
    const lead = g.best;
    const agent = g.agent;
    const ids = g.entries.map((e) => e.lead.id);

    return (
      <AgentLeadCard
        key={g.key}
        agent={agent}
        agentName={lead.agentName}
        brokerName={lead.brokerName}
        contactLine={g.contactLine}
        lead={lead}
        others={g.entries.slice(1).map((e) => e.lead)}
        badges={
          <Fragment key={lead.id}>
            <NewBadge />
            {g.officeClient && <OfficeClientBadge client={g.officeClient} />}
            {lead.isComingSoon && <ComingSoonBadge />}
            <PriceCutBadge lead={lead} />
            {lead.photoCount != null && lead.photoCount < FEW_PHOTOS_THRESHOLD && (
              <FewPhotosBadge count={lead.photoCount} />
            )}
            {lead.score != null && <PhotoScoreBadge score={lead.score} reasoning={lead.scoreReasoning} />}
            {isUnscored(lead) && <UnscoredBadge />}
            {(isBuilderListing(lead.brokerName) ||
              lead.unlikelyReason?.includes("builder") ||
              lead.unlikelyReason?.includes("corporate_broker") ||
              lead.unlikelyReason?.includes("community_url") ||
              lead.unlikelyReason?.includes("plan_address")) && (
              <Badge variant="outline" title={lead.unlikelyReason ?? undefined}>
                Builder
              </Badge>
            )}
            {nearMatch && (
              <NearShootBadge
                address={nearMatch.near.shoot.address}
                miles={milesLabel(nearMatch.near.miles)}
                date={shortDate(nearMatch.near.shoot.shotAt)}
              />
            )}
            {agent?.relationshipStatus === "declined" && (
              <AgentDeclinedBadge
                agent={agent}
                duplicateAddress={
                  agent.lastContactedListingId ? addressById.get(agent.lastContactedListingId) : undefined
                }
              />
            )}
            {agent?.relationshipStatus === "ignored" && (
              <AgentIgnoredBadge
                agent={agent}
                duplicateAddress={
                  agent.lastContactedListingId ? addressById.get(agent.lastContactedListingId) : undefined
                }
              />
            )}
            {agent && <AgentSignalBadges agent={agent} />}
          </Fragment>
        }
        actions={
          <LeadActions
            key={lead.id}
            listingId={lead.id}
            agentName={lead.agentName}
            agentPhone={lead.agentPhone}
            altPhone={agent?.phone}
            agentEmail={agent?.email}
            address={lead.address}
            city={lead.city}
            passListingIds={ids}
          />
        }
      />
    );
  }

  return (
    <>
      <header className="mb-6 flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Leads</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {agentCount} agent{agentCount === 1 ? "" : "s"} · {openLeadCount} listing
            {openLeadCount === 1 ? "" : "s"}
            {queuedCount > 0 && (
              <>
                {" · "}
                {queuedCount} queued
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-1">
          <ImportListingButton />
          <RefreshButton />
        </div>
      </header>

      {/* One tab per market. The counts are over every market, so a quiet tab
          still shows where the work is. */}
      <nav aria-label="Market" className="mb-6 flex rounded-lg border bg-muted p-1 text-sm">
        {tabs.map((m) => (
          <Link
            key={m}
            href={`/?market=${m}`}
            aria-current={m === market ? "page" : undefined}
            className={`flex-1 whitespace-nowrap rounded-md px-3 py-1.5 text-center transition-colors ${
              m === market
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {mk.label(m)} ({marketCounts[m]})
            {newAgentCounts[m] > 0 && (
              <span
                title={`${newAgentCounts[m]} brand-new agent${newAgentCounts[m] === 1 ? "" : "s"} today`}
                className="ml-1.5 inline-flex items-center rounded-full bg-primary px-1.5 py-px align-middle text-[10px] font-semibold leading-4 text-primary-foreground"
              >
                +{newAgentCounts[m]}
              </span>
            )}
          </Link>
        ))}
      </nav>

      {/* A market with an automated iMessage line shows its sending status and
          queue instead of the hand-texting sections. */}
      {autoOutreach.line ? (
        <div className="flex flex-col gap-8">
          <AutoOutreachPanel status={autoOutreach} marketLabel={mk.label(market)} />
          {newAgents.length > 0 && <NewAgentsSection newAgents={newAgents} />}
        </div>
      ) : (
        <>
          {unscoredCount >= SCORING_DOWN_COUNT && (
            <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
              <p className="font-medium">Photo scoring isn&rsquo;t running</p>
              <p className="mt-1">
                {unscoredCount} recent listings have no photo score, so they&rsquo;re under Photo opportunities whether
                their photos are bad or not. The usual cause is the Gemini account running out of credit:{" "}
                <a href="https://ai.studio/projects" target="_blank" rel="noreferrer" className="underline">
                  top it up
                </a>
                , then tap Refresh and they score themselves.
              </p>
            </div>
          )}

          {openLeadCount === 0 && newAgents.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 text-center py-16 text-muted-foreground">
              <PartyPopper className="size-8" />
              <p>You&rsquo;re all caught up — no new leads in this market.</p>
            </div>
          ) : (
            <div className="flex flex-col gap-8">
              {newAgents.length > 0 && <NewAgentsSection newAgents={newAgents} />}
              {nearGroups.length > 0 && (
                <section>
                  {newAgents.length > 0 && <Separator className="mb-8" />}
                  <details className="group/details" open>
                    <summary className="flex items-center justify-between gap-2 text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3 cursor-pointer select-none list-none">
                      <span className="flex items-center gap-1">
                        <ChevronRight className="size-4 transition-transform group-open/details:rotate-90" />
                        Near your shoots ({nearGroups.length})
                      </span>
                    </summary>
                    <div className="flex flex-col gap-4 mt-3">{nearGroups.map((m) => card(m.group, m))}</div>
                  </details>
                </section>
              )}
              {DISPLAY_ORDER.map((key, index) => {
                const items =
                  key === "far" ? far : sections[key].filter((g) => !nearKeys.has(g.key) && !farKeys.has(g.key));
                if (items.length === 0) return null;
                const isUnlikely = key === "unlikely";
                const all = shown.has(key);
                const visible = all ? items : items.slice(0, isUnlikely ? 0 : SECTION_LIMIT);
                const hidden = items.length - visible.length;
                return (
                  <section key={key}>
                    {(index > 0 || newAgents.length > 0 || nearGroups.length > 0) && (
                      <Separator className="mb-8" />
                    )}
                    <details className="group/details" open={!isUnlikely || all}>
                      <summary className="flex items-center justify-between gap-2 text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3 cursor-pointer select-none list-none">
                        <span className="flex items-center gap-1">
                          <ChevronRight className="size-4 transition-transform group-open/details:rotate-90" />
                          {key === "far" ? FAR_SECTION_LABEL : LEAD_SECTION_LABELS[key]} ({items.length})
                        </span>
                        {isUnlikely && (
                          <PassAllListingsButton listingIds={items.flatMap((g) => g.entries.map((e) => e.lead.id))} />
                        )}
                      </summary>
                      <div className="flex flex-col gap-4 mt-3">
                        {visible.map((g) => card(g))}
                        {hidden > 0 && (
                          <Link
                            href={`/?market=${market}&show=${[...shown, key].join(",")}`}
                            scroll={false}
                            className="self-center rounded-md border px-4 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                          >
                            {visible.length === 0 ? `Show all ${hidden}` : `Show ${hidden} more`}
                          </Link>
                        )}
                      </div>
                    </details>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
    </>
  );
}
