import type { Agent, Listing } from "@/db/schema";
import {
  FEED_TEMPLATE_NAMES,
  feedTemplateError,
  renderFeedPresetByName,
  type FeedPresetMap,
} from "@/lib/feedTemplates";
import type { Market, MarketIndex } from "@/lib/markets";
import type { MarketNews } from "@/lib/marketStatus";
import type { FollowUpReason } from "./data";

/**
 * A text to start from for each reason on the Follow up page, in Lukas's
 * voice: casual, upbeat, short. It fills Messages; he edits and sends it.
 *
 * A reason's template can be several messages (the variant's body then its
 * moreMessages), so `suggestFollowUpTexts` returns the whole rendered list
 * (links split out, see lib/template/messages.ts) and the first one as
 * `suggestion`; the card sends every message.
 *
 * The copy is one SMS preset per reason (type follow_up), editable on the
 * Messaging page and seeded by scripts/seed-feed-templates.mts. The keys below
 * are the presets' system_key values (their old names), not their display
 * names:
 *
 * - weak_photos → "Feed: Weak photos" (coming-soon branch inside)
 * - samples → "Feed: Samples follow-up"
 * - just_listed → "Feed: Just listed" (coming-soon branch inside)
 * - news → "Feed: Congrats" (sold / pending / under contract, and whether he
 *   shot it)
 * - price_cut → "Feed: Price cut"
 * - quiet → "Feed: Check-in" (client / not)
 *
 * A missing preset or a refused render is the card's "Template error: …"; no
 * copy lives in this file.
 */
const REASON_PRESETS: Record<FollowUpReason, string> = {
  weak_photos: FEED_TEMPLATE_NAMES.weakPhotos,
  samples: FEED_TEMPLATE_NAMES.samples,
  just_listed: FEED_TEMPLATE_NAMES.justListed,
  news: FEED_TEMPLATE_NAMES.news,
  price_cut: FEED_TEMPLATE_NAMES.priceCut,
  quiet: FEED_TEMPLATE_NAMES.checkIn,
};

export interface SuggestedFollowUpText {
  /** The first message: what the board has always shown and copied. */
  suggestion: string;
  /** Every rendered message in order, first included, links split out. */
  messages: string[];
}

/** Everything behind one board card's text: the first message, and the full list. */
export function suggestFollowUpTexts(
  input: {
    agent: Agent;
    reason: FollowUpReason;
    listing: Listing | null;
    address: string | null;
    /** For news: what happened, and whether it's a home he shot. */
    news?: { kind: MarketNews; shot: boolean };
    isClient: boolean;
  },
  templates: FeedPresetMap,
  markets: Map<string, Market>,
  mk: MarketIndex
): SuggestedFollowUpText {
  const { agent, reason, listing, news, isClient } = input;
  // A home he shot that was booked by address alone has no listing row; the
  // address is still what the text names.
  const about = listing ?? (input.address ? { address: input.address } : null);
  const rendered = renderFeedPresetByName(templates, REASON_PRESETS[reason], {
    agent,
    listing: about,
    market: markets.get(agent.id) ?? null,
    markets: mk,
    comingSoon: listing?.isComingSoon ?? false,
    isClient,
    newsKind: news?.kind ?? null,
    newsShot: news?.shot ?? false,
  });
  if ("error" in rendered) return { suggestion: feedTemplateError(rendered.error), messages: [] };
  return { suggestion: rendered.text, messages: rendered.messages };
}

export function suggestFollowUpText(
  input: {
    agent: Agent;
    reason: FollowUpReason;
    listing: Listing | null;
    address: string | null;
    /** For news: what happened, and whether it's a home he shot. */
    news?: { kind: MarketNews; shot: boolean };
    isClient: boolean;
  },
  templates: FeedPresetMap,
  markets: Map<string, Market>,
  mk: MarketIndex
): string {
  return suggestFollowUpTexts(input, templates, markets, mk).suggestion;
}
