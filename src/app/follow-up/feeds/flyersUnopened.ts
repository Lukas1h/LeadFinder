import { agentMarkets } from "@/lib/agentMarket";
import {
  feedTemplateError,
  loadAllFeedPresets,
  renderFeedPresetByName,
} from "@/lib/feedTemplates";
import { getMarkets } from "@/lib/marketsData";
import { brokerageByAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { FLYERS_OFFERED_RE, FLYERS_PRESET_NAME } from "./flyersBooking";
import { getUnopenedLinkGroup } from "./unopened";
import { loadContactHistory } from "./shared";
import type { FeedGroup } from "./types";

/**
 * "Free flyers for portfolio link not opened" (2026-12-01): the same agents as
 * "Link not opened" (feeds/unopened.ts), offered the free flyers instead of
 * the nudge — the "Free flyers with booking" template's text and second text.
 * Left out, as in the flyers feed: agents already offered the flyers, and
 * agents at big brands that do their print (lib/bigBrokerages.ts). A text from
 * either tab takes the agent out of both (it's contact after the link).
 */
export async function getFlyersUnopenedGroup(): Promise<FeedGroup> {
  const [unopened, mk, brokerages, presets] = await Promise.all([
    getUnopenedLinkGroup(),
    getMarkets(),
    brokerageByAgent(),
    loadAllFeedPresets(),
  ]);
  const group: FeedGroup = { title: "Link sent, never opened", items: [], heldBack: 0 };
  if (unopened.items.length === 0) return group;

  const ids = unopened.items.map((i) => i.agent.id);
  const [history, markets] = await Promise.all([loadContactHistory(unopened.items.map((i) => i.agent)), agentMarkets(ids)]);
  const offered = history.offered(FLYERS_OFFERED_RE);

  group.items = unopened.items
    .filter((i) => !offered.has(i.agent.id) && !isBigBrokerage(brokerages.get(i.agent.id)))
    .map((i) => {
      // No listing here, so the agent's own market places the text, as in the flyers feed.
      const rendered = renderFeedPresetByName(presets, FLYERS_PRESET_NAME, {
        agent: i.agent,
        market: markets.get(i.agent.id) ?? null,
        markets: mk,
      });
      return {
        ...i,
        suggestion: "error" in rendered ? feedTemplateError(rendered.error) : rendered.text,
        messages: "error" in rendered ? undefined : rendered.messages,
        secondText: "error" in rendered ? null : rendered.secondText,
      };
    });
  return group;
}
