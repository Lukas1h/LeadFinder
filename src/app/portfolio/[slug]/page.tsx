import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { headers } from "next/headers";
import type { Metadata, Viewport } from "next";
import { db } from "@/db";
import { agents, listings, portfolioLinks, type PortfolioContent } from "@/db/schema";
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
import { LaunchKitView, type KitAgent } from "./launch-kit";
import { LAUNCH_KIT_OG_IMAGE, launchKitOgUrl, loadLaunchKitOg } from "@/lib/launchKitOg";

// Same reasoning as the gallery route: a fresh navigation from outside the
// app, not an in-app tab switch, so there's no "instant" shell to preserve.
export const instant = false;

const SITE = PORTFOLIO_ORIGIN;

/** White browser chrome (Safari's top bar) instead of the admin app's dark theme color. */
export const viewport: Viewport = { themeColor: "#ffffff" };

const absoluteImage = (src: string) => (src.startsWith("http") ? src : `${SITE}${src}`);

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const [link] = await db
    .select({ content: portfolioLinks.content, agentId: portfolioLinks.agentId })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.slug, slug));
  const c = link?.content;
  const area = c?.area?.trim() || "Eugene";
  // A page leading with a shoot near theirs previews as that shoot.
  const featured = c?.featuredBookingId ? await getFeaturedShoot(c.featuredBookingId, slug).catch(() => null) : null;
  const title = featured
    ? [featured.address, featured.city].filter(Boolean).join(", ")
    : `Real estate photo & video ${inArea(area)} | Hahn Media`;
  const description = "Cinematic media that sells listings quicker.";
  // The link preview (iMessage, Facebook…). An explicit content.ogImage always
  // wins. Launch-kit links get their own listing in the phone (dynamic route,
  // cached by its data version), else the static launch-kit card; other links
  // keep the featured shoot if they lead with one, else the lead portfolio
  // photo (never the agent's own listing before the page shows it, Lukas
  // 2026-10-26). Absolute URL: crawlers don't resolve relative paths.
  // Launch-kit cards (both 1080x1080) state alt text but deliberately no
  // og:image:width/height: Instagram DMs show an undeclared image as a big
  // square, a declared one at its own ratio (a declared 1200x630 came out
  // small, phone tests 2026-12-29). Facebook may skip the image on a link's
  // very first share without them; these links go out in DMs, not feeds.
  let src: string;
  let kitCard = false;
  if (c?.ogImage) src = c.ogImage;
  else if (c?.launchKit) {
    const data = await loadLaunchKitOg(c, link?.agentId ?? null, slug).catch((err) => {
      console.error("launch kit og data failed", slug, err);
      return null;
    });
    src = data ? launchKitOgUrl(slug, data.version) : LAUNCH_KIT_OG_IMAGE;
    kitCard = true;
  } else if (featured?.photoUrls[0]) src = featured.photoUrls[0];
  else src = (AGENT_PAGE_PHOTOS.find((p) => p.key === c?.leadPhoto) ?? AGENT_PAGE_PHOTOS[0]).src;
  const images = kitCard
    ? [{ url: absoluteImage(src), alt: "One booking. Every post, already made. Hahn Media's free social kit for your listing." }]
    : [absoluteImage(src)];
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
  searchParams: Promise<{ preview?: string; design?: string; listing?: string; listing2?: string; fbclid?: string | string[] }>;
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
  // The "launch kit" design (2026-12-28 test): content.launchKit, or ?design=kit on a preview
  // (so Lukas can look at any page in it without saving anything); ?listing=<listings.id> on a preview
  // (and ?listing2=) try listings for the sample posts the same way.
  const previewId = (v: string | undefined) => (preview && v && /^[0-9a-f-]{36}$/i.test(v) ? v : null);
  if (c.launchKit || (preview && sp.design === "kit")) {
    const kitListingId = previewId(sp.listing) ?? c.kitListingId ?? null;
    const kitListing2Id = previewId(sp.listing2) ?? c.kitListingId2 ?? null;
    // Picks are for the saved listings; ignore them when a preview override
    // shows different listings.
    const kitPhotos =
      kitListingId === (c.kitListingId ?? null) && kitListing2Id === (c.kitListingId2 ?? null) ? c.kitPhotos ?? null : null;
    return (
      <LaunchKitView
        content={c}
        slug={slug}
        agentPhone={agentPhone}
        apiBase={`/api/portfolio/${slug}`}
        tracker={!preview && <PageTracker slug={slug} />}
        agent={link.agentId ? await kitAgent(link.agentId, kitListingId, kitListing2Id, kitPhotos) : null}
      />
    );
  }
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

/** The agent's name, brokerage, headshot and the listings picked for the launch kit's sample posts. */
async function kitAgent(
  agentId: string,
  listingId: string | null,
  listing2Id: string | null,
  kitPhotos: PortfolioContent["kitPhotos"]
): Promise<KitAgent | null> {
  const [a] = await db
    .select({ name: agents.name, brokerage: agents.brokerage, headshotUrl: agents.headshotUrl, phone: agents.phone })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!a) return null;
  const [listing, listing2] = await Promise.all([kitListing(listingId), kitListing(listing2Id)]);
  const picks = kitPhotos ?? null;
  if (picks && listing) {
    // The posts read photos 0 (cover), 2 (page), 3 (figure), 4 (inset) and
    // fall back to 5 for the Pending post when there is no second listing.
    listing.photos = [picks.cover, picks.cover, picks.page, picks.figure, picks.inset, picks.pending];
  }
  if (picks && listing2) {
    listing2.photos = [picks.pending, ...listing2.photos.filter((p) => p !== picks.pending)];
  }
  return { name: a.name, brokerage: a.brokerage, headshotUrl: a.headshotUrl, phone: a.phone, listing, listing2 };
}

/** One listing for the sample posts; null when unset, missing or without photos. */
async function kitListing(id: string | null): Promise<KitAgent["listing"]> {
  if (!id) return null;
  const [l] = await db
    .select({ photos: listings.photos, address: listings.address, city: listings.city, state: listings.state, zipcode: listings.zipcode, price: listings.price, beds: listings.bedrooms, baths: listings.bathrooms, sqft: listings.livingArea })
    .from(listings)
    .where(eq(listings.id, id));
  if (!l || (l.photos?.length ?? 0) === 0) return null;
  return {
    photos: (l.photos ?? []).slice(0, 8),
    address: l.address,
    city: l.city,
    state: l.state,
    zipcode: l.zipcode,
    price: l.price,
    beds: l.beds != null ? Number(l.beds) : null,
    baths: l.baths != null ? Number(l.baths) : null,
    sqft: l.sqft,
  };
}
