import { cache } from "react";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { messagePresets, messagePresetVariants } from "@/db/schema";
import { variantsForMarket, type Market } from "@/lib/markets";
import { buildTemplateContext, type BuildTemplateContextInput } from "@/lib/template/context";
import { renderTemplate } from "@/lib/template/render";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import { pickNextVariant, rotationSendCounts, type RotationEntry } from "@/lib/variantRotation";
import {
  expandParts,
  loadPartsIndex,
  partPicksOrNull,
  partSeed,
  type PartsIndex,
} from "@/lib/template/parts";

/**
 * The Follow up feeds' copy lives in DB templates (message_presets type
 * follow_up, channel sms), so Lukas can edit every suggested text on the
 * Messaging page. This module has the seed copy (what each feed used to build
 * in code) and the one loader/renderer every feed uses: read the preset by
 * system key, honour its market variants, rotate A/B, and render every message
 * with the engine via buildTemplateContext. A missing preset or a refused
 * render is the card's error — there is no hard-coded fallback.
 *
 * `existing: true` marks a preset that already existed before the feed copy
 * moved to the DB; scripts/seed-feed-templates.mts only lists those.
 */

/**
 * The presets' stable `message_presets.system_key` values. These are the OLD
 * preset names, frozen on 2026-12-09 before the names themselves were made
 * editable ("Feed: Congrats" is now "Congrats"): code looks templates up by
 * systemKey, never by name.
 */
export const FEED_TEMPLATE_NAMES = {
  // Hard-coded feeds, converted 2026-12-08.
  backOnMarket: "Feed: Back on the market",
  openedBounced: "Feed: Opened, bounced",
  nearShoot: "Feed: Shot one near you",
  openedNoReply: "Feed: Opened, no reply",
  photoOfferReplies: "Feed: Photo offer replies",
  photoTouchUps: "Feed: Photo touch-ups",
  staging: "Feed: Virtual staging",
  twilightGift: "Feed: Twilight gift",
  unopened: "Feed: Link not opened",
  droneOffers: "Feed: Drone shots",
  savedContactCheckIn: "Feed: Saved contact check-in",
  // The board's suggested text, one preset per reason.
  weakPhotos: "Feed: Weak photos",
  samples: "Feed: Samples follow-up",
  justListed: "Feed: Just listed",
  news: "Feed: Congrats",
  priceCut: "Feed: Price cut",
  checkIn: "Feed: Check-in",
  // Reads a DB preset already (listed by the seed script, never created there).
  droneBooking: "Free drone with booking",
  flyersBooking: "Free flyers with booking",
  coldNewListing: "Cold follow-up: new listing",
  coldNearShoot: "Cold follow-up: shot one near you",
  coldInArea: "Cold follow-up: in the area",
  coldShowcase: "Cold pitch: showcase",
  coldSamples: "Cold pitch: samples",
  coldVideo: "Cold pitch: video (high end)",
  coldTurnaround: "Cold pitch: turnaround",
  coldSoft: "Cold pitch: soft",
} as const;

export interface FeedTemplateCopy {
  /**
   * The preset's `system_key` (its old name), and the name the seed script
   * gives it when it creates the row. Once the row exists the display name can
   * be edited freely; lookup never uses it.
   */
  name: string;
  /** The Follow up feed (or board reason) the preset belongs to. */
  feed: string;
  body: string;
  /** True for a preset that already existed: the seed script only lists it. */
  existing?: boolean;
}

const C = FEED_TEMPLATE_NAMES;

