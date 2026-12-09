/**
 * Multi-message text templates (2026-12-09).
 *
 * A text variant is an ordered list of messages: `body` is the first, then
 * `moreMessages`. Each one goes out as its own text. This replaced the
 * preset-level `secondMessage` (+ the variant's `skipSecondMessage`), which
 * nothing reads any more.
 *
 * Rules every send path follows:
 * - Render each message on its own with the template engine; a refused render
 *   of any message refuses the whole send.
 * - After rendering, `splitLinkMessages` puts every link in a message of its
 *   own ("{{portfolioLink}}\nHere's my work" → two texts). Empty messages drop.
 * - When a line's bridge sends them, `partDelaysMs` gives a typing-speed pause
 *   before each text (links: a quick paste). The bridge stops the job if the
 *   recipient texts in between.
 */

import type { PresetCategory, PresetType } from "@/db/schema";

/** The variant's messages in send order, unrendered. Blank ones are left out. */
export function variantMessages(variant: { body: string; moreMessages?: readonly string[] | null }): string[] {
  return [variant.body, ...(variant.moreMessages ?? [])].filter((message) => message.trim().length > 0);
}

const URL_RE = /https?:\/\/[^\s]+/g;

/** True when the message is nothing but one link. */
export function isLinkOnly(message: string): boolean {
  return /^https?:\/\/\S+$/.test(message.trim());
}

/**
 * Splits every rendered message so each link stands alone:
 * "Here's my work https://x.co/a thanks!" → ["Here's my work", "https://x.co/a", "thanks!"].
 * Trims each piece and drops empty ones. Order is kept.
 */
export function splitLinkMessages(messages: readonly string[]): string[] {
  const out: string[] = [];
  for (const message of messages) {
    let last = 0;
    for (const match of message.matchAll(URL_RE)) {
      const index = match.index ?? 0;
      // A sentence-ending period or comma right after a link belongs to the text.
      let url = match[0];
      const trailing = /[.,!?;:)]+$/.exec(url)?.[0] ?? "";
      if (trailing) url = url.slice(0, -trailing.length);
      out.push(message.slice(last, index));
      out.push(url);
      last = index + url.length;
      // ", thanks!" after a link: the comma made sense inline, not as a text's start.
      const lead = /^[,;:]\s*/.exec(message.slice(last))?.[0] ?? "";
      last += lead.length;
    }
    out.push(message.slice(last));
  }
  return out.map((piece) => piece.trim()).filter((piece) => piece.length > 0);
}

export interface PartDelayOptions {
  /** Injected in tests. */
  random?: () => number;
}

/**
 * Milliseconds to wait before each part (first is always 0): about the time
 * it takes to type it, kept short so the agent has little chance to text in
 * between. A link is pasted, so it goes out after ~1 s.
 *   typed: 1.2 s + 40 ms per character, capped at 7 s, ±20% jitter
 *   link:  0.8–1.6 s
 */
export function partDelaysMs(parts: readonly string[], options: PartDelayOptions = {}): number[] {
  const random = options.random ?? Math.random;
  return parts.map((part, index) => {
    if (index === 0) return 0;
    if (isLinkOnly(part)) return Math.round(800 + random() * 800);
    const base = Math.min(7000, 1200 + 40 * part.trim().length);
    const jitter = 0.8 + random() * 0.4;
    return Math.round(base * jitter);
  });
}

export const PRESET_CATEGORY_LABELS: Record<PresetCategory, string> = {
  outreach: "Outreach",
  outreach_follow_up: "Outreach follow-ups",
  reply: "Replies",
  follow_up: "Follow up",
};

/** Display order on the Messaging page and the iPhone templates list. */
export const PRESET_CATEGORY_ORDER: readonly PresetCategory[] = ["outreach", "outreach_follow_up", "reply", "follow_up"];

/** A template's category; old rows without one fall back on their type. */
export function presetCategory(preset: { category?: PresetCategory | string | null; type: PresetType | string }): PresetCategory {
  const category = preset.category;
  if (category === "outreach" || category === "outreach_follow_up" || category === "reply" || category === "follow_up") {
    return category;
  }
  return preset.type === "initial_outreach" ? "outreach" : "follow_up";
}

/** The `type` every send path filters on, kept in step with the category. */
export function typeForCategory(category: PresetCategory): PresetType {
  return category === "outreach" ? "initial_outreach" : "follow_up";
}
