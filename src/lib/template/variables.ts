/**
 * The canonical template variables (exports/cleanup-audit/03-templates.md).
 * Every template — text, email, quick action, follow-up feed — may use only
 * these; validate.ts rejects anything else at save time.
 */
export type VariableType = "string" | "money" | "boolean" | "enum";

export interface VariableSpec {
  type: VariableType;
  description: string;
  example: string | number | boolean;
  /** Used when the context has no value and the tag has no `{{name|default}}`. Missing with no default fails the render. */
  default?: string;
  /** Allowed values for an enum (market keys are checked against the markets passed to validate instead). */
  values?: readonly string[];
}

export const VARIABLES = {
  // Agent
  firstName: { type: "string", description: "Agent's first name", example: "Sarah", default: "there" },
  fullName: { type: "string", description: "Agent's full name", example: "Sarah Nantucket" },
  office: { type: "string", description: "Agent's brokerage, no legal suffix", example: "Keller Williams Realty", default: "your office" },
  officeClient: { type: "string", description: "First name of a client of his in the agent's office", example: "Kelly", default: "someone in your office" },
  // Listing
  street: { type: "string", description: "Natural street name", example: "Nantucket Ave", default: "your property" },
  streetLower: { type: "string", description: "Street, all lowercase (typed-on-a-phone look)", example: "nantucket ave", default: "your property" },
  address: { type: "string", description: "Full listing address", example: "827 Nantucket Ave" },
  city: { type: "string", description: "Listing (or agent) city", example: "Eugene", default: "your area" },
  // Market
  market: { type: "enum", description: "Market key of the send (markets.key)", example: "portland" },
  marketName: { type: "string", description: "Market display name", example: "Portland" },
  area: { type: "string", description: "Where-I-work phrase", example: "in the Portland area" },
  areaWholeState: { type: "string", description: "Area phrase incl. 'as well as most of the state' where true", example: "in the Eugene area as well as most of the state" },
  state: { type: "string", description: "State name", example: "Oregon" },
  packagePrice: { type: "money", description: "Market quoted package price, the cheap entry offer, not the featured one (lib/pricingMenu.ts headlinePrice)", example: 399 },
  photoPrice: { type: "money", description: "Market photos-only price", example: 249 },
  zillow3dPrice: { type: "money", description: "Market Zillow 3D tour add-on price", example: 50 },
  videoPrice: { type: "money", description: "Market video price", example: 400 },
  dronePrice: { type: "money", description: "Market drone add-on price", example: 75 },
  bundlePrice: { type: "money", description: "Market Signature package price (photos, drone, floor plan, walkthrough film); $0 where there's none", example: 650 },
  priceMenu: { type: "string", description: "Market's full price ladder, free social kit and add-ons as plain-text lines (lib/pricingMenu.ts priceMenuText)", example: "- Photos: $300\n- Launch Package: $399 (photos, drone, floor plan)" },
  lukasPhone: { type: "string", description: "His number for the market", example: "(541) 430-3372" },
  // Send
  variant: { type: "string", description: "Variant label (A–E…)", example: "A" },
  channel: { type: "enum", description: "sms or email", example: "sms", values: ["sms", "email"] },
  leadSection: { type: "string", description: "Lead section of the target", example: "near" },
  hasListing: { type: "boolean", description: "The send is about a listing", example: true },
  featuredShoot: { type: "boolean", description: "The portfolio link has a featured shoot", example: false },
  // Follow-up feeds: facts about why this card is on the page.
  comingSoon: { type: "boolean", description: "The listing is coming soon, not live yet", example: true },
  priceCut: { type: "boolean", description: "The listing had a price cut in the feed's window", example: true },
  isClient: { type: "boolean", description: "The agent is a client of his", example: true },
  newsKind: { type: "enum", description: "A listing's sale status", example: "pending", values: ["under_contract", "pending", "sold"] },
  newsShot: { type: "boolean", description: "He shot the home the news is about", example: false },
  distance: { type: "string", description: "How far a recent shoot is, in words", example: "a few blocks from" },
  town: { type: "string", description: "Town a drone-shoot offer is for", example: "Eugene" },
  visitWhen: { type: "string", description: "When he'll be in that town, in words", example: "on Thursday" },
  // Links / content
  portfolioLink: { type: "string", description: "Agent's portfolio page URL", example: "https://lukashahn.media/p/sarah" },
  recentWork: { type: "string", description: "Line about a recent nearby shoot", example: "I just shot one on Oak St." },
  photos: { type: "string", description: "Inline photos marker text (email)", example: "[3 photos shown here]" },
} as const satisfies Record<string, VariableSpec>;

export type VariableName = keyof typeof VARIABLES;
export type TemplateValue = string | number | boolean | null | undefined;
export type TemplateContext = Partial<Record<VariableName, TemplateValue>>;

export function isVariableName(name: string): name is VariableName {
  return Object.prototype.hasOwnProperty.call(VARIABLES, name);
}

/** Sample context for previews and tests, one market at a time. */
export function sampleContext(market: string): TemplateContext {
  const ctx: TemplateContext = {};
  for (const [name, spec] of Object.entries(VARIABLES)) ctx[name as VariableName] = spec.example;
  ctx.market = market;
  return ctx;
}
