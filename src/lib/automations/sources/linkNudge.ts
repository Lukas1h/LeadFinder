import { agentMarkets } from "@/lib/agentMarket";
import { openedBouncedCandidates } from "@/app/follow-up/feeds/bounced";
import { openedNoReplyCandidates } from "@/app/follow-up/feeds/opened";
import { shortDate } from "@/app/follow-up/feeds/shared";
import { unopenedLinkCandidates } from "@/app/follow-up/feeds/unopened";
import type { LinkSentCandidate } from "@/app/follow-up/feeds/shared";
import type { AutomationSource, FactDef, SourceItem } from "../spec";

/**
 * The three "Portfolio link" feeds as one automation source: agents who got
 * the portfolio link 3–21 days ago and either didn't open it, opened it without
 * replying, or opened it and bounced. The candidate logic lives in the feed
 * modules (`openedNoReplyCandidates`, `unopenedLinkCandidates`,
 * `openedBouncedCandidates`) so the feed and the automation see the same people
 * and exclusions.
 *
 * The cards render with `{ agent, market: agentMarkets().get(agent.id) ?? null,
 * markets }`, so `renderExtras` carries that same agent market.
 */
const DAY = 24 * 60 * 60 * 1000;

const FACTS: FactDef[] = [
  {
    name: "opened",
    type: "boolean",
    description: "The agent opened their portfolio link.",
  },
  {
    name: "engagement",
    type: "string",
    description: "Portfolio engagement: bounced if they barely looked, engaged if they really viewed it, null if never opened.",
    values: ["bounced", "engaged"],
  },
  {
    name: "daysSinceLink",
    type: "number",
    description: "Days since the Portfolio link text was sent.",
  },
];

function daysSince(nowMs: number, at: Date): number {
  return Math.max(0, Math.floor((nowMs - at.getTime()) / DAY));
}

export const linkNudgeSource: AutomationSource = {
  key: "link_nudge",
  label: "Portfolio link nudge",
  description:
    "Agents who got the Portfolio link text 3–21 days ago and either never opened it, opened it without replying, or opened it and bounced.",
  facts: FACTS,
  params: [],
  async load(_params, now): Promise<SourceItem[]> {
    const nowMs = now.getTime();
    const [unopened, openedNoReply, bounced] = await Promise.all([
      unopenedLinkCandidates(nowMs),
      openedNoReplyCandidates(nowMs),
      openedBouncedCandidates(nowMs),
    ]);
    const ids = [
      ...new Set([
        ...unopened.map((c) => c.agent.id),
        ...openedNoReply.map((c) => c.agent.id),
        ...bounced.map((c) => c.agent.id),
      ]),
    ];
    if (ids.length === 0) return [];
    const markets = await agentMarkets(ids);

    const items: SourceItem[] = [];
    const add = (
      c: LinkSentCandidate,
      opened: boolean,
      engagement: "bounced" | "engaged" | null,
      labelTail: string
    ) => {
      items.push({
        agentId: c.agent.id,
        listingId: null,
        dedupeKey: `link:${c.messageSendId}`,
        label: `Link sent ${shortDate(c.sentAt)}, ${labelTail}`,
        facts: {
          opened,
          engagement,
          daysSinceLink: daysSince(nowMs, c.sentAt),
        },
        renderExtras: { market: markets.get(c.agent.id) ?? null },
      });
    };
    for (const c of unopened) add(c, false, null, "not opened");
    for (const c of openedNoReply) add(c, true, "engaged", "opened, no reply");
    for (const c of bounced) add(c, true, "bounced", "opened but barely looked");
    return items;
  },
};
