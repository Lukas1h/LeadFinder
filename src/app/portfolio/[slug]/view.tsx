import type { PortfolioContent, PortfolioListing } from "@/db/schema";
import { bookings } from "@/db/schema";
import { db } from "@/db";
import { inArray } from "drizzle-orm";
import { Fragment, Suspense } from "react";
import { Noto_Serif, Outfit } from "next/font/google";
import { listingCardPhotoNames } from "@/lib/listingCardPhotos";
import { resolveLukasPhone } from "@/lib/lukasPhones";
import { AGENT_PAGE_PHOTOS, AGENT_PAGE_VIDEOS, LUKAS_PHOTO, type AgentPagePhoto, type AgentPageVideoKey } from "@/lib/agentPage";
import { ListingCard, LoopVideo, MutableVideo } from "./client";
import { FeaturedShootSection } from "./featured";
import { Reviews, TrustStrip } from "./trust";
import { getFeaturedShoot } from "@/lib/portfolioFeatured";
import { formatPrice, resolvePortfolioPrices, type PortfolioPrices } from "@/lib/portfolioPrices";
import { flyerTiers } from "@/lib/bookingMenu";
import { inArea, type ShooterMarket } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { templateForLinkArea } from "@/lib/pageFacts";
import { checklistServices, resolveMenu, SERVICE_LABELS, SERVICE_SHORT_LABELS, SOCIAL_KIT, type ResolvedMenu } from "@/lib/pricingMenu";
import { INSTAGRAM_URL } from "@/lib/siteUrls";

// Same brand pairing as the main site and the client gallery: Noto Serif for
// headings, Outfit for everything else.
export const notoSerif = Noto_Serif({
  subsets: ["latin"],
  weight: ["400", "700"],
  style: ["normal", "italic"],
  variable: "--font-portfolio-serif",
});
export const outfit = Outfit({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-portfolio-sans",
});

export const serif = "font-[family-name:var(--font-portfolio-serif)]";

// Where the "Trusted by agents at" logo strip sits: right under the hero video, or after the photos.
const TRUST_STRIP_POSITION = "afterVideo" as "afterVideo" | "afterPhotos";

/**
 * The agent page itself, shared by a personal link (page.tsx, an agent's
 * portfolio_links row) and a public area page (src/app/area, lib/areaPages.ts:
 * the same page for a whole area, on the main site for search). `apiBase` is
 * the path family its vCard and listing photos are served under (each route
 * checks the photo belongs to that page); `tracker` is the visit tracker, if any.
 */
