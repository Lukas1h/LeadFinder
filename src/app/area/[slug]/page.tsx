import { notFound } from "next/navigation";
import type { Metadata, Viewport } from "next";
import { areaPageContent, areaPageLinks, getAreaPage } from "@/lib/areaPages";
import { AGENT_PAGE_PHOTOS } from "@/lib/agentPage";
import { INSTAGRAM_URL, PORTFOLIO_ORIGIN } from "@/lib/siteUrls";
import { AgentPageView } from "@/app/portfolio/[slug]/view";

// A fresh navigation from outside the app, same as the agent page.
export const instant = false;

/** White browser chrome instead of the admin app's dark theme color. */
export const viewport: Viewport = { themeColor: "#ffffff" };

/** Where the page lives for search: the main site forwards lukashahn.media/<slug> here. */
const canonical = (slug: string) => `https://www.lukashahn.media/${slug}`;

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const page = await getAreaPage((await params).slug);
  if (!page) return {};
  const c = await areaPageContent(page);
  const src = c.ogImage || (AGENT_PAGE_PHOTOS.find((p) => p.key === c.leadPhoto) ?? AGENT_PAGE_PHOTOS[0]).src;
  const images = [src.startsWith("http") ? src : `${PORTFOLIO_ORIGIN}${src}`];
  const url = canonical(page.slug);
  return {
    title: page.title,
    description: page.description,
    alternates: { canonical: url },
    robots: { index: true, follow: true },
    openGraph: { type: "website", url, title: page.title, description: page.description, siteName: "Hahn Media", locale: "en_US", images },
    twitter: { card: "summary_large_image", title: page.title, description: page.description, images },
  };
}

/**
 * A public area page (lib/areaPages.ts): the agent page as a link for this
 * area would be built, for anyone searching "real estate photographer
 * <town>". Not tracked — there's no agent behind a visit.
 */
export default async function AreaPage({ params }: { params: Promise<{ slug: string }> }) {
  const page = await getAreaPage((await params).slug);
  if (!page) notFound();
  const content = await areaPageContent(page);
  const links = await areaPageLinks();
  const url = canonical(page.slug);
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "ProfessionalService",
    "@id": `${url}#business`,
    name: "Hahn Media",
    url,
    description: page.description,
    telephone: "+1-541-430-3372",
    email: "lukas@lukashahn.media",
    priceRange: "$300–$700",
    parentOrganization: { "@id": "https://www.lukashahn.media/#business" },
    sameAs: [INSTAGRAM_URL],
    areaServed: page.towns.map((t) => {
      const [town, st] = t.split(",").map((x) => x.trim());
      return { "@type": "City", name: town, containedInPlace: { "@type": "State", name: st === "WA" ? "Washington" : page.region } };
    }),
  };
  const breadcrumbs = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Hahn Media", item: "https://www.lukashahn.media" },
      { "@type": "ListItem", position: 2, name: page.label, item: url },
    ],
  };
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify([jsonLd, breadcrumbs]).replace(/</g, "\\u003c") }} />
      <AgentPageView content={content} slug={null} agentPhone={null} apiBase={`/api/area/${page.slug}`} tracker={null} servingTowns={page.towns}
        intro={page.intro}
        homeHref="/"
        bookHref={`/book?a=${page.slug}`}
        areaLinks={links.filter((a) => a.slug !== page.slug).map((a) => ({ href: `/${a.slug}`, label: a.label }))}
      />
    </>
  );
}

