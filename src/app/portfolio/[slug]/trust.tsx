// The big names first, so the strip opens on brands everyone knows the moment it
// scrolls into view; then big and small alternate so no run of unfamiliar local
// brokerages shows on screen together.
const B = {
  remax: { name: "remax", alt: "RE/MAX" },
  kw: { name: "keller-williams", alt: "Keller Williams" },
  exp: { name: "exp", alt: "eXp Realty" },
  cb: { name: "coldwell-banker", alt: "Coldwell Banker" },
  c21: { name: "century21", alt: "Century 21" },
  bhhs: { name: "bhhs", alt: "Berkshire Hathaway HomeServices" },
  sir: { name: "sothebys", alt: "Sotheby's International Realty" },
  more: { name: "more-realty", alt: "MORE Realty" },
  urban: { name: "urban-pacific", alt: "Urban Pacific Real Estate" },
  allpro: { name: "all-pro", alt: "All-Pro Realty Advisors" },
  olh: { name: "oregon-life-homes", alt: "Oregon Life Homes" },
  icon: { name: "icon", alt: "ICON Real Estate Group" },
  triple: { name: "triple-oaks", alt: "Triple Oaks Realty" },
};
const BROKERAGES: { name: string; alt: string }[] = [
  B.remax, B.kw, B.exp, B.cb, B.c21, B.bhhs, B.sir,
  B.more, B.remax, B.urban, B.kw, B.allpro, B.exp, B.olh, B.cb, B.icon, B.sir, B.triple, B.c21,
];

import { StartInView } from "./client";

const MARQUEE_CSS = `
@keyframes trust-marquee { from { transform: translateX(0); } to { transform: translateX(-50%); } }
.trust-track { animation: trust-marquee 60s linear infinite; animation-play-state: paused; }
.trust-marquee[data-running] .trust-track { animation-play-state: running; }
.trust-marquee[data-running]:hover .trust-track { animation-play-state: paused; }
@media (prefers-reduced-motion: reduce) { .trust-track { animation: none; } }
`;

export function TrustStrip() {
  return (
    <section data-section="trust" className="py-6 sm:py-7">
      <style>{MARQUEE_CSS}</style>
      <p className="text-center text-[11px] font-semibold uppercase tracking-[0.2em] text-[#181A1C]/50">Trusted by agents at</p>
      <StartInView className="trust-marquee mt-4 overflow-hidden [mask-image:linear-gradient(to_right,transparent,black_10%,black_90%,transparent)]">
        <div className="trust-track flex w-max items-center">
          {[0, 1].map((copy) => (
            <div key={copy} className="flex shrink-0 items-center gap-10 pr-10 sm:gap-14 sm:pr-14" aria-hidden={copy === 1 ? true : undefined}>
              {BROKERAGES.map((b, i) => (
                // eslint-disable-next-line @next/next/no-img-element -- small static logos
                <img
                  key={`${b.name}-${i}`}
                  src={`/agent-page/brokerages/${b.name}.png`}
                  alt={copy === 1 || BROKERAGES.indexOf(b) !== i ? "" : b.alt}
                  loading="lazy"
                  decoding="async"
                  className="h-[28px] w-auto max-w-none opacity-55 sm:h-[34px]"
                />
              ))}
            </div>
          ))}
        </div>
      </StartInView>
    </section>
  );
}

const REVIEWS = [
  {
    name: "Serenity Thompson",
    brokerage: "Oregon Life Homes",
    photo: "/agent-page/reviews/serenity.jpg",
    quote: (
      <>
        I can’t recommend Lukas enough! <strong className="font-bold">The photos for my listing were amazing</strong>, and he went above and
        beyond. <strong className="font-bold">A talented and dependable photographer.</strong>
      </>
    ),
  },
  {
    name: "Nora Londagin",
    brokerage: "eXp Realty",
    photo: "/agent-page/reviews/nora.jpg",
    quote: (
      <>
        <strong className="font-bold">We love using Hahn Media for our listings!</strong> Lukas is quick to respond and very easy to work with. My
        clients are always pleased with the way the photos turn out.
      </>
    ),
  },
  {
    name: "Boyd Bartke",
    brokerage: "All-Pro Realty Advisors",
    photo: "/agent-page/reviews/boyd.jpg",
    quote: (
      <>
        Great service, <strong className="font-bold">delivered as promised</strong> in the time frame stated.
      </>
    ),
  },
];

export function Reviews({ serif, nameOnly }: { serif: string; nameOnly: boolean }) {
  return (
    <section data-section="testimonial" className="mt-[clamp(40px,6vw,64px)] bg-[#F9F4F1] py-[clamp(28px,4vw,44px)]">
      <div className="mx-auto max-w-[1040px]">
        <div className="px-4 text-center text-[22px] leading-none tracking-[0.12em] text-[#D67F1F]" role="img" aria-label="5 out of 5 stars">
          ★★★★★
        </div>
        <div data-track-scroll="reviews_scroll" className="mt-5 flex snap-x snap-mandatory gap-3 overflow-x-auto scroll-px-4 px-4 pb-2 [scrollbar-width:none] md:grid md:grid-cols-3 md:gap-4 md:overflow-visible md:pb-0">
          {REVIEWS.map((r) => (
            <figure key={r.name} className="flex w-[85%] shrink-0 snap-start flex-col rounded-lg bg-white p-5 md:w-auto">
              <blockquote className={`${serif} flex-1 text-[16px] leading-[1.5] text-pretty md:text-[17px]`}>
                <p>“{r.quote}”</p>
              </blockquote>
              <figcaption className="mt-4 flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element -- small static headshot */}
                <img src={r.photo} alt="" width={46} height={46} loading="lazy" decoding="async" className="h-[46px] w-[46px] shrink-0 rounded-full object-cover" />
                <div className="min-w-0">
                  <div className="text-[15px] font-bold leading-tight">{r.name}</div>
                  {!nameOnly && <div className="mt-0.5 truncate text-[11px] font-semibold uppercase tracking-[0.14em] text-[#995000]">{r.brokerage}</div>}
                  <div className="mt-0.5 text-[12px] leading-none tracking-[0.1em] text-[#D67F1F]" aria-hidden>
                    ★★★★★
                  </div>
                </div>
              </figcaption>
            </figure>
          ))}
        </div>
        <div className="mt-4 px-4 text-center">
          <a
            href="https://maps.app.goo.gl/WMhhHxSnYozHLfBP8"
            target="_blank"
            rel="noopener"
            data-track="reviews"
            className="border-b border-[#995000]/35 pb-0.5 text-sm text-[#995000] hover:text-[#D67F1F]"
          >
            Read more reviews on Google
          </a>
        </div>
      </div>
    </section>
  );
}
