import { and, desc, eq, gte, inArray, lt } from "drizzle-orm";
import { db } from "@/db";
import {
  bookings,
  galleryViews,
  listings,
  portfolioEvents,
  portfolioLinks,
  portfolioSessions,
  type GalleryEvent,
  type PortfolioEvent,
} from "@/db/schema";
import { parseUserAgent } from "@/lib/galleryViews";

/**
 * The tracked things an agent did outside the texts — opened a portfolio
 * link, saved the contact, opened a gallery — shown inline in the
 * conversation (web inbox and iPhone Messages tab) as small centered notes,
 * like iMessage's own system lines.
 */
export interface ThreadActivity {
  id: string;
  /** Machine key ("portfolio_view", "gallery_view", …), for future styling. */
  kind: string;
  at: Date;
  /** Server-rendered and ready to show: "Opened gallery for 123 Main St". */
  text: string;
}

/**
 * Repeats of the same thing inside this window read as one moment, not a
 * feed: a gallery reloading, the contact button tapped twice, the portfolio
 * page reopened while reading. A genuine return later gets its own note.
 */
const MERGE_WINDOW_MS = 30 * 60 * 1000;

/** Newest from each source; plenty for the span of one loaded thread. */
const SOURCE_LIMIT = 100;

/** The most notes one thread response carries, newest kept. */
const MAX_ACTIVITIES = 80;

const PORTFOLIO_TEXT: Partial<Record<PortfolioEvent, string>> = {
  save_contact: "Saved your contact",
  book_shoot: "Opened the booking form",
};

function galleryText(event: GalleryEvent, address: string | null): string {
  const at = address ? ` for ${address}` : "";
  const from = address ? ` from ${address}` : "";
  switch (event) {
    case "view":
    case "share_view":
      return `Opened gallery${at}`;
    case "download_all":
      return `Downloaded photos${from}`;
    case "download_video":
      return `Downloaded a video${from}`;
    case "invoice_view":
      return `Viewed the invoice${at}`;
    case "staging_request":
      return `Requested virtual staging${at}`;
  }
}

interface Candidate {
  /** Activities with the same group are merged when they land close together. */
  group: string;
  activity: ThreadActivity;
}

/**
 * Everything tracked for one agent inside a thread's time window, oldest →
 * newest. `since` is normally the oldest bubble on the page and `before` the
 * page's upper bound, so paging back pages the notes too.
 */
export async function getThreadActivities(
  agentId: string,
  options: { since: Date; before?: Date | null }
): Promise<ThreadActivity[]> {
  const { since } = options;
  const before = options.before ?? null;

  const [sessionRows, eventRows, galleryRows] = await Promise.all([
    db
      .select({
        id: portfolioSessions.id,
        startedAt: portfolioSessions.startedAt,
      })
      .from(portfolioSessions)
      .innerJoin(portfolioLinks, eq(portfolioLinks.id, portfolioSessions.linkId))
      .where(
        and(
          eq(portfolioLinks.agentId, agentId),
          gte(portfolioSessions.startedAt, since),
          before ? lt(portfolioSessions.startedAt, before) : undefined
        )
      )
      .orderBy(desc(portfolioSessions.startedAt))
      .limit(SOURCE_LIMIT),
    db
      .select({
        id: portfolioEvents.id,
        event: portfolioEvents.event,
        at: portfolioEvents.at,
      })
      .from(portfolioEvents)
      .innerJoin(portfolioLinks, eq(portfolioLinks.id, portfolioEvents.linkId))
      .where(
        and(
          eq(portfolioLinks.agentId, agentId),
          inArray(portfolioEvents.event, ["save_contact", "book_shoot"]),
          gte(portfolioEvents.at, since),
          before ? lt(portfolioEvents.at, before) : undefined
        )
      )
      .orderBy(desc(portfolioEvents.at))
      .limit(SOURCE_LIMIT),
    db
      .select({
        id: galleryViews.id,
        bookingId: galleryViews.bookingId,
        event: galleryViews.event,
        at: galleryViews.at,
        userAgent: galleryViews.userAgent,
        bookingAddress: bookings.address,
        bookingCity: bookings.city,
        listingAddress: listings.address,
      })
      .from(galleryViews)
      .innerJoin(bookings, eq(bookings.id, galleryViews.bookingId))
      .leftJoin(listings, eq(listings.id, bookings.listingId))
      .where(
        and(
          eq(bookings.contactAgentId, agentId),
          gte(galleryViews.at, since),
          before ? lt(galleryViews.at, before) : undefined
        )
      )
      .orderBy(desc(galleryViews.at))
      .limit(SOURCE_LIMIT),
  ]);

  const candidates: Candidate[] = [
    ...sessionRows.map((row) => ({
      group: "portfolio_view",
      activity: {
        id: `portfolio-view:${row.id}`,
        kind: "portfolio_view",
        at: row.startedAt,
        text: "Opened portfolio link",
      },
    })),
    ...eventRows.flatMap((row) => {
      const text = PORTFOLIO_TEXT[row.event];
      if (!text) return [];
      return [
        {
          group: `portfolio:${row.event}`,
          activity: {
            id: `portfolio-event:${row.id}`,
            kind: `portfolio_${row.event}`,
            at: row.at,
            text,
          },
        },
      ];
    }),
    // iMessage's link preview fetches the gallery before anyone taps it;
    // those are not a person opening anything.
    ...galleryRows
      .filter((row) => !parseUserAgent(row.userAgent).isPreview)
      .map((row) => {
        const address = row.listingAddress?.trim() || row.bookingAddress?.trim() || row.bookingCity?.trim() || null;
        return {
          // A share view and a plain view of the same gallery are the same open.
          group: `gallery:${row.bookingId}:${row.event === "share_view" ? "view" : row.event}`,
          activity: {
            id: `gallery:${row.id}`,
            kind: `gallery_${row.event}`,
            at: row.at,
            text: galleryText(row.event, address),
          },
        };
      }),
  ];

  candidates.sort((a, b) => a.activity.at.getTime() - b.activity.at.getTime());

  const lastKept = new Map<string, number>();
  const kept: ThreadActivity[] = [];
  for (const candidate of candidates) {
    const at = candidate.activity.at.getTime();
    const previous = lastKept.get(candidate.group);
    if (previous != null && at - previous < MERGE_WINDOW_MS) continue;
    lastKept.set(candidate.group, at);
    kept.push(candidate.activity);
  }

  return kept.slice(-MAX_ACTIVITIES);
}
