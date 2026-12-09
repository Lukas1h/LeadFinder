import { Label } from "@/components/ui/label";
import { PORTFOLIO_PRICE_ITEMS, type PortfolioPrices } from "@/lib/portfolioPrices";

/** The price inputs every market form shares (template + per-market overrides). */
export const PRICE_FIELDS: { key: keyof PortfolioPrices; label: string }[] = [
  ...PORTFOLIO_PRICE_ITEMS.map(({ key, label }) => ({ key, label })),
  { key: "socialEdit", label: "Social edit (sheet)" },
  { key: "fullPackage", label: "Full package (sheet)" },
];

export const PRICE_HINT =
  "After changing a market's prices, ask Claude to regenerate the pricing sheets (scripts/market-pricing-sheets.mts).";

export function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`flex flex-col gap-1.5 min-w-0 ${className ?? ""}`}>
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}
