import type { OverviewAddOn, OverviewCheck, OverviewPackage, PricingOverview as Overview } from "@/lib/pricingOverview";
import { formatPrice } from "@/lib/portfolioPrices";
import { TitusPrompt } from "@/components/titus/TitusPrompt";

const serif = "font-[family-name:var(--font-portfolio-serif)]";

type Variant = "kit" | "classic";

/** Per-design tokens: launch kit is monochrome, classic has the orange accents. */
const TOKENS = {
  kit: {
    heroBox: "border border-[#181A1C] px-5 pt-7 pb-5",
    heroLabel: "text-[12px] font-medium uppercase tracking-[0.26em] text-[#181A1C]/60",
    heroPrice: "text-[56px] text-[#181A1C]",
    save: "text-[#181A1C]",
    check: "text-[#181A1C]",
    badge: "bg-[#181A1C] text-white",
    free: "border border-[#181A1C] text-[#181A1C]",
    heading: "text-[12px] font-medium uppercase tracking-[0.26em] text-[#181A1C]/60",
    rowHero: "border-l-2 border-[#181A1C] bg-[#181A1C]/[0.03]",
    popular: "border border-[#181A1C]/30 text-[#181A1C]/70",
  },
  classic: {
    heroBox: "border-2 border-[#D67F1F] px-5 pt-8 pb-5",
    heroLabel: "text-[18px] font-semibold leading-tight text-[#181A1C]",
    heroPrice: "text-[44px] text-[#D67F1F]",
    save: "text-[#995000]",
    check: "text-[#D67F1F]",
    badge: "bg-[#D67F1F] text-white",
    free: "bg-[#F9F4F1] text-[#995000]",
    heading: "text-xs font-semibold uppercase tracking-[0.16em] text-[#181A1C]/62",
    rowHero: "border-l-2 border-[#D67F1F] bg-[#F9F4F1]",
    popular: "bg-[#F9F4F1] text-[#995000]",
  },
} as const;

/**
 * The agent pages' pricing (2026-12-30): the featured package as the hero with
 * everything it includes, every package as a dense comparison row (same
 * checklist, same order), then add-ons, "Also available" and the small print.
 * Built to show all the value in about one phone screen.
 */
