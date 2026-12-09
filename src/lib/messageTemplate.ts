import { firstName, naturalStreetName } from "@/lib/sms";
import { areaPhrase } from "@/lib/areaPhrase";
import type { MarketMessageContext } from "@/lib/markets";
import { DEFAULT_PORTFOLIO_PRICES, formatPrice } from "@/lib/portfolioPrices";

// sendMessage's variantId sentinel for an AI-drafted send — that variant
// doesn't exist yet (each AI draft is one-off), so sendMessage creates it
// for real at send time instead of it being a pre-existing row like every
// other variant. Lives here (a plain module) rather than in
// messageActions.ts because a "use server" file may only export async
// functions.
export const AI_DRAFT_VARIANT_SENTINEL = "draft";

/** Where an email variant's inline photos go (messagePresetVariants.inlinePhotos). Taken out of anything sent without them. */
export const PHOTOS_MARKER = "{{photos}}";

/** A job he just finished near the agent's town (lib/recentWork.ts), or a nudge to the site with nothing nearby. */
export const RECENT_WORK_MARKER = "{{recentWork}}";
/**
 * The agent's portfolio page link: in the "Portfolio link" template's second
 * text (replyActions.ts: portfolioLinkTexts), and in emails, where it's filled
 * with their newest existing link as the email sends (lib/portfolioLinkEmail.ts).
 * Never makes a link: an agent with none fails the send with "No portfolio link
 * for …, make one first".
 */
export const PORTFOLIO_LINK_MARKER = "{{portfolioLink}}";

/**
 * Renders a preset variant body, substituting {{firstName}}, {{street}}
 * ({{streetLower}} for the same, all lowercase),
 * {{city}} and {{area}} — the per-city "where I work" phrase the AI drafts
 * use too ("in the Portland area", "here in Roseburg", "here around the
 * coast"; see areaPhrase). With no city it's "around Oregon" — and the
 * "{{area}} as well as most of the state" line becomes "around most of
 * Oregon" rather than naming the state twice.
 *
 * `market` (lib/areaPhrase.ts marketMessageContext, server side) brings the
 * market's own {{area}} wording and prices: {{photoPrice}}, {{videoPrice}},
 * {{dronePrice}}, {{bundlePrice}} ("$324"). Out of state, "{{area}} as well
 * as most of the state" drops the "most of the state" claim. Without it
 * (client previews) it's the home wording and the default prices.
 */
export function renderMessageBody(
  body: string,
  agentName: string | null,
  address: string | null,
  city: string | null = null,
  officeClient: string | null = null,
  market: MarketMessageContext | null = null
): string {
  const name = firstName(agentName);
  const street = naturalStreetName(address) ?? "your property";
  const cityName = city?.trim() ? city.trim() : "your area";
  const area = market ? market.areaPhrase : areaPhrase(city);
  const state = market?.stateName ?? "Oregon";
  const prices = market?.prices ?? DEFAULT_PORTFOLIO_PRICES;
  const wholeState =
    market && !market.coversState
      ? area ?? `around ${state}`
      : area
        ? `${area} as well as most of the state`
        : `around most of ${state}`;
  return body
    .replaceAll("{{firstName}}", name ?? "there")
    .replaceAll("{{street}}", street)
    // All lowercase ("ne alberta st"), like it was typed on a phone (2026-12-01).
    .replaceAll("{{streetLower}}", street.toLowerCase())
    .replaceAll("{{city}}", cityName)
    .replaceAll("{{area}} as well as most of the state", wholeState)
    .replaceAll("{{area}}", area ?? `around ${state}`)
    .replaceAll("{{photoPrice}}", formatPrice(prices.photo))
    .replaceAll("{{videoPrice}}", formatPrice(prices.video))
    .replaceAll("{{dronePrice}}", formatPrice(prices.drone))
    .replaceAll("{{bundlePrice}}", formatPrice(prices.bundle))
    .replaceAll("{{officeClient}}", firstName(officeClient) ?? "someone in your office");
}

/**
 * Renders an email variant's subject line — only {{firstName}}, no
 * {{street}}, since subjects are short and the cold-compose flow (the only
 * place subjects are used) has no listing/address to fill one in with.
 */
export function renderSubject(subject: string, agentName: string | null): string {
  const name = firstName(agentName);
  return subject.replaceAll("{{firstName}}", name ?? "there");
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
