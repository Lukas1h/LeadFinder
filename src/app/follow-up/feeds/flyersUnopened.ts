import { db } from "@/db";
import { messagePresets, messagePresetVariants } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { tryRenderMessageBody } from "@/lib/messageTemplate";
import { getMarkets } from "@/lib/marketsData";
import { brokerageByAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { FLYERS_FALLBACK, FLYERS_OFFERED_RE, FLYERS_PRESET_NAME } from "./flyersBooking";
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
  const [unopened, mk, brokerages, [template]] = await Promise.all([
    getUnopenedLinkGroup(),
    getMarkets(),
    brokerageByAgent(),
    db
      .select({ body: messagePresetVariants.body, label: messagePresetVariants.label, secondMessage: messagePresets.secondMessage })
      .from(messagePresetVariants)
      .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
      .where(
        and(
          eq(messagePresets.name, FLYERS_PRESET_NAME),
          isNull(messagePresets.archivedAt),
          eq(messagePresetVariants.enabled, true),
          isNull(messagePresetVariants.archivedAt)
        )
      )
      .orderBy(messagePresetVariants.label)
      .limit(1),
  ]);
  const group: FeedGroup = { title: "Link sent, never opened", items: [], heldBack: 0 };
  if (unopened.items.length === 0) return group;

  const history = await loadContactHistory(unopened.items.map((i) => i.agent));
  const offered = history.offered(FLYERS_OFFERED_RE);
  const body = template?.body ?? FLYERS_FALLBACK;

  group.items = unopened.items
    .filter((i) => !offered.has(i.agent.id) && !isBigBrokerage(brokerages.get(i.agent.id)))
    .map((i) => {
      // No listing here, so the agent's own town places the text, as in the flyers feed.
      const place = { city: i.agent.homeCity ?? null };
      const marketKey = mk.marketFor(place);
      const extras = { markets: mk, marketKey, variant: template?.label ?? null, channel: "sms" as const };
      const rendered = tryRenderMessageBody(body, i.agent.name, null, place.city, null, null, extras);
      const renderedSecond = template?.secondMessage
        ? tryRenderMessageBody(template.secondMessage, i.agent.name, null, place.city, null, null, extras)
        : null;
      const error =
        ("error" in rendered ? rendered.error : undefined) ??
        (renderedSecond && "error" in renderedSecond ? renderedSecond.error : undefined);
      return {
        ...i,
        suggestion: error ? `Template error: ${error}` : "text" in rendered ? rendered.text : "",
        secondText: error ? null : renderedSecond && "text" in renderedSecond ? renderedSecond.text : null,
      };
    });
  return group;
}
