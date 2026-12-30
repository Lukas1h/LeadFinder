import type { PortfolioContent } from "@/db/schema";
import { resolveLukasPhone } from "@/lib/lukasPhones";
import { AGENT_PAGE_PHOTOS } from "@/lib/agentPage";
import { formatPrice, resolvePortfolioPrices } from "@/lib/portfolioPrices";
import { inArea } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { templateForLinkArea } from "@/lib/pageFacts";
import { resolveMenu, SERVICE_SHORT_LABELS, SOCIAL_KIT, type MenuService } from "@/lib/pricingMenu";
import { INSTAGRAM_URL } from "@/lib/siteUrls";
import { notoSerif, outfit, SaveContact, serif } from "./view";
import { KitGallery } from "./launch-kit-gallery";
import { Reviews, TrustStrip } from "./trust";
import { KitPhone, KitReelIcon, type KitPhoneAgent } from "./launch-kit-phone";

/** The agent this page is for, for the sample posts (page.tsx kitAgent). */
export interface KitAgent {
  name: string | null;
  brokerage: string | null;
  /** Saved on the agent (agents.headshot_url); null = a generic profile icon. */
  headshotUrl: string | null;
  /** The agent's own phone (agents.phone, E.164), for the facts card. */
  phone: string | null;
  listing: {
    photos: string[];
    address: string | null;
    city: string | null;
    state: string | null;
    zipcode: string | null;
    price: number | null;
    beds: number | null;
    baths: number | null;
    sqft: number | null;
  } | null;
  /** A second listing of theirs, for the Pending post (page.tsx fills it when there is one). */
  listing2?: KitAgent["listing"];
}

/** Our real listing reel (1080x1920 source, 25 s, silent). */
const LISTING_REEL = {
  mp4: "https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/video/listing-reel-720.mp4",
  poster: "https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/video/listing-reel-poster.jpg",
};

/** What the featured package includes, in the card's wording (every MENU_SERVICES key). */
const KIT_INCLUDES: Record<MenuService, string> = { ...SERVICE_SHORT_LABELS };

const label = "text-[11px] font-medium uppercase tracking-[0.3em]";
const btnDark =
  "inline-flex min-h-14 w-full items-center justify-center border border-[#181A1C] bg-[#181A1C] px-8 text-[13px] font-medium uppercase tracking-[0.3em] text-white hover:bg-white hover:text-[#181A1C]";
const btnLight =
  "inline-flex min-h-14 w-full items-center justify-center border border-[#181A1C] bg-white px-8 text-[13px] font-medium uppercase tracking-[0.3em] text-[#181A1C] hover:bg-[#181A1C] hover:text-white";

const WONT_DO = [
  "Juggle photographers' calendars",
  "Design flyers and posts in Canva",
  "Film yourself reading a script",
  "Remember to post Pending and Sold",
];

/**
 * The "launch kit" agent page (2026-12-28 test): the pitch is time saved, not
 * photo quality — one booking and everything for the listing shows up done.
 */
