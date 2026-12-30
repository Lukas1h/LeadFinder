import type { OverviewAddOn, OverviewPackage, PricingOverview as Overview } from "@/lib/pricingOverview";
import { formatPrice } from "@/lib/portfolioPrices";
import { TitusPrompt } from "@/components/titus/TitusPrompt";
import { PricingMore } from "./pricing-more";

const serif = "font-[family-name:var(--font-portfolio-serif)]";

type Variant = "kit" | "classic";

/** Per-design tokens: launch kit is monochrome, classic has the orange accents. */
const TOKENS = {
  kit: {
    row: "border border-[#181A1C]/15",
    rowFeatured: "border border-[#181A1C] bg-[#181A1C]/[0.03]",
    name: "text-[13px] font-semibold uppercase tracking-[0.16em] text-[#181A1C]",
    price: "text-[#181A1C]",
    priceFeatured: "text-[#181A1C]",
    tag: "bg-[#181A1C] text-white",
    glyph: "text-[#181A1C]",
    kitLine: "text-[12px] font-medium uppercase tracking-[0.18em] text-[#181A1C]/75",
    toggle: "text-[12px] font-medium uppercase tracking-[0.2em] text-[#181A1C]/50 hover:text-[#181A1C]/80",
    popular: "border border-[#181A1C]/30 text-[#181A1C]/70",
  },
  classic: {
    row: "border border-[#181A1C]/12",
    rowFeatured: "border-2 border-[#D67F1F] bg-[#F9F4F1]",
    name: "text-[16px] font-semibold leading-tight text-[#181A1C]",
    price: "text-[#181A1C]",
    priceFeatured: "text-[#D67F1F]",
    tag: "bg-[#D67F1F] text-white",
    glyph: "text-[#D67F1F]",
    kitLine: "text-[14px] font-medium text-[#995000]",
    toggle: "text-[13px] font-medium text-[#181A1C]/55 hover:text-[#181A1C]/80",
    popular: "bg-[#F9F4F1] text-[#995000]",
  },
} as const;

type Tokens = (typeof TOKENS)[Variant];

/**
 * The agent pages' pricing (2026-12-30, simplified for an 18-second phone
 * glance): up to three package rows (name, one short "what's in it" line,
 * price; the featured one highlighted as "Best value"), the free social kit
 * line, the Titus prompt, then a quiet "All prices & add-ons" toggle
 * (PricingMore, tracked as "pricing_more") hiding the extra packages, the
 * add-ons and the small print.
 */
export function PricingOverview({
  overview,
  variant,
  titus,
}: {
  overview: Overview;
  variant: Variant;
  /** Titus "$0 due" prompt near the prices; null/undefined = hidden. */
  titus?: { shortCode: string; amount: number } | null;
}) {
  const t = TOKENS[variant];
  const { packages, morePackages, addOns, kit, notes } = overview;

  return (
    <div className="text-left">
      <ul className="space-y-2">
        {packages.map((p) => (
          <PackageRow key={p.key} p={p} t={t} />
        ))}
      </ul>

      <p className={`mt-3 flex items-center justify-center gap-1.5 text-center ${t.kitLine}`}>
        <Gift className={t.glyph} />
        Free {kit.name.toLowerCase()} with every package
      </p>

      {titus && (
        <div className="mt-2 flex h-6 justify-center">
          <TitusPrompt asset="prequal" shortCode={titus.shortCode} amount={titus.amount} />
        </div>
      )}

      <div className="mt-1">
        <PricingMore variant={variant} buttonClassName={t.toggle}>
          <div className="pt-2 pb-1">
            {morePackages.length > 0 && (
              <ul className="mb-4 space-y-2">
                {morePackages.map((p) => (
                  <PackageRow key={p.key} p={p} t={t} />
                ))}
              </ul>
            )}
            <AddOnList list={addOns} kit={kit} t={t} />
            {notes.length > 0 && (
              <div className="mt-3 space-y-0.5 text-[12px] leading-snug text-[#181A1C]/55">
                {notes.map((n) => (
                  <p key={n}>{n}</p>
                ))}
              </div>
            )}
          </div>
        </PricingMore>
      </div>
    </div>
  );
}

function PackageRow({ p, t }: { p: OverviewPackage; t: Tokens }) {
  return (
    <li className={`flex min-h-14 items-center justify-between gap-3 px-3.5 py-2.5 ${p.featured ? t.rowFeatured : t.row}`}>
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className={t.name}>{p.name}</span>
          {p.featured && (
            <span className={`px-1.5 py-0.5 text-[11px] font-bold uppercase leading-none tracking-[0.1em] ${t.tag}`}>Best value</span>
          )}
        </p>
        <p className="mt-1 text-pretty text-[13px] leading-snug text-[#181A1C]/60">{p.includes.join(" · ")}</p>
      </div>
      <p className={`${serif} shrink-0 whitespace-nowrap text-[24px] font-bold leading-none tracking-[-0.01em] ${p.featured ? t.priceFeatured : t.price}`}>
        {formatPrice(p.price)}
      </p>
    </li>
  );
}

function AddOnList({ list, kit, t }: { list: OverviewAddOn[]; kit: Overview["kit"]; t: Tokens }) {
  return (
    <ul className="grid gap-x-6 sm:grid-cols-2">
      {list.map((a) => (
        <li key={a.key} className="flex items-baseline justify-between gap-3 border-b border-[#181A1C]/10 py-1.5">
          <p className={`min-w-0 text-[14px] leading-snug ${a.quiet ? "text-[#181A1C]/55" : "font-medium text-[#181A1C]"}`}>
            {a.name}
            {a.popular && (
              <span className={`ml-1.5 px-1.5 py-0.5 align-middle text-[11px] font-bold uppercase tracking-[0.08em] ${t.popular}`}>Popular</span>
            )}
          </p>
          <p className={`shrink-0 whitespace-nowrap text-[14px] ${a.quiet ? "text-[#181A1C]/55" : "font-semibold text-[#181A1C]"}`}>{a.priceText}</p>
        </li>
      ))}
      <li className="border-b border-[#181A1C]/10 py-1.5 sm:col-span-2">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 text-[14px] font-medium leading-snug text-[#181A1C]">{kit.name}</p>
          <p className="shrink-0 whitespace-nowrap text-[14px] font-semibold text-[#181A1C]">Free</p>
        </div>
        <p className="text-[12px] leading-snug text-[#181A1C]/55">{kit.note}, with every package</p>
      </li>
    </ul>
  );
}

function Gift({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 16 16" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden className={`shrink-0 ${className}`}>
      <rect x="2" y="6" width="12" height="3" />
      <path d="M3 9v5h10V9M8 6v8M8 6S6.5 2.5 4.8 3.4C3.5 4.1 5 6 8 6zm0 0s1.5-3.5 3.2-2.6C12.5 4.1 11 6 8 6z" strokeLinejoin="round" />
    </svg>
  );
}
