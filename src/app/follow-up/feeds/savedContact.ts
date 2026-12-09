import { db } from "@/db";
import { agents, messagePresets, messagePresetVariants } from "@/db/schema";
import { and, eq, isNotNull, isNull, lte } from "drizzle-orm";
import { tryRenderMessageBody } from "@/lib/messageTemplate";
import { getMarkets } from "@/lib/marketsData";
import { brokerageByAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { FLYERS_FALLBACK, FLYERS_OFFERED_RE, FLYERS_PRESET_NAME } from "./flyersBooking";
import { byPriority, loadContactHistory, shortDate, volumeLine } from "./shared";
import type { FeedGroup, FeedItem } from "./types";

/**
 * "Saved your contact, quiet 3 weeks": agents known to have saved Lukas's
 * contact card — automatically when they tapped "Save my contact" on their
 * portfolio page, or marked by hand — and then went quiet: no text, call or
 * reply either way for 21+ days. They kept his number, so they meant to use
 * it; a friendly check-in is enough to be the one they think of for the next
 * listing.
 *
 * Gone once either side gets in touch again (a text from here is that), and
 * never for declined or snoozed agents. One card per agent.
 *
 * The text is the "Free flyers with booking" offer, second text included,
 * same template as that feed (Lukas, 2026-12-01). Agents who already had the
 * offer, or work at a big brand that does their print (lib/bigBrokerages.ts),
 * get the plain check-in instead.
 */

const DAY = 24 * 60 * 60 * 1000;
const MIN_DAYS = 21;

export async function getSavedContactGroup(): Promise<FeedGroup> {
  const group: FeedGroup = { title: "Saved your contact, quiet 3 weeks", items: [], heldBack: 0 };
  const now = Date.now();
  const people = await db
    .select()
    .from(agents)
    .where(and(isNotNull(agents.savedContactAt), lte(agents.savedContactAt, new Date(now - MIN_DAYS * DAY))));
  if (people.length === 0) return group;

  const [history, mk, brokerages, [template]] = await Promise.all([
    loadContactHistory(people),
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
  const offeredFlyers = history.offered(FLYERS_OFFERED_RE);

  const items: FeedItem[] = [];
  for (const agent of people) {
    const at = agent.savedContactAt!.getTime();
    if (
      agent.declinedAt ||
      agent.ignoredAt ||
      agent.relationshipStatus === "declined" ||
      agent.relationshipStatus === "ignored"
    )
      continue;
    if (agent.followUpSnoozedUntil && agent.followUpSnoozedUntil.getTime() > now) continue;
    // Quiet since the last touch either way, or since the save itself if there's been none.
    const quietSince = Math.max(at, history.lastTouch.get(agent.id) ?? 0);
    if (now - quietSince < MIN_DAYS * DAY) continue;
    const quietDays = Math.floor((now - quietSince) / DAY);

    const firstName = agent.name?.trim().split(/\s+/)[0];
    const brokerage = brokerages.get(agent.id);
    const flyers = !offeredFlyers.has(agent.id) && !isBigBrokerage(brokerage);
    // No listing here, so the agent's own town places the text, as in the flyers feed.
    const place = { city: agent.homeCity ?? null };
    const marketKey = mk.marketFor(place);
    const extras = { markets: mk, marketKey, variant: template?.label ?? null, channel: "sms" as const };
    const rendered = flyers
      ? tryRenderMessageBody(template?.body ?? FLYERS_FALLBACK, agent.name, null, place.city, null, null, extras)
      : null;
    const renderedSecond =
      flyers && template?.secondMessage
        ? tryRenderMessageBody(template.secondMessage, agent.name, null, place.city, null, null, extras)
        : null;
    const error =
      (rendered && "error" in rendered ? rendered.error : undefined) ??
      (renderedSecond && "error" in renderedSecond ? renderedSecond.error : undefined);
    const lastIn = history.lastIn.get(agent.id) ?? 0;
    items.push({
      agent,
      lastReplyAt: lastIn ? new Date(lastIn) : null,
      label: [`Saved your contact ${shortDate(new Date(at))} · quiet ${quietDays} days`, volumeLine(agent)]
        .filter(Boolean)
        .join(" · "),
      suggestion: flyers
        ? error
          ? `Template error: ${error}`
          : rendered && "text" in rendered
            ? rendered.text
            : ""
        : `Hey${firstName ? ` ${firstName}` : ""}, it's Lukas, the photographer. Hope your fall's going well! Anything coming up I can help with?`,
      secondText: flyers && !error && renderedSecond && "text" in renderedSecond ? renderedSecond.text : null,
      listing: null,
      editorHref: null,
    });
  }
  group.items = byPriority(items);
  return group;
}
