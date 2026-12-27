import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { headers } from "next/headers";
import type { Metadata, Viewport } from "next";
import { db } from "@/db";
import { agents, portfolioLinks, type PortfolioContent } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { notifyPortfolioView } from "@/lib/push";
import { PORTFOLIO_ORIGIN } from "@/lib/siteUrls";
import { newestPortfolioLinkForAgent } from "@/lib/portfolioLink";
import { parseUserAgent } from "@/lib/galleryViews";
import { isMetaLinkPreviewRequest } from "@/lib/metaPreview";
import { AGENT_PAGE_PHOTOS } from "@/lib/agentPage";
import { PageTracker } from "./tracker";
import { getFeaturedShoot } from "@/lib/portfolioFeatured";
import { inArea } from "@/lib/markets";
import { AgentPageView } from "./view";

// Same reasoning as the gallery route: a fresh navigation from outside the
// app, not an in-app tab switch, so there's no "instant" shell to preserve.
export const instant = false;

const SITE = PORTFOLIO_ORIGIN;

/** White browser chrome (Safari's top bar) instead of the admin app's dark theme color. */
export const viewport: Viewport = { themeColor: "#ffffff" };

/**
 * The link preview (iMessage, Facebook…): the page's lead portfolio photo,
 * the same generic image for every link. It used to show the agent's own
 * before/after or a photo of their town; Lukas went back to generic
 * (2026-10-26) so a preview never shows their listing before the page does.
 * An area template can set its own (content.ogImage, e.g. a drone shot of the
 * town). Absolute URL: crawlers don't resolve relative og:image paths.
 */
function previewImage(c: PortfolioContent | undefined): string {
  const src = c?.ogImage || (AGENT_PAGE_PHOTOS.find((p) => p.key === c?.leadPhoto) ?? AGENT_PAGE_PHOTOS[0]).src;
  return src.startsWith("http") ? src : `${SITE}${src}`;
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const [link] = await db.select({ content: portfolioLinks.content }).from(portfolioLinks).where(eq(portfolioLinks.slug, slug));
  const c = link?.content;
  const area = c?.area?.trim() || "Eugene";
  // A page leading with a shoot near theirs previews as that shoot.
  const featured = c?.featuredBookingId ? await getFeaturedShoot(c.featuredBookingId, slug).catch(() => null) : null;
  const title = featured
    ? [featured.address, featured.city].filter(Boolean).join(", ")
    : `Real estate photo & video ${inArea(area)} | Hahn Media`;
  const description = "Cinematic media that sells listings quicker.";
  const firstFeatured = featured?.photoUrls[0];
  const images = [
    !c?.ogImage && firstFeatured ? (firstFeatured.startsWith("http") ? firstFeatured : `${SITE}${firstFeatured}`) : previewImage(c),
  ];
  return {
    title,
    description,
    openGraph: { title, description, siteName: "Hahn Media", images },
    twitter: { card: "summary_large_image", title, description, images },
  };
}



/**
 * A personalized agent page — Lukas's "Hahn Media Agent Page" design — sent
 * in place of the samples email's attachment (mainly for cold outreach).
 * The portfolio photos and videos are fixed (lib/agentPage.ts), the pricing
 * comes from the link's market (lib/markets.ts); the link's content picks the
 * area, video, lead photo, a first name for the sign-off, and
 * which of Lukas's own jobs show as listings (src/app/portfolio-links).
 *
 * Public, no login — the slug is the only access control, same spirit as
 * the client gallery's token.
 */
export default async function PortfolioPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ preview?: string; fbclid?: string | string[] }>;
}) {
  const { slug } = await params;
  const sp = await searchParams;
  const h = await headers();
  // ?preview=1 is Lukas checking a link himself (the builder's and list's Open buttons): no view, no push, no tracking.
  // A link-preview fetcher (iMessage drawing the card when the link is texted) isn't the agent opening it either,
  // nor is Meta's crawler fetching a link sent in an Instagram/Facebook DM, which looks like real Chrome
  // (fbclid + no in-app browser token + a datacenter — the rule is in lib/metaPreview.ts).
  const preview =
    sp.preview === "1" ||
    parseUserAgent(h.get("user-agent")).isPreview ||
    isMetaLinkPreviewRequest(h, sp.fbclid !== undefined);
  const [link] = await db.select().from(portfolioLinks).where(eq(portfolioLinks.slug, slug));
  if (!link) notFound();
  // One page per agent: an older duplicate sends its visitor to the newest
  // link, before any view is counted or tracker is shown. The newest query is
  // a stable total order, so reaching it never redirects again.
  if (link.agentId) {
    const newest = await newestPortfolioLinkForAgent(link.agentId);
    if (newest && newest.id !== link.id) redirect(`/portfolio/${newest.slug}${preview ? "?preview=1" : ""}`);
  }
  const c = link.content;

  if (!preview)
    after(async () => {
      await db
        .update(portfolioLinks)
        .set({
          viewCount: sql`${portfolioLinks.viewCount} + 1`,
          firstViewedAt: sql`coalesce(${portfolioLinks.firstViewedAt}, now())`,
          lastViewedAt: new Date(),
        })
        .where(eq(portfolioLinks.id, link.id));
      const agentName = link.agentId
        ? ((await db.select({ name: agents.name }).from(agents).where(eq(agents.id, link.agentId)))[0]?.name ?? null)
        : null;
      await notifyPortfolioView(link.id, agentName, link.viewCount + 1).catch((err) => console.error("portfolio view push failed", err));
    });

  const agentPhone = link.agentId
    ? ((await db.select({ phone: agents.phone }).from(agents).where(eq(agents.id, link.agentId)))[0]?.phone ?? null)
    : null;
  return (
    <AgentPageView
      content={c}
      slug={slug}
      agentPhone={agentPhone}
      apiBase={`/api/portfolio/${slug}`}
      tracker={!preview && <PageTracker slug={slug} />}
    />
  );
}
