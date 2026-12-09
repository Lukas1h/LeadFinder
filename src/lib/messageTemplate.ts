import type { Market, MarketIndex } from "@/lib/markets";
import { buildTemplateContext, type BuildTemplateContextInput } from "@/lib/template/context";
import { renderTemplate, renderedTextError } from "@/lib/template/render";

// sendMessage's variantId sentinel for an AI-drafted send — that variant
// doesn't exist yet (each AI draft is one-off), so sendMessage creates it
// for real at send time instead of it being a pre-existing row like every
// other variant. Lives here (a plain module) rather than in
// messageActions.ts because a "use server" file may only export async
// functions.
export const AI_DRAFT_VARIANT_SENTINEL = "draft";

/** Where an email variant's inline photos go (messagePresetVariants.inlinePhotos). Taken out of anything sent without them. */
export const PHOTOS_MARKER = "{{photos}}";
/** The rendered form of {{photos}} — lib/mailer.ts splits on this, never on template tags. */
export { PHOTOS_SLOT } from "@/lib/template/context";

/** A job he just finished near the agent's town (lib/recentWork.ts), or a nudge to the site with nothing nearby. */
export const RECENT_WORK_MARKER = "{{recentWork}}";
/**
 * The agent's portfolio page link: in the "Portfolio link" template's texts
 * (replyActions.ts: portfolioLinkTexts), and in emails. Renders fill it with
 * the agent's newest existing page (lib/portfolioLinkEmail.ts); a send that
 * needs it and finds none creates the page on send instead of failing.
 */
export const PORTFOLIO_LINK_MARKER = "{{portfolioLink}}";

/**
 * What a render puts where the link goes when the agent has no page yet:
 * previews and stored auto-reply candidates carry this sentinel (the engine
 * refuses the literal marker as a value), and the send path swaps it for the
 * created page's URL. It must never reach an agent.
 */
export const PORTFOLIO_LINK_PLACEHOLDER = "PORTFOLIO_LINK_PLACEHOLDER";

/** Extra values one path can provide beyond the legacy (name, address, city, officeClient, market) arguments. */
export interface MessageRenderExtras {
  /** Markets index, for {{area}} and prices (the call site no longer builds a market context itself). */
  markets?: MarketIndex | null;
  /** The send's market key (variant's market, else the listing's / agent's). */
  marketKey?: Market | null;
  /** Listing/agent state, for {{area}}/{{state}} when the market key doesn't decide it. */
  listingState?: string | null;
  variant?: string | null;
  channel?: "sms" | "email" | null;
  leadSection?: string | null;
  featuredShoot?: boolean | null;
  portfolioLink?: string | null;
  recentWork?: string | null;
  /** Rendered photos line for a preview; emails default to PHOTOS_SLOT. */
  photos?: string | null;
  /** Brokerage override (new-agent brand office); otherwise the agent's is used when supplied. */
  office?: string | null;
}

export interface RenderedMessage {
  text: string;
}
export interface RenderError {
  error: string;
}

/** Compatibility: old templates spell this phrase out; the engine has one variable for it. */
function normalizeBody(body: string): string {
  return body.replaceAll("{{area}} as well as most of the state", "{{areaWholeState}}");
}

/**
 * The value a template body would render to, or the error its send must show
 * instead. Fail-closed: nothing with a missing value, unknown variable or a
 * leftover {{/}}/undefined/NaN comes back as text.
 */
export function tryRenderMessageBody(
  body: string,
  agentName: string | null,
  address: string | null,
  city: string | null = null,
  officeClient: string | null = null,
  market: BuildTemplateContextInput["marketContext"] = null,
  extras: MessageRenderExtras = {}
): RenderedMessage | RenderError {
  const ctx = buildTemplateContext({
    agent: { name: agentName, brokerage: extras.office },
    listing: { address, city, state: extras.listingState },
    marketContext: market,
    market: extras.marketKey,
    markets: extras.markets,
    office: extras.office,
    officeClient,
    variant: extras.variant,
    channel: extras.channel,
    leadSection: extras.leadSection,
    featuredShoot: extras.featuredShoot,
    portfolioLink: extras.portfolioLink,
    recentWork: extras.recentWork,
    photos: extras.photos,
  });
  const r = renderTemplate(normalizeBody(body), ctx);
  return r.ok ? { text: r.text } : { error: r.errors.join("; ") };
}

