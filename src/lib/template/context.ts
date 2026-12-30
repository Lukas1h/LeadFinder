import { areaPhrase, marketMessageContext } from "@/lib/areaPhrase";
import { formatPhone } from "@/lib/format";
import { resolveLukasPhone } from "@/lib/lukasPhones";
import {
  UNASSIGNED,
  stateName,
  type Market,
  type MarketIndex,
  type MarketMessageContext,
} from "@/lib/markets";
import { DEFAULT_PORTFOLIO_PRICES } from "@/lib/portfolioPrices";
import { headlinePrice, priceMenuText, videoPackagePrice } from "@/lib/pricingMenu";
import { firstName, naturalStreetName } from "@/lib/sms";
import type { TemplateContext } from "./variables";

/**
 * Where an email's inline photos go. This is the safe, rendered form of
 * {{photos}} — lib/mailer.ts splits on it to put the images in (or take the
 * line out). It is deliberately not {{…}}, because the engine refuses to
 * return any text that still contains a template tag.
 */
export const PHOTOS_SLOT = "[photos shown here]";

export interface ContextAgent {
  /** Used for the deterministic {{> part}} seed; not a template variable. */
  id?: string | null;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  brokerage?: string | null;
  homeCity?: string | null;
  licenseState?: string | null;
}

export interface ContextListing {
  address?: string | null;
  city?: string | null;
  state?: string | null;
  agentName?: string | null;
}

/** Everything one template send/preview can be built from. Only one builder: buildTemplateContext. */
export interface BuildTemplateContextInput {
  /** The person the message greets (for a shared number, the recipient, not the linked agent). */
  agent?: ContextAgent | null;
  listing?: ContextListing | null;
  /** The send's market key (variant's market, else the listing's, else the agent's). */
  market?: Market | null;
  /** The markets index, for market wording and prices. */
  markets?: MarketIndex | null;
  /** A precomputed market context (old callers); wins over markets + market. */
  marketContext?: MarketMessageContext | null;
  officeClient?: string | null;
  /** Brokerage override (new-agent brand office); defaults to the agent's brokerage. */
  office?: string | null;
  variant?: string | null;
  channel?: "sms" | "email" | null;
  leadSection?: string | null;
  featuredShoot?: boolean | null;
  /** Follow-up feed facts (see variables.ts). */
  comingSoon?: boolean | null;
  priceCut?: boolean | null;
  isClient?: boolean | null;
  newsKind?: string | null;
  newsShot?: boolean | null;
  distance?: string | null;
  town?: string | null;
  visitWhen?: string | null;
  portfolioLink?: string | null;
  recentWork?: string | null;
  /** Override the rendered photos line (previews); emails default to PHOTOS_SLOT. */
  photos?: string | null;
}

/** "Keller Williams Realty Mid-Willamette LLC" → "Keller Williams Realty Mid-Willamette". */
export function officeName(brokerage: string | null | undefined): string | null {
  const office = (brokerage ?? "").replace(/,?\s*\b(LLC|PLLC|Inc\.?|Co\.?|Corp\.?|Ltd\.?)$/i, "").trim();
  return office || null;
}

/**
 * The one place a template's values are assembled. Every renderer (texts,
 * emails, quick actions, feeds, previews, tests) goes through this, so a
 * variable can't be filled one way on one path and another way somewhere
 * else. Missing values are omitted on purpose: the registry's default (or a
 * `{{name|default}}`) fills them, and a variable with neither fails closed.
 */