export const FEED_TEMPLATE_COPY: readonly FeedTemplateCopy[] = [
  {
    name: C.backOnMarket,
    feed: "Back on the market (Relaunch)",
    body: "Hey {{firstName|there}}! Saw {{street|your listing}} is back on the market, sorry the deal fell through! If you want some fresh photos for the relaunch I'd love to help, I can get out there this week.",
  },
  {
    name: C.openedBounced,
    feed: "Opened, bounced",
    body: "Hey! Not sure if that link came through alright. Here are a couple of my favorite recent shoots, happy to send pricing too if helpful!",
  },
  {
    name: C.nearShoot,
    feed: "Shot one near you",
    body: "Hi {{firstName|there}}! I just shot a home {{distance}} {{#if street}}your listing on {{street}}{{else}}your listing{{/if}}, thought you'd like to see!",
  },
  {
    name: C.openedNoReply,
    feed: "Opened, no reply",
    body: "Anything in the pipeline for the rest of the year? I'd love to include complimentary drone shots on a property if so!",
  },
  {
    name: C.photoOfferReplies,
    feed: "Photo offer replies",
    body: "Hey {{firstName|there}}, just checking back on {{street|your listing}}. Still want some photos for it? I've got some openings this week if so!",
  },
  {
    name: C.photoTouchUps,
    feed: "Photo touch-ups (Relaunch)",
    body: "{{#if priceCut}}Hey {{firstName|there}}! Saw the price change{{#if street}} on {{street}}{{/if}}. I edited one of the photos to show what fresh ones could do for the relaunch, want me to send it over? Happy to reshoot it this week if you'd like!{{else}}Hey {{firstName|there}}! Hope things are going well! I edited one of the photos{{#if street}} on {{street}}{{/if}} just to show what some fresh ones could do, want me to send it over? Happy to reshoot it if you'd like!{{/if}}",
  },
  {
    name: C.staging,
    feed: "Virtual staging",
    body: "Hey {{firstName|there}}! Saw {{street|your listing}} is vacant — I can virtually stage a photo of it for free, just to show how the space could look furnished. Want me to send one over?",
  },
  {
    name: C.twilightGift,
    feed: "Twilight gift",
    body: "Hey {{firstName|there}}! I made a twilight version of the front photo of your {{#if street}}{{street}} listing{{else}}new listing{{/if}} just for fun, it came out really nice. Want me to send it over? No strings attached!",
  },
  {
    name: C.unopened,
    feed: "Link not opened",
    body: "Appreciate you taking the time to check it out.",
  },
  {
    name: C.droneOffers,
    feed: "Drone shots",
    body: "Hey {{firstName|there}}! {{#if hasListing}}{{#if visitWhen}}I'm going to be in {{town}} {{visitWhen}} and noticed {{street|your listing}} doesn't have any drone shots yet. Want me to grab some while I'm over there? Complimentary, I'd love to help you out!{{else}}Noticed {{street|your listing}} doesn't have any drone shots yet. I'm doing some complimentary drone shots around {{town}} this week, want me to grab some for you?{{/if}}{{else}}{{#if visitWhen}}I'm going to be in {{town}} {{visitWhen}}, thought I'd check in and say hi. While I'm over there, do you have any properties that need some complimentary drone shots done? I'd love to help you out if so!{{else}}Thought I'd check in and say hi. I'm doing some complimentary drone shots around {{town}} this week, do you have any properties that could use some? I'd love to help you out if so!{{/if}}{{/if}}",
  },
  {
    name: C.savedContactCheckIn,
    feed: "Saved contact, quiet 3 weeks (plain check-in)",
    body: "Hey{{#if firstName}} {{firstName}}{{/if}}, it's Lukas, the photographer. Hope your fall's going well! Anything coming up I can help with?",
  },
  {
    name: C.weakPhotos,
    feed: "New listings: weak photos",
    body: "{{#if comingSoon}}Hey {{firstName|there}}! Saw {{#if street}}{{street}} is{{else}}your new one is{{/if}} coming soon. Do you have photos lined up for it yet? I'd love to shoot it for you if not!{{else}}Hey {{firstName|there}}! Saw your new listing{{#if street}} on {{street}}{{/if}}. If you want some professional photos taken for it I'd love to shoot it for you, I can get out there this week!{{/if}}",
  },
  {
    name: C.samples,
    feed: "Samples",
    body: "Hey {{firstName|there}}! Just making sure those samples came through okay. No rush at all!",
  },
  {
    name: C.justListed,
    feed: "New listings: just listed",
    body: "{{#if comingSoon}}Hey {{firstName|there}}! Saw {{#if street}}{{street}} is{{else}}you have one{{/if}} coming soon, congrats on the new listing! Do you have photos lined up for it yet?{{else}}Hey {{firstName|there}}! Saw your new listing{{#if street}} on {{street}}{{/if}} went live, it looks great! Congrats!{{/if}}",
  },
  {
    name: C.news,
    feed: "Congrats",
    body: "Hey there{{#if firstName}} {{firstName}}{{/if}}, saw that your {{#if street}}{{street}} property{{else}}property{{/if}} {{#if newsKind == \"sold\"}}closed{{else if newsKind == \"pending\"}}went pending{{else}}went under contract{{/if}} the other day, congrats!!{{#if newsShot}} Glad I got to shoot that one!{{/if}}",
  },
  {
    name: C.priceCut,
    feed: "Relaunch: price cut",
    body: "Hey {{firstName|there}}! Saw the price change{{#if street}} on {{street}}{{/if}}. If you want to try some new photos to get fresh eyes on it, I'd love to shoot it for you!",
  },
  {
    name: C.checkIn,
    feed: "Check-ins",
    body: "Hey {{firstName|there}}! {{#if isClient}}Hope things are going great! Just checking in, I'm around whenever your next listing comes up.{{else}}Lukas here, the photographer. No rush on anything, just staying on your radar for whenever your next listing comes up. Hope things are going well!{{/if}}",
  },
  {
    name: C.droneBooking,
    feed: "Free drone with booking (already a DB preset)",
    body: "Hi {{firstName}}! I'm including complimentary drone shots with any property booked through the end of the year, to help winter listings stand out, thought I’d let you know.",
    existing: true,
  },
  {
    name: C.flyersBooking,
    feed: "Free flyers with booking (already a DB preset)",
    body: "Hi {{firstName}}! I'm including 100 custom printed flyers free with any property booked until February, double-sided and glossy, ready for your open houses. Thought I’d let you know.",
    existing: true,
  },
  {
    name: C.coldNewListing,
    feed: "Cold follow-ups (already a DB preset)",
    body: "Hi {{firstName}}, it's Lukas again, the real estate photographer. Saw your new listing on {{street}}, congrats!",
    existing: true,
  },
  {
    name: C.coldNearShoot,
    feed: "Cold follow-ups (already a DB preset)",
    body: "Hi {{firstName}}, it's Lukas again. I just shot a listing near your {{street}} property.",
    existing: true,
  },
  {
    name: C.coldInArea,
    feed: "Cold follow-ups (already a DB preset)",
    body: "Hi {{firstName}}, it's Lukas again. I was in the {{city}} area and shot a listing the other day.",
    existing: true,
  },
  {
    name: C.coldShowcase,
    feed: "Cold follow-ups (already a DB preset)",
    body: "I was wondering if I could share a few pics from it and what I charged?",
    existing: true,
  },
  {
    name: C.coldSamples,
    feed: "Cold follow-ups (already a DB preset)",
    body: "Would it be okay if I sent over a few samples of my work?",
    existing: true,
  },
  {
    name: C.coldVideo,
    feed: "Cold follow-ups (already a DB preset)",
    body: "Quick question, does your photographer do video too? I do walkthrough videos and could send you one I just made.",
    existing: true,
  },
  {
    name: C.coldTurnaround,
    feed: "Cold follow-ups (already a DB preset)",
    body: "Quick question, how fast does your photographer get photos back to you? I deliver by the next morning and could send you a few from my last shoot.",
    existing: true,
  },
  {
    name: C.coldSoft,
    feed: "Cold follow-ups (already a DB preset)",
    body: "No pressure at all, just wanted to put myself back on your radar. Could I send you a few pics from a recent shoot?",
    existing: true,
  },
];