export function PricingOverview({
  overview,
  variant,
  titus,
}: {
  overview: Overview;
  variant: Variant;
  /** Titus "$0 due" prompt under the hero price; null/undefined = hidden. */
  titus?: { shortCode: string; amount: number } | null;
}) {
  const t = TOKENS[variant];
  const { hero, packages, addOns, more, kit, notes } = overview;
  const heroItems = hero.checklist.filter((c) => c.has && !c.free);
  const multi = packages.length > 1;

  return (
    <div className="text-left">
      {/* Hero: the featured package */}
      <div className={`relative ${t.heroBox}`}>
        {hero.featured && (
          <span className={`absolute -top-3 left-5 px-2.5 py-1 text-[12px] font-bold uppercase tracking-[0.14em] ${t.badge}`}>Best value</span>
        )}
        <div className={variant === "kit" ? "text-center" : "flex items-start justify-between gap-4"}>
          <div className="min-w-0">
            <p className={t.heroLabel}>{hero.name}</p>
            {variant === "classic" && hero.tagline && <p className="mt-1 text-[13px] text-[#181A1C]/65">{hero.tagline}</p>}
          </div>
          <div className={variant === "kit" ? "mt-2" : "shrink-0 text-right"}>
            <p className={`${serif} font-bold leading-none tracking-[-0.02em] whitespace-nowrap ${t.heroPrice}`}>{formatPrice(hero.price)}</p>
            {hero.save > 0 && (
              <p className={`mt-1.5 text-[12px] font-semibold uppercase tracking-[0.12em] ${t.save}`}>Save {formatPrice(hero.save)} vs. à la carte</p>
            )}
          </div>
        </div>
        {titus && (
          <div className={`mt-2 flex h-6 ${variant === "kit" ? "justify-center" : "justify-end"}`}>
            <TitusPrompt asset="prequal" shortCode={titus.shortCode} amount={titus.amount} />
          </div>
        )}
        <ul className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[15px] leading-snug font-medium text-[#181A1C]">
          {heroItems.map((c) => (
            <li key={c.key} className="flex gap-2">
              <Check className={t.check} />
              {c.label}
            </li>
          ))}
          <li className="col-span-2 flex gap-2">
            <Check className={t.check} />
            <span>
              {kit.name} <span className="font-normal text-[#181A1C]/75">— {kit.note}</span>
              <FreeTag className={t.free} />
            </span>
          </li>
        </ul>
      </div>

      {/* Compare every package */}
      {multi && (
        <>
          <p className={`mt-6 ${t.heading}`}>Compare packages</p>
          <ul className="mt-2 divide-y divide-[#181A1C]/12 border-y border-[#181A1C]/12">
            {packages.map((p) => (
              <PackageRow key={p.key} p={p} isHero={p.key === hero.key} t={t} />
            ))}
          </ul>
        </>
      )}

      {/* Add-ons */}
      {addOns.length > 0 && (
        <>
          <p className={`mt-6 ${t.heading}`}>Add-ons</p>
          <AddOnList list={addOns} quiet={false} t={t} />
        </>
      )}
      {more.length > 0 && (
        <>
          <p className={`mt-4 ${t.heading}`}>Also available</p>
          <AddOnList list={more} quiet t={t} />
        </>
      )}

      {notes.length > 0 && (
        <div className="mt-3 space-y-0.5 text-[12px] leading-snug text-[#181A1C]/55">
          {notes.map((n) => (
            <p key={n}>{n}</p>
          ))}
        </div>
      )}
    </div>
  );
}

type Tokens = (typeof TOKENS)[Variant];

function PackageRow({ p, isHero, t }: { p: OverviewPackage; isHero: boolean; t: Tokens }) {
  return (
    <li className={`px-2.5 py-2.5 ${isHero ? t.rowHero : ""}`}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 text-[15px] font-semibold leading-tight">
          {p.name}
          {isHero && p.featured && <span className={`ml-2 align-middle px-1.5 py-0.5 text-[12px] font-bold uppercase tracking-[0.08em] ${t.badge}`}>Best value</span>}
        </p>
        <p className="shrink-0 whitespace-nowrap">
          {p.save > 0 && <span className={`mr-2 text-[12px] font-semibold ${t.save}`}>save {formatPrice(p.save)}</span>}
          <span className={`${serif} text-[19px] font-bold leading-none`}>{formatPrice(p.price)}</span>
        </p>
      </div>
      <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[13px] leading-snug">
        {p.checklist.map((c) => (
          <CheckItem key={c.key} c={c} t={t} />
        ))}
      </ul>
    </li>
  );
}

function CheckItem({ c, t }: { c: OverviewCheck; t: Tokens }) {
  if (!c.has) {
    return (
      <li className="text-[#181A1C]/35 line-through decoration-[#181A1C]/35">
        {c.label}
        <span className="sr-only"> (not included)</span>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-1 text-[#181A1C]/85">
      <Check className={t.check} small />
      {c.label}
      {c.free && <span className={`font-semibold ${t.save}`}>free</span>}
    </li>
  );
}

function AddOnList({ list, quiet, t }: { list: OverviewAddOn[]; quiet: boolean; t: Tokens }) {
  return (
    <ul className="mt-1.5 grid gap-x-6 sm:grid-cols-2">
      {list.map((a) => (
        <li key={a.key} className="border-b border-[#181A1C]/10 py-1.5">
          <div className="flex items-baseline justify-between gap-3">
            <p className={`min-w-0 text-[14px] leading-snug ${quiet ? "text-[#181A1C]/70" : "font-medium"}`}>
              {a.name}
              {a.popular && !quiet && (
                <span className={`ml-1.5 px-1.5 py-0.5 align-middle text-[12px] font-bold uppercase tracking-[0.08em] ${t.popular}`}>Popular</span>
              )}
            </p>
            <p className={`shrink-0 whitespace-nowrap text-[14px] ${quiet ? "text-[#181A1C]/70" : "font-semibold"}`}>{a.priceText}</p>
          </div>
          {a.packageNote && <p className="text-[12px] leading-snug text-[#181A1C]/55">{a.packageNote}</p>}
        </li>
      ))}
    </ul>
  );
}

function FreeTag({ className }: { className: string }) {
  return <span className={`ml-2 inline-block px-1.5 py-px align-[1px] text-[12px] font-bold uppercase tracking-[0.08em] ${className}`}>Free</span>;
}

function Check({ className, small }: { className: string; small?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={small ? 11 : 14}
      height={small ? 11 : 14}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      aria-hidden
      className={`shrink-0 ${small ? "" : "mt-[3px]"} ${className}`}
    >
      <path d="M3 8.5l3.2 3L13 4.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
