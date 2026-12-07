import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { portfolioLinks, type PortfolioContent } from "@/db/schema";
import { AGENT_PAGE_PHOTOS } from "@/lib/agentPage";
import { portfolioUrl } from "@/lib/portfolioLink";
import { PORTFOLIO_LINK_MARKER } from "@/lib/messageTemplate";
import { createPortfolioLinkAction, getPortfolioPrefill } from "@/app/portfolio-links/actions";

/**
 * {{portfolioLink}} in an email (Lukas, 2026-12-07: "Samples + portfolio
 * link", the reply to a text). Filled at send time with the agent's
 * portfolio page: their newest existing link, else a new one made exactly as
 * the builder would prefill it (area template, nearest finished jobs, the
 * featured shoot their last text was about). With no agent there's nothing
 * to build for, so the marker becomes the main portfolio page.
 */

/** What a quick action's preview shows where the link will go. */
export const PORTFOLIO_LINK_PREVIEW = "[their portfolio link, made when sent]";

const FALLBACK_URL = "https://lukashahn.media";

/** The agent's portfolio page URL: their newest link, else a new prefilled one. */
export async function portfolioLinkForAgent(agentId: string): Promise<string> {
  const [existing] = await db
    .select({ slug: portfolioLinks.slug })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.agentId, agentId))
    .orderBy(desc(portfolioLinks.createdAt))
    .limit(1);
  if (existing) return portfolioUrl(existing.slug);

  const prefill = await getPortfolioPrefill(agentId);
  if (!prefill) return FALLBACK_URL;
  // The builder's defaults (PortfolioLinkBuilder save) under the area template's settings.
  const t = prefill.template?.content;
  const content: PortfolioContent = {
    area: prefill.area.trim() || null,
    agentFirstName: prefill.firstName.trim() || null,
    brokerage: prefill.brokerage.trim() || null,
    video: t?.video ?? "summit",
    leadPhoto: t?.leadPhoto ?? AGENT_PAGE_PHOTOS[0].key,
    showTourOfHomes: t?.showTourOfHomes ?? true,
    showOffer: t?.showOffer ?? true,
    streetOnly: t?.streetOnly ?? false,
    testimonialNameOnly: t?.testimonialNameOnly ?? false,
    newStyle: true,
    beforeAfter: false,
    beforeSrc: null,
    afterSrc: null,
    listings: prefill.listings,
    ogImage: t?.ogImage ?? null,
    featuredBookingId: prefill.featuredBookingId,
    myPhone: null,
  };
  return (await createPortfolioLinkAction(agentId, content)).url;
}

/** Fills {{portfolioLink}} in an email body (and subject); a body without it is returned untouched, nothing made. */
export async function fillPortfolioLink(text: string, agentId: string | null): Promise<string> {
  if (!text.includes(PORTFOLIO_LINK_MARKER)) return text;
  const url = agentId ? await portfolioLinkForAgent(agentId) : FALLBACK_URL;
  return text.replaceAll(PORTFOLIO_LINK_MARKER, url);
}
