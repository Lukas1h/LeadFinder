import { db } from "@/db";
import { agentInteractions, agents, messagePresets, messagePresetVariants, messageSends } from "@/db/schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { scoreAgent } from "@/lib/agentBadge";
import { tryRenderMessageBody } from "@/lib/messageTemplate";
import { getMarkets } from "@/lib/marketsData";
import { brokerageByAgent } from "@/lib/agentBrokerage";
import { isBigBrokerage } from "@/lib/bigBrokerages";
import { loadContactHistory, shortDate, volumeLine } from "./shared";
import type { FeedGroup, FeedItem } from "./types";

/**
 * "Free flyers with booking": the winter offer (2026-11-30), 100 custom printed
 * flyers free (double-sided, glossy) with any shoot booked until February.
 *
 * Who shows: warm and interested agents he has texted before (it's a text, and
 * a first text to someone he's only emailed reads oddly), not declined or
 * snoozed, with no contact either way in MIN_GAP_DAYS, who haven't had this
 * offer. Biggest agents first: more deals a year, then higher average price.
 *
 * Agents at big national brands are skipped: RE/MAX, Keller Williams, Coldwell
 * Banker, Berkshire Hathaway, Windermere, Century 21, Better Homes and Gardens,
 * ERA, Compass, Redfin, Sotheby's and John L. Scott hand their agents marketing
 * and print materials already (lib/bigBrokerages.ts). The brokerage is the
 * agents-row `brokerage` when it was typed in by hand, otherwise the latest
 * listing's broker name.
 *
 * The text is the "Free flyers with booking" template's (Messages settings),
 * second text included, so both can be edited there; FALLBACK only if that
 * template is gone.
 */

export const FEED_KEY = "flyers_booking";
const DAY = 24 * 60 * 60 * 1000;
const MIN_GAP_DAYS = 21;
export const FLYERS_PRESET_NAME = "Free flyers with booking";
const PRESET_NAME = FLYERS_PRESET_NAME;
export const FLYERS_FALLBACK =
  "Hi {{firstName}}! I'm including 100 custom printed flyers free with any property booked until February, double-sided and glossy, ready for your open houses. Thought I’d let you know.";
// Every wording so far: "flyers free with any shoot/property", "free custom/printed flyers with any shoot/property".
export const FLYERS_OFFERED_RE = /flyers (free )?with any (shoot|property)|free (custom |printed )*flyers with any/i;

export async function getFlyersBookingGroup(): Promise<FeedGroup> {
  const group: FeedGroup = { title: "Haven’t talked in 3+ weeks", items: [], heldBack: 0 };
  const known = await db
    .select()
    .from(agents)
    .where(and(inArray(agents.relationshipStatus, ["interested", "warm"]), isNull(agents.declinedAt), isNull(agents.ignoredAt)));
  if (known.length === 0) return group;
  const ids = known.map((a) => a.id);
  const now = Date.now();

  const [mk, texts, smsSends, [template], history, brokerages] = await Promise.all([
    getMarkets(),
    db
      .select({ agentId: agentInteractions.agentId, outcome: agentInteractions.outcome, feed: agentInteractions.followUpFeed })
      .from(agentInteractions)
      .where(
        and(
          inArray(agentInteractions.agentId, ids),
          eq(agentInteractions.channel, "text"),
          eq(agentInteractions.direction, "outbound")
        )
      ),
    db
      .selectDistinct({ agentId: messageSends.agentId })
      .from(messageSends)
      .innerJoin(messagePresets, eq(messageSends.presetId, messagePresets.id))
      .where(and(inArray(messageSends.agentId, ids), eq(messagePresets.channel, "sms"))),
    db
      .select({ body: messagePresetVariants.body, label: messagePresetVariants.label, secondMessage: messagePresets.secondMessage })
      .from(messagePresetVariants)
      .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
      .where(
        and(
          eq(messagePresets.name, PRESET_NAME),
          isNull(messagePresets.archivedAt),
          eq(messagePresetVariants.enabled, true),
          isNull(messagePresetVariants.archivedAt)
        )
      )
      .orderBy(messagePresetVariants.label)
      .limit(1),
    loadContactHistory(known),
    brokerageByAgent(),
  ]);
  const texted = new Set<string>(texts.filter((t) => t.outcome !== "not_sent").map((t) => t.agentId));
  for (const s of smsSends) if (s.agentId) texted.add(s.agentId);
  const offered = history.offered(FLYERS_OFFERED_RE);
  for (const t of texts) if (t.feed === FEED_KEY) offered.add(t.agentId);
  const body = template?.body ?? FLYERS_FALLBACK;

  const items: FeedItem[] = [];
  for (const agent of known) {
    if (!texted.has(agent.id) || offered.has(agent.id)) continue;
    if (agent.followUpSnoozedUntil && agent.followUpSnoozedUntil.getTime() > now) continue;
    // Big-brand agents get their own marketing/print materials, so skip them.
    // Hand-typed office first, then the latest listing's broker name. No known
    // brokerage at all keeps them in.
    const brokerage = brokerages.get(agent.id);
    if (isBigBrokerage(brokerage)) continue;
    const last = history.lastTouch.get(agent.id) ?? 0;
    if (now - last < MIN_GAP_DAYS * DAY) {
      group.heldBack++;
      continue;
    }
    const lastIn = history.lastIn.get(agent.id) ?? 0;
    // No listing on this feed, so the agent's own town places the text: its
    // market's {{area}} wording and prices (lib/areaPhrase.ts).
    const place = { city: agent.homeCity ?? null };
    const marketKey = mk.marketFor(place);
    const extras = { markets: mk, marketKey, variant: template?.label ?? null, channel: "sms" as const };
    const rendered = tryRenderMessageBody(body, agent.name, null, place.city, null, null, extras);
    const renderedSecond = template?.secondMessage
      ? tryRenderMessageBody(template.secondMessage, agent.name, null, place.city, null, null, extras)
      : null;
    const error =
      ("error" in rendered ? rendered.error : undefined) ??
      (renderedSecond && "error" in renderedSecond ? renderedSecond.error : undefined);
    items.push({
      agent,
      lastReplyAt: lastIn ? new Date(lastIn) : null,
      label: [last ? `Last in touch ${shortDate(new Date(last))}` : null, volumeLine(agent)].filter(Boolean).join(" · "),
      suggestion: error ? `Template error: ${error}` : "text" in rendered ? rendered.text : "",
      secondText: error ? null : renderedSecond && "text" in renderedSecond ? renderedSecond.text : null,
      listing: null,
      editorHref: null,
    });
  }
  // More deals a year first, then higher average price; no numbers at all last.
  const score = new Map(items.map((e) => [e.agent.id, scoreAgent(e.agent)]));
  group.items = items.sort((a, b) => {
    const x = score.get(a.agent.id)!;
    const y = score.get(b.agent.id)!;
    return (y.volumePerYear ?? -1) - (x.volumePerYear ?? -1) || (y.avgPrice ?? -1) - (x.avgPrice ?? -1);
  });
  return group;
}
