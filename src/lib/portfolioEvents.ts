import type { PortfolioEvent } from "@/db/schema";

/** Readable labels for tracked agent-page events, shared by the web activity view and activity feed. */
export const PORTFOLIO_EVENT_LABELS: Record<PortfolioEvent, string> = {
  save_contact: "Saved your contact",
  book_shoot: "Tapped Book a shoot",
  sound_on: "Turned the video's sound on",
  sound_off: "Turned the sound off",
  listing_prev: "Previous photo",
  listing_next: "Next photo",
  reviews: "Opened your Google reviews",
  reviews_scroll: "Swiped through the reviews",
  feed_carousel: "Swiped a carousel in the feed",
  feed_reel_play: "Reel started playing in the feed",
  feed_reel_watch: "Watched the reel in the feed",
  kit_posts_scroll: "Swiped through the launch kit posts",
  kit_stories_scroll: "Swiped through the launch kit stories",
  gallery_scroll: "Swiped through the recent work gallery",
  pricing_more: "Opened all prices",
};
