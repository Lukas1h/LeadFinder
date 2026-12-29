import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agents, listings, portfolioLinks, type PortfolioContent } from "@/db/schema";
import { PORTFOLIO_ORIGIN } from "@/lib/siteUrls";
import type { LaunchKitOgAgent, LaunchKitOgData, LaunchKitOgListing } from "@/lib/launchKitOgImage";

export type { LaunchKitOgAgent, LaunchKitOgData, LaunchKitOgListing };

/**
 * The static fallback launch-kit card (no listing / no photos / render error),
 * made by scripts/make-launch-kit-og.mts. A new design gets a new file name:
 * Meta and Apple cache preview images by URL. The old launch-kit.jpg stays for
 * previews already sent (launch-kit.jpg, launch-kit-v2.jpg).
 */
export const LAUNCH_KIT_OG_IMAGE = "/agent-page/og/launch-kit-v3.jpg";

/**
 * Bumped whenever launchKitOgImage.tsx's layout changes, so every link's
 * ?v= changes with it and no crawler keeps serving the old picture.
 * 2 = everything that matters inside the centre square (2026-12-29).
 * 3 = a 1080x1080 square card for Instagram's big square preview (2026-12-29).
 */
const LAUNCH_KIT_OG_DESIGN = 3;

/**
 * The dynamic launch-kit card for a link: only when the link uses the
 * launch-kit design, has no explicit content.ogImage, and its kit listing
 * (and the agent) resolve with at least one photo. Anything else returns null
 * so callers fall back to the static card. Mirrors page.tsx's kitAgent():
 * content.kitPhotos.cover wins over listing.photos[0].
 */
export async function loadLaunchKitOg(
  content: PortfolioContent | undefined,
  agentId: string | null,
  slug: string
): Promise<LaunchKitOgData | null> {
  if (!content?.launchKit || content.ogImage || !content.kitListingId || !agentId) return null;
  const [agentRows, listingRows] = await Promise.all([
    db
      .select({ name: agents.name, brokerage: agents.brokerage, headshotUrl: agents.headshotUrl })
      .from(agents)
      .where(eq(agents.id, agentId)),
    db
      .select({
        photos: listings.photos,
        address: listings.address,
        city: listings.city,
        state: listings.state,
        zipcode: listings.zipcode,
        price: listings.price,
        beds: listings.bedrooms,
        baths: listings.bathrooms,
        sqft: listings.livingArea,
      })
      .from(listings)
      .where(eq(listings.id, content.kitListingId)),
  ]);
  const a = agentRows[0];
  const l = listingRows[0];
  if (!a || !l || !l.photos || l.photos.length === 0) return null;
  const photo = content.kitPhotos?.cover?.trim() || l.photos[0] || "";
  if (!photo) return null;
  // The two story tiles beside the phone: the kit's interior picks, else the
  // listing's next photos, else the cover again.
  const rest = l.photos.filter((p) => p && p !== photo);
  const storyPhotos = [
    content.kitPhotos?.page?.trim() || rest[0] || photo,
    content.kitPhotos?.figure?.trim() || rest[1] || rest[0] || photo,
  ];

  const area = content.area?.trim() || "Eugene";
  const agent: LaunchKitOgAgent = {
    name: a.name?.trim() || "Your Name",
    brokerage: a.brokerage?.trim() || "",
    headshotUrl: a.headshotUrl?.trim() || null,
  };
  const listing: LaunchKitOgListing = {
    photo,
    storyPhotos,
    address: l.address?.trim() || "",
    city: l.city?.trim() || "",
    state: l.state?.trim() || "",
    zipcode: l.zipcode?.trim() || "",
    price: l.price ?? null,
    beds: l.beds != null ? Number(l.beds) : null,
    baths: l.baths != null ? Number(l.baths) : null,
    sqft: l.sqft ?? null,
  };
  const version = createHash("sha256")
    .update(JSON.stringify({ design: LAUNCH_KIT_OG_DESIGN, area, agent, listing }))
    .digest("base64url")
    .slice(0, 12);
  return { slug, area, agent, listing, version };
}

/** The absolute og:image URL for a link's dynamic card (cache-busted by its data version). */
export function launchKitOgUrl(slug: string, version: string): string {
  return `${PORTFOLIO_ORIGIN}/api/portfolio/${encodeURIComponent(slug)}/og?v=${version}`;
}

/** Link row for a slug, for callers that do not already have it. */
export async function getLaunchKitOgLink(slug: string): Promise<{ content: PortfolioContent; agentId: string | null } | null> {
  const [row] = await db
    .select({ content: portfolioLinks.content, agentId: portfolioLinks.agentId })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.slug, slug));
  return row ?? null;
}
