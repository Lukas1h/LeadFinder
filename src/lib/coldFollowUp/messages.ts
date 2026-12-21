import {
  FEED_TEMPLATE_NAMES,
  loadAllFeedPresets,
  renderFeedPresetByName,
  type FeedPresetMap,
} from "@/lib/feedTemplates";
import type { Market, MarketIndex } from "@/lib/markets";
import type { AgentSegment } from "./segment";
import type { ColdFeedKey, ColdTrigger } from "./pool";
import type { ColdCandidate } from "./triggers";

/**
 * The two texts every cold follow-up sends, and the templates behind them.
 *
 * Text 1 is the excuse: it says why he's writing *now* (their new listing, a
 * shoot near them, a job in their area). Text 2 is the pitch, and which one
 * depends on what they already have: nothing on file means the samples ask is
 * the easy yes, an agent whose listings are already shot professionally gets
 * the video question instead (a cold pitch for photos has to beat the person
 * already shooting for them, segment.ts), and the rest split between
 * turnaround and a soft "back on your radar".
 *
 * The pitch is also the tab: each cold Follow up feed key is one second text,
 * so a tab's cards all send the same thing (pitchFeedKey). A shoot-based
 * excuse skips the segment rules entirely (2026-11-15): a shoot he marked
 * Showcase gets the share ask, any other shoot the soft nudge.
 *
 * Both are editable on the Messaging page as ordinary SMS presets; there is no
 * code fallback, so a missing preset (or a refused render) is the card's error.
 */

/** The SMS preset each cold trigger's first text comes from. */
export const COLD_TEXT1_PRESETS: Record<ColdTrigger, string> = {
  new_listing: FEED_TEMPLATE_NAMES.coldNewListing,
  near_shoot: FEED_TEMPLATE_NAMES.coldNearShoot,
  in_area: FEED_TEMPLATE_NAMES.coldInArea,
};

export type ColdPitch = "showcase" | "samples" | "video" | "turnaround" | "soft";

/** The cold Follow up tab a pitch's cards live on: one tab per second text. */
export function pitchFeedKey(p: ColdPitch): ColdFeedKey {
  return `cold_${p}`;
}

/** The SMS preset behind each pitch. */
export const COLD_PITCH_PRESETS: Record<ColdPitch, string> = {
  showcase: FEED_TEMPLATE_NAMES.coldShowcase,
  samples: FEED_TEMPLATE_NAMES.coldSamples,
  video: FEED_TEMPLATE_NAMES.coldVideo,
  turnaround: FEED_TEMPLATE_NAMES.coldTurnaround,
  soft: FEED_TEMPLATE_NAMES.coldSoft,
};

/**
 * Which pitch this agent gets.
 *
 * A shoot is the excuse (near_shoot, in_area): a Showcase shoot is the pitch
 * itself; any other shoot sends an agent with a photographer to turnaround
 * (video if high end), and everyone else to soft. The samples date doesn't
 * apply to shoot excuses.
 *
 * - showcase: the shoot he is pointing at is marked Showcase, so it is one he
 *   is happy to show — ask to share a few pics from it and what he charged.
 *   A yes leads to a portfolio page built around that shoot.
 * - turnaround / video: the shoot isn't Showcase and they have a photographer.
 * - soft: the shoot isn't Showcase and there's no photographer on record, so
 *   the ask stays vague.
 *
 * A new listing has no shoot, so the usual segment rules decide:
 *
 * - samples: his first text went out before the samples ask did, so "can I
 *   send a few?" is still news (pool.ts: samplesAskEligible).
 * - video: they already have a photographer and their listings are high end,
 *   so video is the thing that photographer might not do.
 * - turnaround: they have a photographer, but ordinary listings — speed and
 *   a backup are the sell.
 * - soft: no score on file, so nothing is known and nothing is assumed.
 */