export async function AgentPageView({
  content: c,
  slug,
  agentPhone,
  apiBase,
  tracker,
  servingTowns,
  intro,
  homeHref,
  areaLinks,
  bookHref: bookHrefProp,
}: {
  content: PortfolioContent;
  /** The link's slug, for its featured shoot; null on an area page. */
  slug: string | null;
  agentPhone: string | null;
  apiBase: string;
  tracker: React.ReactNode;
  /** Area pages: the towns it covers, listed in the footer. */
  servingTowns?: string[];
  /** Area pages: a paragraph under the headline. */
  intro?: string;
  /** Area pages: where the logo goes (the main site), and the other areas, linked in the footer. */
  homeHref?: string;
  areaLinks?: { href: string; label: string }[];
  /** Area pages: their booking form link (/book?a=<slug>). Default: this link's own. */
  bookHref?: string;
}) {
  const area = c.area?.trim() || "Eugene";
  const firstName = c.agentFirstName?.trim() || "";
  // The markets (database rows, lib/marketsData.ts) answer every "which
  // market / what price / what footer / whose photos" question on the page.
  const mk = await getMarkets();
  // A shooter-market page (shooterMarketForArea also picks its prices, footer
  // and vCard) closes the portfolio with a few of its shooter's own photos.
  const shooter = mk.shooterMarketForArea(area);
  const shooterPhotos = shooterPhotoRow(shooter);
  const video = AGENT_PAGE_VIDEOS[(c.video ?? "summit") as AgentPageVideoKey] ?? AGENT_PAGE_VIDEOS.summit;
  const showOffer = c.showOffer ?? true;
  const showTour = c.showTourOfHomes ?? true;
  // Off for every link made before 2026-11-12: those pages stay exactly as they were sent.
  const newStyle = c.newStyle ?? false;
  // Prices: the market wins over the area template. Its `prices` override the
  // template's content.prices, which override the defaults in
  // lib/portfolioPrices.ts. For Lukas's own areas (no shooter market) that is
  // the market the town falls in (local / regional). A page's own locked
  // prices still sit on top, so an agent who has seen a price keeps it.
  const template = await templateForLinkArea(area, mk);
  const market = shooter ?? mk.get(mk.marketFor({ city: area }));
  const prices = resolvePortfolioPrices({
    ...template?.content.prices,
    ...market?.templatePrices,
    ...market?.prices,
    ...c.prices,
  });

  // The closing full-width photo stays put; the lead photo jumps to the front of the rest.
  const closing = AGENT_PAGE_PHOTOS[AGENT_PAGE_PHOTOS.length - 1];
  const photos = AGENT_PAGE_PHOTOS.slice(0, -1);
  const lead = photos.findIndex((p) => p.key === c.leadPhoto);
  if (lead > 0) photos.unshift(photos.splice(lead, 1)[0]);
  photos.push(closing);

  // A big hero (the video), a row of photos under it, then more photos. Each
  // grid only ever shows full rows — see PhotoGrid. Old links may still carry
  // beforeAfter/beforeSrc/afterSrc in their content JSON; they're ignored.
  const gridBottom = photos.slice(0, 6);
  const featureLast = photos[photos.length - 1];
  // A link can name only each card's street (content.streetOnly, set from its
  // area template): done here, so the full address never reaches the page's HTML.
  const streetOnly = c.streetOnly ?? false;
  const listings = (c.listings ?? []).map((l) => (streetOnly ? { ...l, address: streetName(l.address), city: "" } : l));
  const featured = c.featuredBookingId && slug ? await getFeaturedShoot(c.featuredBookingId, slug).catch(() => null) : null;

  // Which of Lukas's numbers this page (and its vCard) shows: the link's own
  // pick, else by the agent's area code, else the market (lib/lukasPhones.ts).
  // An area page (no slug) is the website: never the personal 541 number.
  const PHONE = resolveLukasPhone({ myPhone: c.myPhone, agentPhone, marketKey: market?.key, marketState: market?.state, website: !slug, market, markets: mk });

  // The booking form (src/app/book): the agent's own link prefills them; an
  // area page passes its own (?a=<area>). Relative, so it works on both
  // lukashahn.media (forwarded by the main site) and r.lukashahn.media.
  const bookHref = bookHrefProp ?? (slug ? `/book?p=${encodeURIComponent(slug)}` : "/book");
  // An agent page (a personal link, sent mid-text) leads with Save contact; an
  // area page is the website, where people book outright, so Book leads there.
  const bookFirst = !slug;

  const tiles: { title: string; body: React.ReactNode; ownShootsOnly?: boolean }[] = newStyle
    ? NEW_TILES.filter((t) => !(shooter && t.ownShootsOnly))
    : CLASSIC_TILES;
  const whySection = (
        <section data-section="why" className={`px-4 ${newStyle ? "pt-10 md:pt-[clamp(56px,8vw,88px)]" : "pt-[clamp(56px,8vw,88px)]"}`}>
          {/* New style on a phone: the tiles shrink to one small card of bullets (Lukas, 2026-12-01). */}
          {newStyle && (
            <ul className="mx-auto max-w-[420px] space-y-2 bg-[#F9F4F1] px-6 py-5 text-[16px] font-semibold leading-snug md:hidden">
              {WHY_BULLETS.map((b) => (
                <li key={b} className="flex items-center gap-3">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#D67F1F" strokeWidth="2.4" aria-hidden className="shrink-0">
                    <path d="M5 12.5l4.5 4.5L19 7.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {b}
                </li>
              ))}
            </ul>
          )}
          <div
            className={`mx-auto grid max-w-[1040px] grid-cols-1 text-center ${
              !newStyle
                ? "bg-[#F9F4F1] md:grid-cols-3"
                : tiles.length === 3
                  ? "hidden gap-px bg-[#181A1C]/10 md:grid md:grid-cols-3"
                  : "hidden gap-px bg-[#181A1C]/10 md:grid md:grid-cols-2 lg:grid-cols-4"
            }`}
          >
            {tiles.map((f, i) => (
              <div
                key={f.title}
                className={`px-[clamp(24px,3vw,36px)] py-[30px] ${
                  newStyle ? "bg-[#F9F4F1]" : i > 0 ? "border-t border-[#181A1C]/10 md:border-t-0 md:border-l" : ""
                }`}
              >
                <h3 className={`${serif} text-[21px] font-bold`}>{f.title}</h3>
                <p className="mt-2 text-base leading-[1.55] text-pretty text-[#181A1C]/78">{f.body}</p>
              </div>
            ))}
          </div>
        </section>

  );
  const menu = resolveMenu(prices, market?.pricingMenu);
  const pricingSection = (
        <section id="pricing" data-section="pricing" className="px-4 pt-[clamp(44px,6vw,64px)]">
          <div className="mx-auto max-w-[672px]">
            <h2 className={`${serif} text-center text-[clamp(30px,4vw,40px)] font-bold tracking-[-0.02em]`}>Pricing</h2>
            {menu?.autoSwitch ? (
              <>
                <AutoMenuPricing menu={menu} />
                {menu.notes.length > 0 && (
                  <div className="mt-4 space-y-1 px-1 text-xs leading-snug text-[#181A1C]/60">
                    {menu.notes.map((n) => (
                      <p key={n}>{n}</p>
                    ))}
                  </div>
                )}
              </>
            ) : menu ? (
              <>
                <MenuPricing menu={menu} />
                <div className="mt-6 border-t border-[#181A1C]/15">
                  <FlyerRow prices={prices} />
                </div>
                {menu.notes.length > 0 && (
                  <div className="mt-4 space-y-1 px-1 text-xs leading-snug text-[#181A1C]/60">
                    {menu.notes.map((n) => (
                      <p key={n}>{n}</p>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <>
                <PhotoPackage prices={prices} />
                <div className="mt-6 border-t border-[#181A1C]/15">
                  <FlyerRow prices={prices} />
                  {prices.drone > 0 && <PriceRow name={SERVICE_LABELS.drone} price={formatPrice(prices.drone, true)} />}
                  {prices.floorPlans > 0 && <PriceRow name={SERVICE_LABELS.floorPlan} price={formatPrice(prices.floorPlans, true)} />}
                  {prices.zillow3d > 0 && <PriceRow name={SERVICE_LABELS.zillow3d} price={formatPrice(prices.zillow3d, true)} />}
                  {prices.reel > 0 && <PriceRow name={SERVICE_LABELS.reel} price={formatPrice(prices.reel, true)} />}
                  {prices.socialWalkthrough > 0 && (
                    <PriceRow name={SERVICE_LABELS.socialWalkthrough} price={formatPrice(prices.socialWalkthrough, true)} />
                  )}
                  {prices.video > 0 && <PriceRow name={SERVICE_LABELS.video} price={formatPrice(prices.video, true)} />}
                  {prices.twilight > 0 && <PriceRow name="Twilight (per image)" price={formatPrice(prices.twilight, true)} />}
                  {prices.staging > 0 && <PriceRow name="Virtual staging (per image)" price={formatPrice(prices.staging, true)} />}
                </div>
              </>
            )}
          </div>
        </section>
  );

  return (
    <div
      className={`${notoSerif.variable} ${outfit.variable} min-h-screen scroll-smooth bg-white font-[family-name:var(--font-portfolio-sans)] text-[#181A1C] antialiased`}
    >
      <header className="sticky top-0 z-50 border-b border-[#181A1C]/10 bg-white/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1152px] items-center justify-between gap-4 px-[clamp(16px,3vw,24px)] py-5">
          <a href={homeHref ?? "#top"} className="flex flex-col leading-none text-[#181A1C]">
            <span className={`${serif} text-[clamp(24px,3vw,30px)] font-bold tracking-[-0.025em]`}>Hahn Media</span>
            <span className="mt-0.5 text-[10px] font-medium uppercase tracking-[0.3em] text-[#181A1C]/70">
              Real Estate Photo &amp; Video
            </span>
          </a>
          {bookFirst ? (
            // Area pages are the website (visitors from search, not mid-text with
            // Lukas): Book leads, Save contact is the outline secondary (sm and up).
            <div className="flex shrink-0 items-center gap-3">
              <a
                href={`${apiBase}/vcard`}
                data-track="save_contact"
                data-track-detail="header"
                className="hidden min-h-11 items-center whitespace-nowrap border border-[#181A1C] px-[22px] text-xs font-medium uppercase tracking-[0.3em] text-[#181A1C] hover:bg-[#181A1C] hover:text-white sm:inline-flex"
              >
                Save contact
              </a>
              <a
                href={bookHref}
                data-track="book_shoot"
                data-track-detail="header"
                className="inline-flex min-h-11 items-center whitespace-nowrap border border-[#181A1C] bg-[#181A1C] px-[22px] text-xs font-medium uppercase tracking-[0.3em] text-white hover:bg-white hover:text-[#181A1C]"
              >
                Book a shoot
              </a>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-3 sm:gap-6">
              {/* Secondary: Save contact stays the page's one call to action. No room
                  next to it on a phone without squeezing the wordmark, so phones get
                  Book in the footer instead. */}
              <a
                href={bookHref}
                data-track="book_shoot"
                data-track-detail="header"
                className="hidden text-xs font-medium uppercase tracking-[0.2em] text-[#181A1C]/60 underline-offset-4 hover:text-[#181A1C] hover:underline sm:inline"
              >
                Book
              </a>
              <a
                href={`${apiBase}/vcard`}
                data-track="save_contact"
                data-track-detail="header"
                className="inline-flex min-h-11 items-center whitespace-nowrap border border-[#181A1C] px-[22px] text-xs font-medium uppercase tracking-[0.3em] text-[#181A1C] hover:bg-[#181A1C] hover:text-white"
              >
                Save contact
              </a>
            </div>
          )}
        </div>
      </header>

      <main id="top">
        {featured && <FeaturedShootSection shoot={featured} />}
        {/* Hero */}
        {newStyle ? (
          <section data-section="hero" className="px-4 pt-[clamp(20px,3vw,32px)] pb-[clamp(20px,3vw,28px)] text-center">
            <div className="mx-auto flex max-w-[760px] flex-col items-center">
              <h1 className={`${serif} text-[clamp(34px,5.6vw,58px)] font-bold leading-[1.1] tracking-[-0.02em] text-balance`}>
                Real estate photo &amp; video {inArea(area).split(" ")[0]} <span className="text-[#D67F1F]">{area}</span>
              </h1>
              {intro && <p className="mt-4 max-w-[640px] text-[clamp(16px,1.9vw,18px)] leading-[1.55] text-pretty text-[#181A1C]/75">{intro}</p>}
              {showTour && (
                <p className="mt-3 text-[clamp(14px,1.8vw,16px)] font-semibold uppercase tracking-[0.18em] text-[#995000]">Featured in the Eugene Tour of Homes</p>
              )}
            </div>
          </section>
        ) : (
          <>
        <section data-section="hero" className="px-4 pt-[clamp(32px,5vw,56px)] pb-[clamp(28px,4vw,40px)] text-center">
          <div className="mx-auto flex max-w-[760px] flex-col items-center">
            {showTour && (
              <p className="mb-3.5 text-[13px] font-medium uppercase tracking-[0.2em] text-[#995000]">
                Featured in the Eugene Tour of Homes
              </p>
            )}
            <h1 className={`${serif} text-[clamp(34px,5.6vw,58px)] font-bold leading-[1.1] tracking-[-0.02em] text-balance`}>
              Real estate photo &amp; video {inArea(area).split(" ")[0]} <span className="text-[#D67F1F]">{area}</span>
            </h1>
            <p className="mt-4 text-[clamp(17px,2vw,20px)] text-[#181A1C]/75">Cinematic media that sells listings quicker.</p>
            {!newStyle && showOffer && (
              <a
                href={bookHref}
                data-track="book_shoot"
                data-track-detail="$50 off (top)"
                className="mt-5 inline-flex items-baseline gap-2.5 bg-[#F9F4F1] px-5 py-2.5 text-[#181A1C] hover:bg-[#F3EAE3]"
              >
                <span className={`${serif} text-base font-bold text-[#D67F1F]`}>$50 off</span>
                <span className="text-base font-medium">your first shoot</span>
              </a>
            )}
            <p className="mt-4 max-w-[420px] text-[15px] leading-[1.5] text-pretty text-[#181A1C]/72">
              <span className="font-semibold text-[#181A1C]">Every shoot guaranteed.</span> Not happy with the images? I reshoot at no cost.
            </p>
          </div>
        </section>

          </>
        )}

        {/* Portfolio */}
        <section id="portfolio" className="px-4">
          <div className="mx-auto max-w-[1040px]">
            <div data-section="video">
              {newStyle ? <LoopVideo src={video.mp4} poster={video.poster} title={video.title} /> : <MutableVideo id={video.id} title={video.title} />}
            </div>
            {TRUST_STRIP_POSITION === "afterVideo" && <TrustStrip />}
            {newStyle ? (
              <FullGallery />
            ) : (
              <PhotoGrid photos={gridBottom} desktopRows={2} className="mt-2 sm:mt-3" />
            )}
            {!newStyle && featureLast && (
              // eslint-disable-next-line @next/next/no-img-element -- static sample photo
              <img
                src={featureLast.src}
                alt={featureLast.alt}
                loading="lazy"
                data-section="photos"
                className="mt-2 aspect-[3/2] w-full bg-[#F9F4F1] object-cover sm:mt-3"
              />
            )}
            {shooterPhotos && (
              <ShooterPhotos name={shooterPhotos.name} photos={shooterPhotos.photos} mobileSwap={newStyle ? MOBILE_SHOOTER_SWAP : []} />
            )}
            {TRUST_STRIP_POSITION === "afterPhotos" && <TrustStrip />}
          </div>
        </section>

        {!newStyle && whySection}

        {/* Recent listings */}
        {listings.length > 0 && (
          <section data-section="listings" className={`px-4 ${newStyle ? "pt-[clamp(56px,8vw,88px)]" : "pt-[clamp(64px,9vw,104px)]"}`}>
            <div className="mx-auto max-w-[1040px]">
              <h2 className={`${serif} mb-[clamp(32px,5vw,48px)] text-center text-[clamp(30px,4vw,40px)] font-bold tracking-[-0.02em]`}>
                {streetOnly ? "Recent work" : `Recent listings near ${area}`}
              </h2>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-4">
                {/* The cards' photos come from Dropbox, so they stream in after the rest of the page. */}
                <Suspense fallback={listings.map((l) => <ListingCard key={l.bookingId} listing={{ ...l, photos: [] }} newStyle={newStyle} />)}>
                  <ListingCards apiBase={apiBase} listings={listings} newStyle={newStyle} />
                </Suspense>
              </div>
            </div>
          </section>
        )}


        {newStyle && whySection}

        {/* Testimonial */}
        <Reviews serif={serif} nameOnly={!!c.testimonialNameOnly} />


        {pricingSection}

        <SaveContact bookHref={bookFirst ? bookHref : null} vcardHref={`${apiBase}/vcard`} firstName={firstName} showOffer={showOffer} phone={PHONE} tight={newStyle} />
      </main>
      {tracker}

      <footer className="border-t border-[#181A1C]/10 px-4 py-7">
        <div className="mx-auto flex max-w-[1152px] flex-wrap justify-between gap-x-6 gap-y-2 text-[13px] text-[#181A1C]/62">
          <span>Hahn Media · Lukas Hahn · <a href={INSTAGRAM_URL} target="_blank" rel="noopener" className="underline-offset-4 hover:text-[#181A1C] hover:underline">@hahn__media</a></span>
          {!bookFirst && (
            <a href={bookHref} data-track="book_shoot" data-track-detail="footer" className="underline underline-offset-4 hover:text-[#181A1C] sm:hidden">
              Book a shoot
            </a>
          )}
          <span>{shooter?.pageLocation ?? "Eugene & Roseburg, Oregon"}</span>
          {servingTowns && servingTowns.length > 0 && <span className="w-full">Serving {servingTowns.join(", ")}</span>}
          {areaLinks && areaLinks.length > 0 && (
            <nav aria-label="Other areas" className="flex w-full flex-wrap gap-x-4 gap-y-1">
              <a href={homeHref ?? "/"} className="hover:text-[#181A1C]">Hahn Media home</a>
              {areaLinks.map((l) => (
                <a key={l.href} href={l.href} className="hover:text-[#181A1C]">
                  {l.label}
                </a>
              ))}
            </nav>
          )}
          <p className="w-full pt-2 text-center text-[#181A1C]/50">
            <span className="italic">&ldquo;Commit to the Lord whatever you do, and he will establish your plans.&rdquo;</span> Proverbs 16:3
          </p>
        </div>
      </footer>
    </div>
  );
}

/** Each card with its photos (lib/listingCardPhotos.ts), served through the slug-scoped photo route. */
/**
 * Just the street of an address: "3460 McMillan St" → "McMillan St",
 * "1353 Dalton Ct #2" → "Dalton Ct". Drops the house number, any unit and
 * anything after a comma (town, state, zip).
 */
function streetName(address: string): string {
  const street = address
    .split(",")[0]
    .replace(/\s+(#|apt\.?|unit|ste\.?|suite|spc\.?|space)\s*\S+$/i, "")
    .replace(/^\s*\d+[a-z]?(-\d+)?\s+/i, "")
    .trim();
  return street || address.split(",")[0].trim();
}

async function ListingCards({ apiBase, listings, newStyle }: { apiBase: string; listings: PortfolioListing[]; newStyle: boolean }) {
  const rows = await db
    .select({ id: bookings.id, link: bookings.dropboxFolderLink, highlights: bookings.highlightPhotos })
    .from(bookings)
    .where(inArray(bookings.id, listings.map((l) => l.bookingId)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const cards = await Promise.all(
    listings.map(async (l) => {
      const row = byId.get(l.bookingId);
      const names = row?.link ? await listingCardPhotoNames(row.link, row.highlights).catch(() => []) : [];
      return {
        ...l,
        photos: names.map((name) => `${apiBase}/listing-photo?bookingId=${l.bookingId}&name=${encodeURIComponent(name)}`),
      };
    })
  );
  return cards.map((l) => <ListingCard key={l.bookingId} listing={l} newStyle={newStyle} />);
}

/**
 * Two columns by two rows below lg, three columns by `desktopRows` from lg up
 * — photos past what fills those rows are hidden at that size, so a grid never
 * ends on a half-empty row.
 */
export function PhotoGrid({ photos, desktopRows, className }: { photos: AgentPagePhoto[]; desktopRows: number; className?: string }) {
  if (photos.length === 0) return null;
  const small = 4;
  const large = 3 * desktopRows;
  return (
    <div data-section="photos" className={`grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-3 ${className ?? ""}`}>
      {photos.slice(0, Math.max(small, large)).map((p, i) => {
        const visibility = i >= small && i < large ? "hidden lg:block" : i < small && i >= large ? "lg:hidden" : "";
        return (
          // eslint-disable-next-line @next/next/no-img-element -- static sample photo
          <img
            key={p.key}
            src={p.src}
            alt={p.alt}
            loading="lazy"
            className={`aspect-[3/2] w-full bg-[#F9F4F1] object-cover ${visibility}`}
          />
        );
      })}
    </div>
  );
}

function PriceRow({ name, price }: { name: string; price: string }) {
  return (
    <div className="flex items-baseline justify-between gap-6 border-b border-[#181A1C]/15 px-1 py-6">
      <p className="text-lg">{name}</p>
      <p className="font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[26px] font-bold">{price}</p>
    </div>
  );
}

/**
 * Print media: a PriceRow with a small "starting at" over the price, and the
 * spec and bigger tiers in small print under the name.
 */
function FlyerRow({ prices }: { prices: PortfolioPrices }) {
  if (prices.flyers <= 0) return null;
  // The bigger runs: "150 for $124 · 200 for $149 · 250 for $174 · 300 for $199".
  const tiers = flyerTiers(prices)
    .filter((t) => t.quantity > 100)
    .map((t) => `${t.quantity} for ${formatPrice(t.price)}`)
    .join(" · ");
  return (
    <div className="flex items-center justify-between gap-6 border-b border-[#181A1C]/15 px-1 py-6">
      <div>
        <p className="text-lg">Custom Flyers</p>
        <p className="mt-1 text-xs leading-snug text-[#181A1C]/60">
          100 flyers, double-sided 8.5&times;11 glossy
          {tiers && (
            <>
              <br />
              {tiers}
            </>
          )}
        </p>
      </div>
      <div className="text-right leading-none">
        <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#181A1C]/55">Starting at</p>
        <p className="mt-1 font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[26px] font-bold">{formatPrice(prices.flyers)}</p>
      </div>
    </div>
  );
}

/** The original page's three tiles. */
const CLASSIC_TILES = [
  {
    title: "Quick turnaround",
    body: (
      <>
        Shot within a day or two of booking. Photos delivered in <b>24 hours</b>.
      </>
    ),
  },
  {
    title: "Edited by hand, not AI",
    body: (
      <>
        Every photo is edited in house by a <b>real person</b>.
      </>
    ),
  },
  {
    title: "Licensed and insured",
    body: (
      <>
        <b>FAA Part 107</b> certified drone pilot, fully <b>insured</b>. Your listing and your brokerage are covered.
      </>
    ),
  },
];

/** The new style's tiles squeezed into a phone-sized card (the why section below md). */
const WHY_BULLETS = ["Next day delivery", "Hand edited, no AI", "Licensed and insured"];

/** The new style's tiles: what an agent gets, not what Lukas does. */
const NEW_TILES = [
  {
    title: "Get your photos scheduled for tomorrow",
    body: (
      <>
        Usually free <b>same or next day</b>, so a booked-up photographer never holds your listing back.
      </>
    ),
  },
  {
    // Only on pages for Lukas's own areas (local / regional): shooter-market
    // shoots are other photographers', so he doesn't promise their pace (2026-11-27).
    ownShootsOnly: true,
    title: "In and out in as little as 45 minutes",
    body: (
      <>
        Barely an interruption for your sellers. <b>Next morning turnaround.</b>
      </>
    ),
  },
  {
    title: "Real edits, no AI",
    body: (
      <>
        Every photo edited by hand by a <b>real person</b>.
      </>
    ),
  },
  {
    title: "Licensed and insured",
    body: (
      <>
        <b>FAA Part 107</b> certified drone pilot, fully <b>insured</b>. Your listing and your brokerage are covered.
      </>
    ),
  },
];

/**
 * Pricing lead for a market without packages: photos at prices.photo, with
 * the two biggest selling points (hand editing and next-morning delivery)
 * right under the name. Add-ons follow as rows under the card.
 */
function PhotoPackage({ prices }: { prices: PortfolioPrices }) {
  const perks = ["Edited by hand, not AI", "Next morning turnaround"];
  return (
    <div className="relative mt-[clamp(32px,4vw,44px)] border-2 border-[#D67F1F] px-[clamp(20px,3vw,32px)] pt-8 pb-[clamp(20px,3vw,28px)]">
      <span className="absolute -top-3.5 left-[clamp(20px,3vw,32px)] bg-[#D67F1F] px-3 py-1 text-xs font-bold uppercase tracking-[0.16em] text-white">
        Most booked
      </span>
      <div className="flex items-start justify-between gap-4 sm:gap-6">
        <div className="min-w-0">
          <p className="text-[clamp(20px,2.4vw,24px)] font-semibold leading-tight">Interior &amp; Exterior Photography</p>
          <ul className="mt-2.5 list-disc space-y-1 pl-5 text-[clamp(16px,1.9vw,18px)] font-semibold leading-snug text-[#995000] marker:text-[#D67F1F]">
            {perks.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
        <p className="font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[clamp(34px,4.4vw,42px)] font-bold leading-none text-[#D67F1F]">
          {formatPrice(prices.photo)}
        </p>
      </div>
    </div>
  );
}

/**
 * Pricing for a market with packages (lib/pricingMenu.ts): the perks, the
 * package cards cheapest first (featured one in the "Most booked" orange
 * border), a quiet photos-only row and the add-on tiles.
 */
function MenuPricing({ menu }: { menu: ResolvedMenu }) {
  const perks = ["Edited by hand, not AI", "Next morning turnaround"];
  return (
    <>
      <ul className="mt-4 flex flex-wrap justify-center gap-x-6 gap-y-1 text-[clamp(15px,1.8vw,17px)] font-semibold text-[#995000]">
        {perks.map((p) => (
          <li key={p} className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-full bg-[#D67F1F]" aria-hidden />
            {p}
          </li>
        ))}
      </ul>
      <div className="mt-[clamp(28px,4vw,40px)] grid gap-x-4 gap-y-6 md:grid-cols-2">
        {menu.packages.map((p) => {
          const items = p.includes;
          return (
            <div
              key={p.key}
              className={`relative flex flex-col px-5 pb-5 ${p.featured ? "border-2 border-[#D67F1F] pt-7" : "border border-[#181A1C]/15 pt-5"}`}
            >
              {p.featured && (
                <span className="absolute -top-3.5 left-5 bg-[#D67F1F] px-3 py-1 text-xs font-bold uppercase tracking-[0.16em] text-white">Most booked</span>
              )}
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-[clamp(19px,2.2vw,22px)] font-semibold leading-tight">{p.name}</p>
                  {p.tagline && <p className="mt-1 text-sm leading-snug text-[#181A1C]/65">{p.tagline}</p>}
                </div>
                <div className="shrink-0 text-right">
                  <p
                    className={`font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[clamp(30px,3.6vw,36px)] font-bold leading-none ${p.featured ? "text-[#D67F1F]" : ""}`}
                  >
                    {formatPrice(p.price)}
                  </p>
                  {p.partsTotal > p.price && (
                    <p className="mt-1.5 text-xs font-semibold uppercase tracking-[0.12em] text-[#995000]">Save {formatPrice(p.partsTotal - p.price)}</p>
                  )}
                </div>
              </div>
              <ul className="mt-3 space-y-1 text-[15px] leading-snug text-[#181A1C]/78">
                {items.map((s) => (
                  <li key={s} className="flex gap-2">
                    <span className="text-[#D67F1F]" aria-hidden>
                      &#10003;
                    </span>
                    {SERVICE_LABELS[s]}
                  </li>
                ))}
              </ul>
              {Object.entries(p.addOnPrices ?? {}).map(([s, v]) => (
                <p key={s} className="mt-2 text-sm text-[#181A1C]/65">
                  Add {SERVICE_LABELS[s as keyof typeof SERVICE_LABELS].toLowerCase()} {formatPrice(v, true)}
                </p>
              ))}
            </div>
          );
        })}
      </div>
      <div className="mt-5 flex items-baseline justify-between gap-4 border-b border-[#181A1C]/15 px-1 pb-4">
        <p className="text-[16px] font-semibold">Photos only</p>
        <p className="font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[22px] font-bold leading-none">{formatPrice(menu.photos)}</p>
      </div>
      <div className="flex items-baseline justify-between gap-4 border-b border-[#181A1C]/15 px-1 py-4">
        <p className="text-[16px] font-semibold">
          {SOCIAL_KIT.name} — Free
          <span className="mt-0.5 block text-sm font-normal text-[#181A1C]/65">{SOCIAL_KIT.note}</span>
        </p>
      </div>
      {menu.addOns.length > 0 && (
        <>
          <p className="mt-6 text-xs font-semibold uppercase tracking-[0.16em] text-[#181A1C]/62">Add-ons</p>
          <div className="mt-2.5 grid grid-cols-2 gap-2.5 md:grid-cols-3">
            {menu.addOns.map((a) => (
              <div key={a.key} className="bg-[#F9F4F1] px-3.5 py-3">
                <p className="font-[family-name:var(--font-portfolio-serif)] text-[20px] font-bold leading-none text-[#D67F1F]">
                  {formatPrice(a.price, a.unit !== "per image")}
                  {a.unit === "per image" && <span className="font-[family-name:var(--font-portfolio-sans)] text-[13px] font-semibold text-[#181A1C]/60"> / image</span>}
                </p>
                <p className="mt-1.5 text-[15px] font-semibold leading-snug">{a.name}</p>
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/**
 * Pricing for an autoSwitch market (2026-12-29 California): the package cards
 * as a comparison table (the same checklist rows on each, missing ones greyed
 * and struck, the social kit free), then the add-ons in the market's order,
 * split "Most listings add" / "Also available". Same layout as the booking flow.
 */
function AutoMenuPricing({ menu }: { menu: ResolvedMenu }) {
  const perks = ["Edited by hand, not AI", "Next morning turnaround"];
  const rows = checklistServices(menu.packages);
  const hasPhotosOnly = menu.packages.some((p) => p.includes.length === 1);
  const main = menu.addOns.filter((a) => a.group !== "more");
  const more = menu.addOns.filter((a) => a.group === "more");
  const addOnPriceText = (a: ResolvedMenu["addOns"][number]) =>
    a.key === "flyers" ? `from ${formatPrice(a.price)}` : a.unit === "per image" ? `${formatPrice(a.price, true)} per image` : formatPrice(a.price, true);
  const addOnList = (title: string, list: ResolvedMenu["addOns"], quiet: boolean) =>
    list.length > 0 && (
      <>
        <p className="mt-6 text-xs font-semibold uppercase tracking-[0.16em] text-[#181A1C]/62">{title}</p>
        <div className="mt-1 border-t border-[#181A1C]/15">
          {list.map((a) => (
            <div key={a.key} className="flex items-baseline justify-between gap-4 border-b border-[#181A1C]/15 px-1 py-3.5">
              <p className={`text-[16px] ${quiet ? "" : "font-semibold"}`}>
                {a.name}
                {a.popular && !quiet && (
                  <span className="ml-2 bg-[#F9F4F1] px-1.5 py-0.5 align-middle text-[10px] font-bold uppercase tracking-[0.14em] text-[#995000]">Popular</span>
                )}
              </p>
              <p className={`whitespace-nowrap ${quiet ? "text-[16px] text-[#181A1C]/70" : "font-[family-name:var(--font-portfolio-serif)] text-[20px] font-bold leading-none"}`}>
                {addOnPriceText(a)}
              </p>
            </div>
          ))}
        </div>
      </>
    );
  return (
    <>
      <ul className="mt-4 flex flex-wrap justify-center gap-x-6 gap-y-1 text-[clamp(15px,1.8vw,17px)] font-semibold text-[#995000]">
        {perks.map((p) => (
          <li key={p} className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-full bg-[#D67F1F]" aria-hidden />
            {p}
          </li>
        ))}
      </ul>
      <div className={`mt-[clamp(28px,4vw,40px)] grid gap-x-3 gap-y-6 ${menu.packages.length >= 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
        {menu.packages.map((p) => (
          <div
            key={p.key}
            className={`relative flex flex-col px-4 pb-5 ${p.featured ? "border-2 border-[#D67F1F] pt-7" : "border border-[#181A1C]/15 pt-5"}`}
          >
            {p.featured && (
              <span className="absolute -top-3.5 left-4 bg-[#D67F1F] px-3 py-1 text-xs font-bold uppercase tracking-[0.16em] text-white">Best value</span>
            )}
            <p className="text-[clamp(18px,2.1vw,21px)] font-semibold leading-tight">{p.name}</p>
            <p
              className={`mt-2 font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[clamp(30px,3.6vw,34px)] font-bold leading-none ${p.featured ? "text-[#D67F1F]" : ""}`}
            >
              {formatPrice(p.price)}
            </p>
            {p.partsTotal > p.price && (
              <p className="mt-1.5 text-xs font-semibold uppercase tracking-[0.1em] text-[#995000]">Save {formatPrice(p.partsTotal - p.price)} vs. à la carte</p>
            )}
            <ul className="mt-3 space-y-1 text-[15px] leading-snug">
              {rows.map((s) => {
                const has = p.includes.includes(s);
                return (
                  <li key={s} className={`flex gap-2 ${has ? "text-[#181A1C]/85" : "text-[#181A1C]/35 line-through"}`}>
                    <span className={`w-3 shrink-0 text-center ${has ? "text-[#D67F1F]" : ""}`} aria-hidden>
                      {has ? "✓" : "–"}
                    </span>
                    <span>
                      {SERVICE_SHORT_LABELS[s]}
                      {!has && <span className="sr-only"> (not included)</span>}
                    </span>
                  </li>
                );
              })}
              <li className="flex gap-2 text-[#181A1C]/70">
                <span className="w-3 shrink-0 text-center" aria-hidden>
                  &#127873;
                </span>
                {SOCIAL_KIT.name} (free)
              </li>
            </ul>
          </div>
        ))}
      </div>
      {!hasPhotosOnly && (
        <div className="mt-5 flex items-baseline justify-between gap-4 border-b border-[#181A1C]/15 px-1 pb-4">
          <p className="text-[16px] font-semibold">Photos only</p>
          <p className="font-[family-name:var(--font-portfolio-serif)] whitespace-nowrap text-[22px] font-bold leading-none">{formatPrice(menu.photos)}</p>
        </div>
      )}
      {addOnList("Most listings add", main, false)}
      {addOnList("Also available", more, true)}
      <p className="mt-5 px-1 text-sm text-[#181A1C]/70">Pick à la carte and we&apos;ll always bill the lowest package price.</p>
    </>
  );
}

/**
 * New-style pages: the portfolio photos under the full-width video — a grid
 * of eight (two columns on a phone, four on desktop, so rows are always full),
 * the flyers mockup full width, a second grid of eight, and the lead photo
 * (pf-01) full width to close. Never a big photo straight under the video and
 * never two big ones stacked, so the list's last two photos are left out. Uses
 * AGENT_PAGE_PHOTOS in its own order; the per-link lead photo doesn't apply.
 */
/** The first full-width image: two of Lukas's flyers on a table (print media; 2026-11-30). pf-05 (p[9]) is left out. */
export const FLYERS_MOCKUP: AgentPagePhoto = {
  key: "flyers-mockup",
  src: "/agent-page/flyers-mockup.jpg",
  alt: "Two custom real estate listing flyers printed by Hahn Media on a wood table",
};
function FullGallery() {
  const p = AGENT_PAGE_PHOTOS;
  const wide = (photo: AgentPagePhoto) => (
    // eslint-disable-next-line @next/next/no-img-element -- static portfolio photo
    <img key={photo.key} src={photo.src} alt={photo.alt} loading="lazy" className="mt-2 aspect-[3/2] w-full bg-[#F9F4F1] object-cover sm:mt-3" />
  );
  // Each item: a photo and where it shows ("desktop" = lg up only, "mobile" = below lg only).
  const grid = (items: [AgentPagePhoto, ("desktop" | "mobile")?][]) => (
    <div className="mt-2 grid grid-cols-2 gap-2 sm:mt-3 sm:gap-3 lg:grid-cols-4">
      {items.map(([photo, only]) => (
        // eslint-disable-next-line @next/next/no-img-element -- static portfolio photo
        <img
          key={`${photo.key}-${only ?? "all"}`}
          src={photo.src}
          alt={photo.alt}
          loading="lazy"
          className={`aspect-[3/2] w-full bg-[#F9F4F1] object-cover ${only === "desktop" ? "hidden lg:block" : only === "mobile" ? "lg:hidden" : ""}`}
        />
      ))}
    </div>
  );
  // Below lg each grid is four photos, not eight, so agents reach the
  // pricing (Lukas, 2026-12-01): the first grid keeps its first four; the
  // second keeps its 1st and 6th and borrows the first grid's 5th and 6th.
  // The first grid's 7th and 8th replace the shooter's photos (ShooterPhotos' mobileSwap).
  return (
    <div data-section="photos">
      {grid(p.slice(1, 9).map((photo, i) => [photo, i >= 4 ? "desktop" : undefined]))}
      {wide(FLYERS_MOCKUP)}
      {grid([
        ...p.slice(10, 18).map((photo, i): [AgentPagePhoto, "desktop" | undefined] => [photo, i === 0 || i === 5 ? undefined : "desktop"]),
        [p[5], "mobile"],
        [p[6], "mobile"],
      ])}
      {wide(p[0])}
    </div>
  );
}

/** Below lg, the first grid's 7th and 8th photos stand in for the shooter's own (see FullGallery). */
const MOBILE_SHOOTER_SWAP = [AGENT_PAGE_PHOTOS[7], AGENT_PAGE_PHOTOS[8]];

/**
 * The photos for the closing row: the shooters a market's `shooters` list has
 * photos from, main shooters first (the market's outreach is centred on them),
 * first one wins. Null when the page has no shooter market or none has photos.
 */
function shooterPhotoRow(m: ShooterMarket | null): { name: string; photos: AgentPagePhoto[] } | null {
  if (!m) return null;
  const ordered = [...m.shooters].sort((a, b) => (a.role === "main" ? 0 : 1) - (b.role === "main" ? 0 : 1));
  const shooter = ordered.find((s) => s.portfolioPhotos.length > 0);
  if (!shooter) return null;
  return {
    name: shooter.label,
    // The row's keys only need to be unique: the file name without its extension.
    photos: shooter.portfolioPhotos.map((p) => ({
      src: p.src,
      alt: p.alt,
      credit: p.credit,
      key: p.src.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "") || p.src,
    })),
  };
}

/**
 * The last row of the portfolio on a shooter-market page: a few of the
 * shooter's own photos (the market's first shooter with a portfolio, see
 * shooterPhotoRow), every one small, their name tucked into the bottom-left
 * corner of each — really small and slightly transparent, a credit that isn't
 * noticeable unless you look (Lukas, 2026-11-20).
 */
function ShooterPhotos({ name, photos, mobileSwap = [] }: { name: string; photos: AgentPagePhoto[]; mobileSwap?: AgentPagePhoto[] }) {
  // mobileSwap: below lg, the credited (shooter's own) photos are replaced in
  // order by these, so a phone sees only Lukas's best (2026-12-01).
  let swapped = 0;
  return (
    <div data-section="photos" className="mt-2 grid grid-cols-2 gap-2 sm:mt-3 sm:gap-3 lg:grid-cols-4">
      {photos.map((p) => {
        const swap = p.credit !== null ? mobileSwap[swapped++] : undefined;
        return (
          <Fragment key={p.key}>
            <span className={`relative block ${swap ? "hidden lg:block" : ""}`}>
              {/* eslint-disable-next-line @next/next/no-img-element -- static portfolio photo */}
              <img src={p.src} alt={p.alt} loading="lazy" className="aspect-[3/2] w-full bg-[#F9F4F1] object-cover" />
              {p.credit !== null && (
                <span
                  className={`pointer-events-none absolute bottom-1 left-1.5 ${serif} text-[10px] font-medium tracking-wide text-white/60 [text-shadow:0_1px_3px_rgba(0,0,0,0.45)]`}
                >
                  {p.credit || name}
                </span>
              )}
            </span>
            {swap && (
              // eslint-disable-next-line @next/next/no-img-element -- static portfolio photo
              <img src={swap.src} alt={swap.alt} loading="lazy" className="aspect-[3/2] w-full bg-[#F9F4F1] object-cover lg:hidden" />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * The page's last section: one job, getting the agent to save Lukas's
 * contact. The personal thank-you, the reason to save tied to a moment
 * they'll have ("for when your next listing comes up"), the button, and a
 * preview of the contact card so the outcome is tangible.
 */
export function SaveContact({
  bookHref,
  vcardHref,
  firstName,
  showOffer,
  phone,
  tight,
}: {
  /** Area pages: lead with booking (Book a shoot filled, Save my contact outline). Null on agent pages. */
  bookHref: string | null;
  vcardHref: string;
  firstName: string | null;
  showOffer: boolean;
  phone: string;
  /** New style: less space above, so the agent's name sits right under the pricing on a phone. */
  tight: boolean;
}) {
  return (
    <section
      id="save"
      data-section="book"
      className={`px-4 ${tight ? "pt-9 sm:pt-[clamp(64px,9vw,104px)]" : "pt-[clamp(64px,9vw,104px)]"} pb-[clamp(80px,11vw,128px)]`}
    >
      <div className="mx-auto flex max-w-[560px] flex-col items-center text-center">
        <h2 className="font-[family-name:var(--font-portfolio-serif)] text-[clamp(28px,4vw,38px)] font-bold leading-[1.15] tracking-[-0.02em] text-balance">
          {firstName ? `Thanks for taking a look, ${firstName}!` : "Thanks for taking a look!"}
        </h2>
        {bookHref ? (
          <>
            <p className="mt-3 text-[17px] leading-[1.55] text-pretty text-[#181A1C]/78">Book your next listing in a minute. Pick the days that work and we&apos;ll confirm your time.</p>
            <a
              href={bookHref}
              data-track="book_shoot"
              data-track-detail="bottom"
              className="mt-7 inline-flex min-h-14 w-full max-w-[380px] items-center justify-center border border-[#181A1C] bg-[#181A1C] px-8 text-[14px] font-medium uppercase tracking-[0.3em] text-white hover:bg-white hover:text-[#181A1C]"
            >
              Book a shoot
            </a>
            <a
              href={vcardHref}
              data-track="save_contact"
              data-track-detail="bottom"
              className="mt-3 inline-flex min-h-14 w-full max-w-[380px] items-center justify-center border border-[#181A1C] bg-white px-8 text-[14px] font-medium uppercase tracking-[0.3em] text-[#181A1C] hover:bg-[#181A1C] hover:text-white"
            >
              Save my contact
            </a>
          </>
        ) : (
          <>
            <p className="mt-3 text-[17px] leading-[1.55] text-pretty text-[#181A1C]/78">Save my contact for when your next listing comes up.</p>
            <a
              href={vcardHref}
              data-track="save_contact"
              data-track-detail="bottom"
              className="mt-7 inline-flex min-h-14 w-full max-w-[380px] items-center justify-center border border-[#181A1C] bg-[#181A1C] px-8 text-[14px] font-medium uppercase tracking-[0.3em] text-white hover:bg-white hover:text-[#181A1C]"
            >
              Save my contact
            </a>
          </>
        )}
        <div className="mt-4 flex w-full max-w-[380px] items-center gap-4 border border-[#181A1C]/12 bg-white px-5 py-4 text-left shadow-[0_6px_24px_rgba(0,0,0,0.08)]">
          {LUKAS_PHOTO ? (
            // eslint-disable-next-line @next/next/no-img-element -- static headshot
            <img src={LUKAS_PHOTO} alt="Lukas Hahn" className="size-14 shrink-0 rounded-full object-cover" />
          ) : (
            <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-[#D67F1F] text-xl font-semibold text-white">LH</span>
          )}
          <div className="min-w-0">
            <p className="text-lg font-semibold leading-tight">Lukas Hahn</p>
            <p className="mt-0.5 text-sm text-[#181A1C]/70">Hahn Media · Real estate photo &amp; video</p>
            <p className="mt-0.5 text-sm text-[#181A1C]/70">{formatPhone(phone)}</p>
          </div>
        </div>
        {showOffer && <p className="mt-4 text-sm font-semibold text-[#995000]">Your first shoot is $50 off.</p>}
      </div>
    </section>
  );
}

/** "+15414303372" → "(541) 430-3372". */
function formatPhone(e164: string): string {
  const d = e164.replace(/\D/g, "").slice(-10);
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}