export function buildTemplateContext(input: BuildTemplateContextInput): TemplateContext {
  const agent = input.agent ?? null;
  const listing = input.listing ?? null;
  const city = listing?.city ?? agent?.homeCity ?? null;
  const state = listing?.state ?? agent?.licenseState ?? null;
  const marketKey = input.market ?? null;
  // A precomputed context is what old callers built with marketMessageContext;
  // otherwise derive the same thing here from the send's place and market.
  const mc =
    input.marketContext ??
    (input.markets ? marketMessageContext(input.markets, { city, state }, marketKey) : null);
  const effectiveMarket = marketKey ?? (input.markets ? input.markets.marketFor({ city, state }) : null);

  const stateLabel = mc?.stateName ?? stateName(state);
  const prices = mc?.prices ?? DEFAULT_PORTFOLIO_PRICES;
  const area = mc ? mc.areaPhrase : areaPhrase(city);
  const coversState = mc ? mc.coversState : !state || state.trim().toUpperCase() === "OR";
  const areaWholeState = !coversState
    ? (area ?? `around ${stateLabel}`)
    : area
      ? `${area} as well as most of the state`
      : `around most of ${stateLabel}`;

  const name = agent?.name ?? listing?.agentName ?? null;
  const street = naturalStreetName(listing?.address ?? null);
  const office = officeName(input.office ?? agent?.brokerage);
  const officeClient = firstName(input.officeClient ?? null);
  const lukasPhone = formatPhone(
    resolveLukasPhone({
      agentPhone: agent?.phone,
      marketKey: effectiveMarket,
      marketState: state,
    })
  );

  const ctx: TemplateContext = {
    area: area ?? `around ${stateLabel}`,
    areaWholeState,
    state: stateLabel,
    photoPrice: prices.photo,
    videoPrice: prices.video,
    dronePrice: prices.drone,
    bundlePrice: videoPackagePrice(prices, mc?.menu),
    packagePrice: headlinePrice(prices, mc?.menu),
    zillow3dPrice: prices.zillow3d,
    priceMenu: priceMenuText(prices, mc?.menu),
    lukasPhone,
    hasListing: !!listing,
  };

  // Only set values that are actually known. A missing one falls to the
  // registry default (firstName "there", street "your property", …) or fails
  // closed when there is no default.
  if (firstName(name)) ctx.firstName = firstName(name);
  if (name?.trim()) ctx.fullName = name.trim();
  if (office) ctx.office = office;
  if (officeClient) ctx.officeClient = officeClient;
  if (street) ctx.street = street;
  if (street) ctx.streetLower = street.toLowerCase();
  if (listing?.address?.trim()) ctx.address = listing.address.trim();
  if (city?.trim()) ctx.city = city.trim();
  if (effectiveMarket) {
    ctx.market = effectiveMarket;
    if (input.markets) ctx.marketName = input.markets.label(effectiveMarket);
    if (effectiveMarket === UNASSIGNED && input.markets) ctx.marketName = "Other";
  }
  if (input.variant?.trim()) ctx.variant = input.variant.trim();
  if (input.channel) ctx.channel = input.channel;
  if (input.leadSection?.trim()) ctx.leadSection = input.leadSection.trim();
  if (input.featuredShoot != null) ctx.featuredShoot = input.featuredShoot;
  if (input.comingSoon != null) ctx.comingSoon = input.comingSoon;
  if (input.priceCut != null) ctx.priceCut = input.priceCut;
  if (input.isClient != null) ctx.isClient = input.isClient;
  if (input.newsKind?.trim()) ctx.newsKind = input.newsKind.trim();
  if (input.newsShot != null) ctx.newsShot = input.newsShot;
  if (input.distance?.trim()) ctx.distance = input.distance.trim();
  if (input.town?.trim()) ctx.town = input.town.trim();
  if (input.visitWhen?.trim()) ctx.visitWhen = input.visitWhen.trim();
  if (input.portfolioLink?.trim()) ctx.portfolioLink = input.portfolioLink.trim();
  if (input.recentWork?.trim()) ctx.recentWork = input.recentWork.trim();
  const photos =
    input.photos !== undefined
      ? input.photos
      : input.channel === "email"
        ? PHOTOS_SLOT
        : null;
  if (photos !== null) ctx.photos = photos;

  return ctx;
}