export function pickPitch(
  c: { trigger: ColdTrigger; shoot?: { showcase: boolean } | null; samplesAskEligible: boolean },
  seg: AgentSegment | undefined
): ColdPitch {
  if (c.trigger === "near_shoot" || c.trigger === "in_area") {
    if (c.shoot?.showcase) return "showcase";
    // A shoot that isn't Showcase is only the excuse. Agents who already have
    // a photographer get the switch pitch (turnaround, or video if high end)
    // whatever their first-text date; everyone else the soft one (Lukas,
    // 2026-11-15: he wants to send turnaround more).
    if (seg?.segment === "has_photographer") return seg.highEnd ? "video" : "turnaround";
    return "soft";
  }
  if (c.samplesAskEligible) return "samples";
  if (seg?.segment === "has_photographer" && seg.highEnd) return "video";
  if (seg?.segment === "has_photographer") return "turnaround";
  return "soft";
}

/** The preset + variant behind one cold text, for recording the send. */
export interface ColdPresetRef {
  presetId: string;
  variantId: string;
  body: string;
}

/**
 * Every cold text's preset, with its enabled variants and rotation. Only names
 * that actually exist on the Messaging page come back; a missing one is the
 * card's error, not a code fallback.
 */
export async function loadColdTemplates(): Promise<FeedPresetMap> {
  const all = await loadAllFeedPresets();
  const out: FeedPresetMap = new Map();
  for (const name of [...Object.values(COLD_TEXT1_PRESETS), ...Object.values(COLD_PITCH_PRESETS)]) {
    const preset = all.get(name);
    if (preset) out.set(name, preset);
  }
  return out;
}

/** The preset + variant behind one cold text, for recording the send. */
function presetRef(text: { variant: { presetId: string; variantId: string; body: string } }): ColdPresetRef {
  return {
    presetId: text.variant.presetId,
    variantId: text.variant.variantId,
    body: text.variant.body,
  };
}

/**
 * A candidate's texts, rendered for their agent and listing.
 *
 * Each cold template can be several messages (its variant's body then
 * moreMessages), so each one is returned as a list: every message rendered on
 * its own with the engine, links split out (`renderFeedPreset`). The card sends
 * `text1Messages` then `text2Messages`, each message its own text. `text1` /
 * `text2` are the same lists joined, for callers that store one string.
 */
export function renderColdTexts(
  c: ColdCandidate,
  seg: AgentSegment | undefined,
  templates: FeedPresetMap,
  /** The markets, on the server: {{area}} and the prices come from the listing's market. */
  mk?: MarketIndex | null,
  /** The agent's market (messagePresets variants), else the candidate's listing market. */
  market?: Market | null
): {
  /** Text 1 (the excuse): its messages joined, for one-string callers. */
  text1: string;
  /** Text 2 (the pitch): its messages joined. */
  text2: string;
  /** Text 1's rendered messages in order, links split out. */
  text1Messages: string[];
  /** Text 2's rendered messages in order, links split out. */
  text2Messages: string[];
  pitch: ColdPitch;
  error?: string;
  /** When both rendered: the preset + variant each text came from. */
  text1Ref?: ColdPresetRef;
  text2Ref?: ColdPresetRef;
  /** Merged {{> part}} picks across both texts (null when neither used parts). */
  partPicks?: Record<string, string> | null;
} {
  const pitch = pickPitch(c, seg);
  const values = {
    agent: c.agent,
    listing: c.listing,
    market: market ?? c.market,
    markets: mk ?? null,
  };
  const text1 = renderFeedPresetByName(templates, COLD_TEXT1_PRESETS[c.trigger], values);
  if ("error" in text1) {
    return { text1: text1.error, text2: "", text1Messages: [], text2Messages: [], pitch, error: text1.error };
  }
  const text2 = renderFeedPresetByName(templates, COLD_PITCH_PRESETS[pitch], values);
  if ("error" in text2) {
    return {
      text1: text1.messages.join("\n\n"),
      text2: text2.error,
      text1Messages: text1.messages,
      text2Messages: [],
      pitch,
      error: text2.error,
    };
  }
  const mergedPicks: Record<string, string> = { ...(text1.partPicks ?? {}) };
  for (const [name, versionId] of Object.entries(text2.partPicks ?? {})) mergedPicks[name] = versionId;
  return {
    text1: text1.messages.join("\n\n"),
    text2: text2.messages.join("\n\n"),
    text1Messages: text1.messages,
    text2Messages: text2.messages,
    pitch,
    text1Ref: presetRef(text1),
    text2Ref: presetRef(text2),
    partPicks: Object.keys(mergedPicks).length > 0 ? mergedPicks : null,
  };
}