/** One enabled variant, with the preset it belongs to. */
export interface FeedPresetVariant {
  presetId: string;
  variantId: string;
  label: string;
  body: string;
  /** The texts after `body`, each its own message (unrendered; see variantMessages). */
  moreMessages: string[];
  market: string | null;
}

/** A feed preset and its enabled, unarchived variants + A/B rotation. */
export interface FeedPreset {
  /** The template's editable display name. Never use it for lookup. */
  name: string;
  /** The stable FEED_TEMPLATE_NAMES key the map is built from. */
  systemKey: string;
  presetId: string;
  variants: FeedPresetVariant[];
  rotation: Map<string, RotationEntry>;
  /** Enabled part versions, loaded with the presets (lib/template/parts.ts). */
  partsIndex?: PartsIndex;
}

export type FeedPresetMap = Map<string, FeedPreset>;

/** Every feed preset in one read. Cached per request, like getMarkets. */
export const loadAllFeedPresets = cache(async (): Promise<FeedPresetMap> =>
  loadFeedPresets(FEED_TEMPLATE_COPY.map((t) => t.name))
);

/** Read the named presets (type follow_up, sms, enabled, not archived) by system key, and their enabled variants. */
export async function loadFeedPresets(names: readonly string[]): Promise<FeedPresetMap> {
  const [rows, rotation, partsIndex] = await Promise.all([
    db
      .select({
        systemKey: messagePresets.systemKey,
        name: messagePresets.name,
        presetId: messagePresets.id,
        variantId: messagePresetVariants.id,
        label: messagePresetVariants.label,
        body: messagePresetVariants.body,
        moreMessages: messagePresetVariants.moreMessages,
        market: messagePresetVariants.market,
      })
      .from(messagePresetVariants)
      .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
      .where(
        and(
          inArray(messagePresets.systemKey, [...names]),
          eq(messagePresets.type, "follow_up"),
          eq(messagePresets.channel, "sms"),
          eq(messagePresets.enabled, true),
          isNull(messagePresets.archivedAt),
          eq(messagePresetVariants.enabled, true),
          isNull(messagePresetVariants.archivedAt)
        )
      )
      .orderBy(messagePresets.name, messagePresetVariants.label),
    rotationSendCounts(),
    loadPartsIndex(),
  ]);

  const out: FeedPresetMap = new Map();
  for (const row of rows) {
    if (!row.systemKey) continue;
    let preset = out.get(row.systemKey);
    if (!preset) {
      preset = {
        name: row.name,
        systemKey: row.systemKey,
        presetId: row.presetId,
        variants: [],
        rotation,
        partsIndex,
      };
      out.set(row.systemKey, preset);
    }
    preset.variants.push({
      presetId: row.presetId,
      variantId: row.variantId,
      label: row.label,
      body: row.body,
      moreMessages: row.moreMessages,
      market: row.market,
    });
  }
  return out;
}

