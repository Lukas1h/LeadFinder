import type { PortfolioContent } from "@/db/schema";
import { templateForArea } from "@/app/portfolio-links/actions";
import type { MarketIndex } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { resolveLukasPhone } from "@/lib/lukasPhones";
import { resolvePortfolioPrices, type PortfolioPrices } from "@/lib/portfolioPrices";
import type { PricingMenu } from "@/lib/pricingMenu";

/**
 * What a page with this content charges and which of Lukas's numbers it shows,
 * resolved exactly as AgentPageView does: the booking form (lib/bookingRequests.ts)
 * prices its line items from this so they match the page the agent just read.
 */
export async function pageFacts(c: PortfolioContent, agentPhone: string | null, website = false): Promise<{ area: string; prices: PortfolioPrices; menu: PricingMenu | null; phone: string; marketKey: string | null }> {
  const area = c.area?.trim() || "Eugene";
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
  const phone = resolveLukasPhone({ myPhone: c.myPhone, agentPhone, marketKey: market?.key, marketState: market?.state, website, market, markets: mk });
  return { area, prices, menu: market?.pricingMenu ?? null, phone, marketKey: market?.key ?? null };
}

/**
 * The area template for a link's area, the same exact-town match the builder
 * uses (templateForArea). A shooter-market link's area is its portfolioArea
 * ("the Portland area"), not a town, so it falls back to the template covering
 * the market's base town, else its first town.
 */
export async function templateForLinkArea(area: string, mk: MarketIndex) {
  const m = mk.shooterMarketForArea(area);
  return (
    (await templateForArea(area)) ??
    (m
      ? (await templateForArea(m.base.name.toLowerCase())) ?? (await templateForArea(mk.shooterMarketTowns(m.key)[0]))
      : null)
  );
}