export async function LaunchKitView({
  content: c,
  slug,
  agentPhone,
  apiBase,
  tracker,
  agent,
}: {
  content: PortfolioContent;
  slug: string;
  agentPhone: string | null;
  apiBase: string;
  tracker: React.ReactNode;
  agent: KitAgent | null;
}) {
  const area = c.area?.trim() || "Eugene";
  const firstName = c.agentFirstName?.trim() || "";
  const mk = await getMarkets();
  const shooter = mk.shooterMarketForArea(area);
  const template = await templateForLinkArea(area, mk);
  const market = shooter ?? mk.get(mk.marketFor({ city: area }));
  const prices = resolvePortfolioPrices({
    ...template?.content.prices,
    ...market?.templatePrices,
    ...market?.prices,
    ...c.prices,
  });
  const menu = resolveMenu(prices, market?.pricingMenu);
  const headlinePkg = menu?.quoted ?? null;
  const headline = headlinePkg
    ? { name: headlinePkg.name, price: headlinePkg.price, includes: headlinePkg.includes.map((s) => KIT_INCLUDES[s]) }
    : { name: "Photos", price: prices.photo, includes: [KIT_INCLUDES.photos] };
  // autoSwitch markets (2026-12-29): the lines under the headline follow the add-on order; the drone is
  // offered as the cheapest package that has the headline's items plus drone ("Add drone: Complete Kit $379").
  const autoLines: string[] = [];
  if (menu?.autoSwitch) {
    const want = new Set<MenuService>([...(headlinePkg?.includes ?? ["photos"]), "drone"]);
    const droneKit = menu.packages.find((p) => p.key !== headlinePkg?.key && [...want].every((s) => p.includes.includes(s)));
    for (const a of menu.addOns) {
      if (a.key === "flyers") autoLines.push(`Printed flyers from ${formatPrice(a.price)}`);
      else if (a.key === "drone" && droneKit) autoLines.push(`Add drone: ${droneKit.name} ${formatPrice(droneKit.price)}`);
    }
  }
  const PHONE = resolveLukasPhone({ myPhone: c.myPhone, agentPhone, marketKey: market?.key, marketState: market?.state, website: false, market, markets: mk });
  const bookHref = `/book?p=${encodeURIComponent(slug)}`;
  const vcardHref = `${apiBase}/vcard`;
  const video = LISTING_REEL;

  const l = agent?.listing;
  const photos = l && l.photos.length > 0 ? l.photos : AGENT_PAGE_PHOTOS.slice(0, 6).map((p) => p.src);
  const phoneAgent: KitPhoneAgent = {
    name: agent?.name?.trim() || (l ? "Your Name" : ""),
    brokerage: agent?.brokerage?.trim() || (l ? "Your Brokerage" : ""),
    headshot: agent?.headshotUrl ?? null,
    phone: formatPhone(agent?.phone ?? null),
    photos,
    address: l?.address?.trim() || "",
    cityLine: cityLine(l ?? null, area),
    price: l?.price ? `$${l.price.toLocaleString("en-US")}` : "",
    facts: l
      ? factsOf(l)
      : [],
    city: l?.city?.trim() || area,
    summary: summaryOf(l ?? null),
    pending: pendingOf(agent?.listing2 ?? null, photos, area, l?.address?.trim() || "", cityLine(l ?? null, area)),
  };

  return (
    <div
      className={`${notoSerif.variable} ${outfit.variable} min-h-screen bg-white [--kit-header:52px] md:[--kit-header:64px] font-[family-name:var(--font-portfolio-sans)] text-[#181A1C] antialiased`}
    >
      <header className="sticky top-0 z-50 border-b border-[#181A1C]/10 bg-white">
        <div className="mx-auto flex max-w-[1152px] h-[51px] items-center justify-between gap-4 px-[clamp(16px,3vw,24px)] md:h-[63px]">
          <a href="#top" className="flex flex-col leading-none">
            <span className={`${serif} text-[20px] font-bold tracking-[-0.025em] md:text-[24px]`}>Hahn Media</span>
            <span className="mt-0.5 hidden text-[9px] font-medium uppercase tracking-[0.3em] text-[#181A1C]/70 md:block">Real Estate Photo &amp; Video</span>
          </a>
          <div className="flex shrink-0 items-center gap-3 sm:gap-6">
            <a href={bookHref} data-track="book_shoot" data-track-detail="header" className="hidden text-xs font-medium uppercase tracking-[0.2em] text-[#181A1C]/60 underline-offset-4 hover:text-[#181A1C] hover:underline sm:inline">
              Book
            </a>
            <a href={vcardHref} data-track="save_contact" data-track-detail="header" className="inline-flex min-h-9 items-center whitespace-nowrap border border-[#181A1C] px-3.5 text-[11px] font-medium uppercase tracking-[0.15em] md:min-h-10 md:px-5 md:tracking-[0.25em] hover:bg-[#181A1C] hover:text-white">
              Save contact
            </a>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Hero: the pitch + the agent's own feed */}
        <section data-section="hero" className="px-4 pt-[clamp(24px,5vw,72px)] pb-[clamp(40px,6vw,80px)]">
          <div className="mx-auto grid max-w-[1040px] items-start gap-8 md:grid-cols-[1fr_auto] md:gap-14">
            <div className="text-center md:sticky md:top-[88px] md:pt-10 md:text-left motion-reduce:md:static">
              <h1 className={`${serif} text-[clamp(34px,5.4vw,58px)] font-bold leading-[1.08] tracking-[-0.02em] text-balance`}>
                You book the photos. We handle the rest.
              </h1>
              <p className="mx-auto mt-4 max-w-[480px] text-[clamp(16px,1.9vw,19px)] leading-[1.5] text-pretty text-[#181A1C]/75 md:mx-0">
                MLS-ready photos, video, flyers and your social posts, from one booking {inArea(area).split(" ")[0]} <span className="text-[#D67F1F]">{area}</span>.
              </p>
              <div className="mx-auto mt-7 hidden max-w-[340px] flex-col gap-3 md:mx-0 md:flex">
                <a href={vcardHref} data-track="save_contact" data-track-detail="hero" className={btnDark}>Save my contact</a>
                <a href={bookHref} data-track="book_shoot" data-track-detail="hero" className={btnLight}>Book a shoot</a>
              </div>
            </div>
            <div className="w-full md:w-auto">
              <KitPhone a={phoneAgent} ours={!l} video={{ mp4: video.mp4, poster: video.poster }} />
            </div>
          </div>
        </section>

        {/* One booking */}
        <section data-section="why" className="bg-[#F9F4F1] px-4 py-[clamp(44px,7vw,80px)]">
          <div className="mx-auto max-w-[1040px]">
            <h2 className={`${serif} text-center text-[clamp(28px,4vw,40px)] font-bold tracking-[-0.02em]`}>One booking. All of this, done.</h2>
            <div className="mt-8 grid gap-px bg-[#181A1C]/10 md:grid-cols-3">
              <Tile kicker="01" title="MLS-ready photos, drone & video" body="Shot by our local team, edited and delivered next day.">
                <GalleryMockup reelPoster={video.poster} />
              </Tile>
              <Tile kicker="02" title="Printed flyers, shipped" body="Designed with your photos and mailed to you, ready for the showing.">
                <FlyerPair />
                <span className="absolute bottom-3 left-3 bg-white px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.2em] shadow-sm">100 printed &amp; shipped</span>
              </Tile>
              <Tile
                kicker="03 · Free"
                title="Your social kit"
                body="Just Listed, three feature posts, stories, Pending and Sold, captions written. We send you Pending and Sold the day it changes."
              >
                <SocialFan reelPoster={video.poster} />
              </Tile>
            </div>
          </div>
        </section>

        {/* The whole kit, for one real listing */}
        <section data-section="kit" className="py-[clamp(44px,7vw,80px)]">
          <div className="mx-auto max-w-[1040px] px-4 text-center">
            <p className={`${label} inline-block border border-[#D67F1F]/60 px-3 py-1.5 text-[#B8691A]`}>Free with every shoot</p>
            <h2 className={`${serif} mt-4 text-[clamp(26px,3.6vw,36px)] font-bold tracking-[-0.02em] text-balance`}>
              Your listing&apos;s posts, already made.
            </h2>
            <p className="mt-3 text-[16px] text-pretty text-[#181A1C]/70">7 posts and 3 stories with the captions written, free with every shoot. Here&apos;s the set we made for 3460 McMillan St.</p>
          </div>
          <div
            data-track-scroll="kit_posts_scroll"
            className="mx-auto mt-8 flex max-w-[1072px] snap-x snap-mandatory items-start gap-4 overflow-x-auto overscroll-x-contain px-4 pt-1 pb-3 [--ch:clamp(330px,44vw,400px)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {KIT_ITEMS.map((k, i) => (
              <figure
                key={k.file}
                data-track-scroll-event={k.story ? "kit_stories_scroll" : undefined}
                className="shrink-0 snap-start scroll-ml-4"
              >
                {k.story ? <StoryFrame src={`${SOCIAL}${k.file}.jpg`} alt={k.label} /> : <PostFrame src={`${SOCIAL}${k.file}.jpg`} alt={k.label} carousel={i === 0} />}
                <figcaption className="mt-2 text-[11px] text-[#181A1C]/50">{k.label}</figcaption>
              </figure>
            ))}
          </div>
        </section>

        {/* What you won't do */}
        <section data-section="wont" className="px-4 py-[clamp(44px,7vw,80px)]">
          <div className="mx-auto max-w-[560px]">
            <h2 className={`${serif} text-center text-[clamp(28px,4vw,40px)] font-bold tracking-[-0.02em]`}>What you won&apos;t have to do</h2>
            <ul className="mt-7 divide-y divide-[#181A1C]/10 border-y border-[#181A1C]/10">
              {WONT_DO.map((t) => (
                <li key={t} className="flex items-center gap-4 py-4 text-[17px]">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#181A1C" strokeOpacity="0.45" strokeWidth="2" aria-hidden className="shrink-0">
                    <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
                  </svg>
                  <span className="text-[#181A1C]/55 line-through decoration-[#181A1C]/35">{t}</span>
                </li>
              ))}
            </ul>
            <p className="mt-6 text-center text-[15px] leading-[1.55] text-pretty text-[#181A1C]/75">
              A team of shooters means someone&apos;s free at a time that suits you. One editing team means the same look on every listing.
            </p>
          </div>
        </section>

        {/* Pricing */}
        <section id="pricing" data-section="pricing" className="px-4 pb-[clamp(44px,7vw,80px)]">
          <div className="mx-auto max-w-[440px] border border-[#181A1C] px-6 py-8 text-center">
            <p className={`${label} text-[#181A1C]/60`}>{headline.name}</p>
            <p className={`${serif} mt-2 text-[56px] font-bold leading-none tracking-[-0.02em]`}>{formatPrice(headline.price)}</p>
            <p className="mt-3 text-[14px] text-[#181A1C]/70">{headline.includes.join(" · ")}</p>
            <p className="mt-1.5 text-[15px] font-semibold">
              {SOCIAL_KIT.name}: {SOCIAL_KIT.note}. Free.
            </p>
            {menu?.autoSwitch ? (
              autoLines.length > 0 && (
                <div className="mt-6 space-y-1.5 border-t border-[#181A1C]/12 pt-5 text-[14px] text-[#181A1C]/70">
                  {autoLines.map((t) => (
                    <p key={t}>{t}</p>
                  ))}
                </div>
              )
            ) : (
              <div className="mt-6 space-y-1.5 border-t border-[#181A1C]/12 pt-5 text-[14px] text-[#181A1C]/70">
                {prices.reel > 0 && (
                  <p>
                    {SERVICE_SHORT_LABELS.reel} +{formatPrice(prices.reel)}
                  </p>
                )}
                {prices.flyers > 0 && <p>Printed flyers from {formatPrice(prices.flyers)}</p>}
              </div>
            )}
            <div className="mt-7 flex flex-col gap-3">
              <a href={bookHref} data-track="book_shoot" data-track-detail="pricing" className={btnDark}>Book a shoot</a>
              <a href={vcardHref} data-track="save_contact" data-track-detail="pricing" className={btnLight}>Save my contact</a>
            </div>
          </div>
        </section>

        {/* For scrollers */}
        <section id="portfolio" data-section="photos" className="px-4">
          <div className="mx-auto max-w-[1040px]">
            <p className={`${label} mb-4 text-center text-[#181A1C]/60`}>Recent work</p>
            <KitGallery photos={AGENT_PAGE_PHOTOS} />
            <TrustStrip />
          </div>
        </section>
        <Reviews serif={serif} nameOnly={!!c.testimonialNameOnly} />
        <SaveContact bookHref={null} vcardHref={vcardHref} firstName={firstName} showOffer={c.showOffer ?? true} phone={PHONE} tight />
      </main>
      {tracker}

      <footer className="border-t border-[#181A1C]/10 px-4 py-7">
        <div className="mx-auto flex max-w-[1152px] flex-wrap justify-between gap-x-6 gap-y-2 text-[13px] text-[#181A1C]/62">
          <span>
            Hahn Media · Lukas Hahn ·{" "}
            <a href={INSTAGRAM_URL} target="_blank" rel="noopener" className="underline-offset-4 hover:text-[#181A1C] hover:underline">@hahn__media</a>
          </span>
          <a href={bookHref} data-track="book_shoot" data-track-detail="footer" className="underline underline-offset-4 hover:text-[#181A1C] sm:hidden">Book a shoot</a>
          <span>{shooter?.pageLocation ?? "Eugene & Roseburg, Oregon"}</span>
        </div>
      </footer>
    </div>
  );
}