/** Strict form: throws instead of returning an error. Send paths use tryRenderMessageBody. */
export function renderMessageBody(
  body: string,
  agentName: string | null,
  address: string | null,
  city: string | null = null,
  officeClient: string | null = null,
  market: BuildTemplateContextInput["marketContext"] = null,
  extras: MessageRenderExtras = {}
): string {
  const r = tryRenderMessageBody(body, agentName, address, city, officeClient, market, extras);
  if ("error" in r) throw new Error(`Template render refused: ${r.error}`);
  return r.text;
}

/**
 * Subject lines use the same engine and the same registry, but have no
 * listing to fill {{street}} from. Anything they use must be in `extras` (or
 * have a registry default); otherwise the subject fails closed.
 */
export function tryRenderSubject(
  subject: string,
  agentName: string | null,
  extras: MessageRenderExtras = {}
): RenderedMessage | RenderError {
  const ctx = buildTemplateContext({
    agent: { name: agentName, brokerage: extras.office },
    listing: { state: extras.listingState },
    market: extras.marketKey,
    markets: extras.markets,
    office: extras.office,
    variant: extras.variant,
    channel: extras.channel ?? "email",
    leadSection: extras.leadSection,
    featuredShoot: extras.featuredShoot,
    portfolioLink: extras.portfolioLink,
  });
  const r = renderTemplate(subject, ctx);
  return r.ok ? { text: r.text } : { error: r.errors.join("; ") };
}

export function renderSubject(subject: string, agentName: string | null, extras: MessageRenderExtras = {}): string {
  const r = tryRenderSubject(subject, agentName, extras);
  if ("error" in r) throw new Error(`Template render refused: ${r.error}`);
  return r.text;
}

/** Fail a send whose text is already rendered (a composer edit) if it still contains a leak. */
export function checkRenderedText(text: string, label = "Message"): string | null {
  const error = renderedTextError(text);
  return error ? `${label}: ${error}` : null;
}

// Seed copy for the two presets ensureDefaultPresets creates on first use —
// the same wording the old hardcoded initialOutreachMessage/followUpMessage
// functions produced, rewritten with placeholders.
export const DEFAULT_INITIAL_BODY = `Hey {{firstName}}, I'm Lukas. I just saw your listing on {{street}} go up. Do you have photos handled yet, or could I help you get some taken care of quickly?
I'm a local real estate photographer, I'd be happy to put you down for this week.`;

export const DEFAULT_FOLLOWUP_BODY = `Hi {{firstName}}, just following up on {{street}} — let me know if you're still looking for a photographer!`;

// Seed copy for the default cold-outreach email preset (ensureDefaultEmailPreset
// in composeEmailActions.ts) — Lukas's own real template, given verbatim.
export const DEFAULT_COLD_EMAIL_SUBJECT = `Backup real estate photographer for your listings`;

export const DEFAULT_COLD_EMAIL_BODY = `Hi {{firstName}}!

I'm Lukas. I'm a local real estate photographer.

I'm sure you already have a photographer you normally use, so I'm not looking to replace them. I'd just like to be a reliable backup when you need someone last minute, your usual photographer is booked, or you need a quick turnaround.

I offer 24-hour delivery, free reshoots, flexible scheduling, and photo + drone + video. My goal is simply to make the media side of your listings easy.

I've attached my pricing and a few examples of my work.

Give me a call if there's anything I can help you out with!



Thanks for your time!

Lukas Hahn
Hahn Media
https://lukashahn.media
(541) 430-3372`;

// Seed copy for the "Blank" email preset (ensureBlankEmailPreset in
// composeEmailActions.ts) — just a greeting and the signature, empty
// middle for writing something custom each time. Subject is deliberately
// left blank so it's never accidentally sent unedited.
export const BLANK_EMAIL_SUBJECT = "";

export const BLANK_EMAIL_BODY = `Hello {{firstName}},



Lukas Hahn
Hahn Media
https://lukashahn.media
(541) 430-3372`;

// Seed copy for the "Blank" SMS preset (ensureBlankSmsPreset in
// messageActions.ts) — completely empty, unlike the email one, since a text
// doesn't need a greeting/signature scaffold to start typing into.
export const BLANK_SMS_BODY = "";