/** The variant this send gets: the market's own enabled variants when it has any, else the regular ones. */
export function pickFeedVariant(preset: FeedPreset, market: Market | null): FeedPresetVariant | null {
  return pickNextVariant(variantsForMarket(preset.variants, market), preset.rotation, (v) => v.variantId);
}

export type FeedRenderInput = Omit<BuildTemplateContextInput, "variant" | "channel">;

export interface RenderedFeedText {
  /** The first message (same as messages[0]). */
  text: string;
  /** Everything after the first, joined for display/older clients; null when there is none. */
  secondText: string | null;
  /** Every rendered message in order, links split out into their own messages. */
  messages: string[];
  variant: FeedPresetVariant;
  /** Which {{> part}} versions this render picked (null when none). */
  partPicks: Record<string, string> | null;
}

export type FeedRenderResult = RenderedFeedText | { error: string };

/** Fill the template with the one context builder, for one feed card. */
function renderVariantBody(
  template: string,
  variantLabel: string | null,
  input: FeedRenderInput
): { ok: true; text: string } | { ok: false; error: string } {
  const ctx = buildTemplateContext({ ...input, variant: variantLabel, channel: "sms" });
  const r = renderTemplate(template, ctx);
  return r.ok ? { ok: true, text: r.text } : { ok: false, error: r.errors.join("; ") };
}

/**
 * Render one preset for the market in `input`: every message of the picked
 * variant (body, then moreMessages), each on its own, then splitLinkMessages.
 * Any message that refuses to render refuses the whole card.
 */
export function renderFeedPreset(preset: FeedPreset, input: FeedRenderInput): FeedRenderResult {
  const market = input.market ?? null;
  const variant = pickFeedVariant(preset, market);
  if (!variant) {
    return {
      error: `Template "${preset.name}" has no enabled variant for ${market ? `market "${market}"` : "the default market"}`,
    };
  }
  const templates = variantMessages(variant);
  if (templates.length === 0) return { error: `Template "${preset.name}" has an empty variant` };
  const seed = partSeed({
    agentId: input.agent?.id ?? null,
    phone: input.agent?.phone ?? input.agent?.email ?? null,
    presetId: preset.presetId,
  });
  const expanded = expandParts(templates, preset.partsIndex ?? new Map(), seed);
  if (!expanded.ok) return { error: expanded.errors.join("; ") };
  const rendered: string[] = [];
  for (const template of expanded.texts) {
    const message = renderVariantBody(template, variant.label, input);
    if (!message.ok) return { error: message.error };
    rendered.push(message.text);
  }
  const messages = splitLinkMessages(rendered);
  if (messages.length === 0) return { error: `Template "${preset.name}" rendered empty` };
  return {
    text: messages[0],
    secondText: messages.slice(1).join("\n\n") || null,
    messages,
    variant,
    partPicks: partPicksOrNull(expanded.picks),
  };
}

/** Look the preset up by system key and render it; a missing/archived preset is the card's error. */
export function renderFeedPresetByName(
  presets: FeedPresetMap,
  systemKey: string,
  input: FeedRenderInput
): FeedRenderResult {
  const preset = presets.get(systemKey);
  if (!preset) return { error: `Template "${systemKey}" is missing on the Messaging page` };
  return renderFeedPreset(preset, input);
}

/** The line a feed card shows instead of text when its template can't render. */
export function feedTemplateError(error: string): string {
  return `Template error: ${error}`;
}