function Tile({ kicker, title, body, children }: { kicker: string; title: string; body: string; children: React.ReactNode }) {
  return (
    <div className="bg-[#F9F4F1]">
      <div className="relative aspect-[4/3] w-full overflow-hidden">{children}</div>
      <div className="px-5 py-6">
        <p className={`${label} text-[#181A1C]/55`}>{kicker}</p>
        <h3 className={`${serif} mt-2 text-[21px] font-bold`}>{title}</h3>
        <p className="mt-2 text-[15px] leading-[1.55] text-pretty text-[#181A1C]/75">{body}</p>
      </div>
    </div>
  );
}


const FLYERS_BASE = "https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/flyers";

/** 02: two of Lukas's real flyers, laid flat and overlapping like printed sheets. */
function FlyerPair() {
  const sheet = "absolute top-1/2 w-[38%] -translate-y-1/2 bg-white shadow-[0_6px_18px_rgba(0,0,0,0.16)]";
  return (
    <div className="absolute inset-0 bg-[#EFE8E2]">
      {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
      <img src={`${FLYERS_BASE}/flyer-garden-valley.jpg`} alt="Listing flyer for 6250 Garden Valley Rd" loading="lazy" className={`${sheet} left-[14%] -rotate-[5deg]`} />
      {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
      <img src={`${FLYERS_BASE}/flyer-brentwood.jpg`} alt="Just Listed flyer for 7775 SW Brentwood St" loading="lazy" className={`${sheet} left-[46%] rotate-[4deg]`} />
    </div>
  );
}

/** 01: skeleton of the client delivery gallery — a house exterior hero, photos, a drone shot, the reel. */
function GalleryMockup({ reelPoster }: { reelPoster: string }) {
  const hero = AGENT_PAGE_PHOTOS.find((p) => p.key === "pf-15") ?? AGENT_PAGE_PHOTOS.find((p) => /^exterior|house exterior/i.test(p.alt)) ?? AGENT_PAGE_PHOTOS[0];
  const aerial = AGENT_PAGE_PHOTOS.find((p) => /aerial|drone|overhead/i.test(p.alt)) ?? AGENT_PAGE_PHOTOS[AGENT_PAGE_PHOTOS.length - 1];
  const rest = AGENT_PAGE_PHOTOS.filter((p) => p !== hero && p !== aerial && !/aerial|drone|exterior/i.test(p.alt)).slice(0, 6);
  const cell = "relative min-h-0 overflow-hidden bg-[#E8E6E3]";
  return (
    <div className="absolute inset-0 p-[6%]">
      <div className="flex size-full flex-col overflow-hidden rounded-[6px] border border-[#181A1C]/8 bg-white shadow-[0_2px_10px_rgba(0,0,0,0.06)]">
        {/* Browser bar */}
        <div className="flex h-[16px] shrink-0 items-center gap-[3px] border-b border-[#181A1C]/6 px-2">
          {[0, 1, 2].map((n) => (
            <span key={n} className="size-[4px] rounded-full bg-[#DAD7D3]" />
          ))}
          <span className="mx-auto h-[6px] w-[38%] rounded-full bg-[#EFEDEA]" />
        </div>
        {/* Title row */}
        <div className="flex shrink-0 items-center justify-between px-2.5 pt-2 pb-1.5">
          <div className="flex items-center gap-1.5">
            <span className="block h-[6px] w-[48px] rounded-full bg-[#E8E6E3]" />
            <span className="rounded-full border border-[#181A1C]/15 px-1.5 py-[2px] text-[7px] font-medium tracking-[0.04em] text-[#181A1C]/70">MLS ready</span>
          </div>
          <span className="rounded-full bg-[#181A1C] px-2 py-[3px] text-[7.5px] font-medium tracking-[0.04em] text-white">Download all</span>
        </div>
        {/* Grid */}
        <div className="grid min-h-0 flex-1 grid-cols-4 grid-rows-3 gap-[3px] px-2.5 pb-2.5">
          <div className={`${cell} col-span-2 row-span-2`}>
            {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
            <img src={hero.src} alt={hero.alt} loading="lazy" className="absolute inset-0 size-full object-cover" />
          </div>
          <div className={cell}>
            {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
            <img src={aerial.src} alt={aerial.alt} loading="lazy" className="absolute inset-0 size-full object-cover" />
            <span className="absolute top-1 left-1 flex size-[14px] items-center justify-center rounded-full bg-black/55" title="Drone">
              <svg viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" aria-hidden>
                <circle cx="5" cy="5" r="2.5" />
                <circle cx="19" cy="5" r="2.5" />
                <circle cx="5" cy="19" r="2.5" />
                <circle cx="19" cy="19" r="2.5" />
                <path d="M7 7l3 3M17 7l-3 3M7 17l3-3M17 17l-3-3" />
                <rect x="10" y="10" width="4" height="4" rx="1" fill="white" />
              </svg>
            </span>
          </div>
          {rest.map((p) => (
            <div key={p.key} className={cell}>
              {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
              <img src={p.src} alt={p.alt} loading="lazy" className="absolute inset-0 size-full object-cover" />
            </div>
          ))}
          <div className={cell}>
            {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
            <img src={reelPoster} alt="Listing reel" loading="lazy" className="absolute inset-0 size-full object-cover" />
            <span className="absolute inset-0 flex items-center justify-center">
              <span className="flex size-[16px] items-center justify-center rounded-full bg-white/90">
                <svg viewBox="0 0 24 24" width="8" height="8" fill="#181A1C" aria-hidden>
                  <path d="M8 5v14l11-7Z" />
                </svg>
              </span>
            </span>
            <span className="absolute right-0.5 bottom-0.5 rounded-sm bg-black/65 px-[3px] text-[7px] font-medium leading-[11px] text-white">0:25</span>
          </div>
        </div>
      </div>
    </div>
  );
}

const KIT_ITEMS: { file: string; label: string; story?: boolean }[] = [
  { file: "1-listed-1-cover", label: "Day 1 · Just listed" },
  { file: "1-listed-story", label: "Story", story: true },
  { file: "2-feature-view", label: "Day 4 · The view" },
  { file: "3-feature-fireplace", label: "Day 8 · Fireplace" },
  { file: "4-feature-deck", label: "Day 12 · The deck" },
  { file: "5-open-house", label: "Open house" },
  { file: "5-open-house-story", label: "Story", story: true },
  { file: "6-pending", label: "Pending" },
  { file: "7-sold", label: "Sold" },
  { file: "7-sold-story", label: "Story", story: true },
];

const bar = "block rounded-full bg-[#E8E6E3]";

/** Skeleton Instagram post around a real render; total height = --ch. */
function PostFrame({ src, alt, carousel }: { src: string; alt: string; carousel?: boolean }) {
  return (
    <div className="flex h-[var(--ch)] w-[calc((var(--ch)-78px)*0.8)] flex-col overflow-hidden rounded-[6px] border border-[#181A1C]/8 bg-white shadow-[0_2px_10px_rgba(0,0,0,0.05)]">
      <div className="flex h-[30px] shrink-0 items-center gap-1.5 px-2">
        <span className="size-[16px] rounded-full bg-[#E8E6E3]" />
        <span className={`${bar} h-[5px] w-[54px]`} />
        <span className="ml-auto text-[9px] leading-none tracking-[1px] text-[#C9C6C2]">•••</span>
      </div>
      <div className="relative min-h-0 flex-1">
        {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
        <img src={src} alt={alt} loading="lazy" className="absolute inset-0 size-full object-cover" />
        {carousel && <span className="absolute top-1.5 right-1.5 rounded-full bg-[#121212]/60 px-[6px] py-px text-[9px] font-medium text-white">1/5</span>}
      </div>
      <div className="h-[48px] shrink-0 px-2 pt-1.5">
        <div className="relative flex items-center gap-1.5">
          {[0, 1, 2].map((n) => (
            <span key={n} className="size-[10px] rounded-full border-[1.5px] border-[#DAD7D3]" />
          ))}
          {carousel && (
            <span className="absolute left-1/2 flex -translate-x-1/2 gap-[3px]">
              {[0, 1, 2, 3, 4].map((n) => (
                <span key={n} className={`size-[3.5px] rounded-full ${n === 0 ? "bg-[#9C9894]" : "bg-[#DAD7D3]"}`} />
              ))}
            </span>
          )}
          <span className="ml-auto h-[10px] w-[8px] rounded-[1px] border-[1.5px] border-[#DAD7D3]" />
        </div>
        <div className="mt-2 flex items-center gap-2">
          <span className={`${bar} h-[4px] w-[70%]`} />
          {carousel && <span className="shrink-0 text-[9px] leading-none text-[#181A1C]/45">Caption included</span>}
        </div>
        <span className={`${bar} mt-1.5 h-[4px] w-[45%]`} />
      </div>
    </div>
  );
}

/** Skeleton Instagram story around a real render; height = --ch. */
function StoryFrame({ src, alt }: { src: string; alt: string }) {
  return (
    <div className="relative h-[var(--ch)] w-[calc(var(--ch)*0.5625)] overflow-hidden rounded-[12px] bg-[#181A1C] shadow-[0_2px_10px_rgba(0,0,0,0.08)]">
      {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
      <img src={src} alt={alt} loading="lazy" className="absolute inset-0 size-full object-cover" />
      <div className="absolute inset-x-0 top-0 h-14 bg-gradient-to-b from-black/30 to-transparent" />
      <div className="absolute inset-x-2 top-2 flex gap-[3px]">
        <span className="h-[2px] flex-1 rounded-full bg-white/85" />
        <span className="h-[2px] flex-1 rounded-full bg-white/35" />
        <span className="h-[2px] flex-1 rounded-full bg-white/35" />
      </div>
      <div className="absolute top-[14px] left-2 flex items-center gap-1.5">
        <span className="size-[14px] rounded-full bg-white/60" />
        <span className="h-[4px] w-[40px] rounded-full bg-white/60" />
      </div>
      <div className="absolute inset-x-2 bottom-2.5 flex items-center gap-2">
        <span className="h-[22px] flex-1 rounded-full border border-white/55" />
        <span className="size-[10px] rounded-full border-[1.5px] border-white/60" />
        <span className="size-[10px] rotate-45 rounded-[1px] border-[1.5px] border-white/60" />
      </div>
    </div>
  );
}

const SOCIAL = "https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/social/mcmillan/";

function MiniCard({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <div className={`absolute top-1/2 overflow-hidden rounded-[8px] bg-white shadow-[0_8px_20px_rgba(0,0,0,0.18)] ring-1 ring-black/5 ${className}`}>
      {children}
    </div>
  );
}

/** 03: Lukas's real McMillan renders — Listed cover, the reel in front, the open-house story. */
function SocialFan({ reelPoster }: { reelPoster: string }) {
  return (
    <div className="relative size-full">
      <MiniCard className="left-[5%] aspect-[4/5] w-[36%] -translate-y-[50%] -rotate-[8deg]">
        {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
        <img src={`${SOCIAL}1-listed-1-cover.jpg`} alt="Just Listed post" loading="lazy" className="absolute inset-0 size-full object-cover" />
      </MiniCard>
      <MiniCard className="left-[61%] aspect-[9/16] w-[31%] -translate-y-[47%] rotate-[8deg]">
        {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
        <img src={`${SOCIAL}5-open-house-story.jpg`} alt="Open house story" loading="lazy" className="absolute inset-0 size-full object-cover" />
      </MiniCard>
      <MiniCard className="left-[34.5%] z-10 aspect-[9/16] w-[31%] -translate-y-1/2">
        {/* eslint-disable-next-line @next/next/no-img-element -- static sample */}
        <img src={reelPoster} alt="Listing reel" loading="lazy" className="absolute inset-0 size-full object-cover" />
        <span className="absolute top-2 right-2 text-white drop-shadow">
          <KitReelIcon s={16} />
        </span>
      </MiniCard>
    </div>
  );
}

function formatPhone(p: string | null): string | null {
  const d = p?.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "") ?? "";
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : p?.trim() || null;
}

function cityLine(l: KitAgent["listing"], area: string): string {
  if (!l?.city) return area;
  const tail = [l.state, l.zipcode].filter(Boolean).join(" ");
  return tail ? `${l.city}, ${tail}` : l.city;
}

function factsOf(l: NonNullable<KitAgent["listing"]>): [string, string][] {
  const out: [string, string][] = [];
  if (l.beds != null) out.push([String(l.beds), l.beds === 1 ? "bedroom" : "bedrooms"]);
  if (l.baths != null) out.push([String(l.baths), l.baths === 1 ? "bathroom" : "bathrooms"]);
  if (l.sqft != null) out.push([l.sqft.toLocaleString("en-US"), "square feet"]);
  return out;
}

/** "3 bed · 2 bath · 1,850 sq ft. Offered at $635,000." — missing parts skipped. */
function summaryOf(l: KitAgent["listing"]): string {
  if (!l) return "";
  const facts = [l.beds != null && `${l.beds} bed`, l.baths != null && `${l.baths} bath`, l.sqft != null && `${l.sqft.toLocaleString("en-US")} sq ft`].filter(Boolean).join(" · ");
  const price = l.price ? `Offered at $${l.price.toLocaleString("en-US")}.` : "";
  return [facts && `${facts}.`, price].filter(Boolean).join(" ");
}

/** Listing B for the Pending post; else a different photo of listing A. */
function pendingOf(l2: KitAgent["listing"], photosA: string[], area: string, addressA: string, cityA: string): KitPhoneAgent["pending"] {
  if (l2 && l2.photos.length > 0) return { photo: l2.photos[0], address: l2.address?.trim() || "", cityLine: cityLine(l2, area) };
  return { photo: photosA[5] ?? photosA[1] ?? photosA[0], address: addressA, cityLine: cityA };
}
