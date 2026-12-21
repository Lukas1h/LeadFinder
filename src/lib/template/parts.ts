/**
 * Interchangeable message parts (2026-12-21).
 *
 * A template text (a variant's body, each more_messages entry, an email
 * subject/body) can contain `{{> partName}}`. Each send picks ONE enabled
 * version of every referenced part and substitutes its body BEFORE the normal
 * validate/render pass. Picks are deterministic per (agent identity, preset)
 * so a preview and the send agree with no extra plumbing, while different
 * agents get different openers — carrier/iMessage filters flag repeated
 * openers in first cold texts (exports/warmup-research/REPORT.md).
 *
 * Fail closed: an unknown part, a part with no enabled versions, or a version
 * body that itself contains `{{>` refuses the expansion; callers must not send
 * on an error. The template renderer itself knows nothing about parts.
 */
import { cache } from "react";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { messagePartVersions, messageParts, messagePresetVariants } from "@/db/schema";

/** `{{> name}}`, optional spaces around the name; name is [A-Za-z][A-Za-z0-9_]*. */
export const PART_TAG = /\{\{\s*>\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;
const PART_TAG_SOURCE = PART_TAG.source;
const NESTED_PART_TAG = /\{\{\s*>/;

export interface PartIndexVersion {
  id: string;
  label: string;
  body: string;
  weight: number;
}

export interface PartIndexEntry {
  id: string;
  name: string;
  versions: PartIndexVersion[];
}

/** Non-archived parts, each with its enabled, non-archived versions. */
export type PartsIndex = Map<string, PartIndexEntry>;

export interface ExpandPartsOk {
  ok: true;
  texts: string[];
  /** partName -> chosen version id (empty object when no parts were referenced). */
  picks: Record<string, string>;
}

export interface ExpandPartsError {
  ok: false;
  errors: string[];
}

export type ExpandPartsResult = ExpandPartsOk | ExpandPartsError;

/** Every part name referenced in `text`, unique, in first-appearance order. */
export function partNamesIn(text: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(PART_TAG_SOURCE, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/** True when `text` contains at least one `{{> part}}` tag. */
export function hasPartTag(text: string): boolean {
  return new RegExp(PART_TAG_SOURCE).test(text);
}

/** Removes `{{> part}}` tags (save-time validation of the rest of the template). */
export function stripPartTags(text: string): string {
  return text.replace(new RegExp(PART_TAG_SOURCE, "g"), "");
}

/** Save-time check: unknown part names referenced by a template text. */
export function validatePartReferences(text: string, knownNames: readonly string[]): string[] {
  const known = new Set(knownNames);
  return partNamesIn(text)
    .filter((name) => !known.has(name))
    .map((name) => `Unknown part "${name}"`);
}

/** One small read of both tables (text columns only), cached per request like getMarkets/feed presets. */
export const loadPartsIndex = cache(async (): Promise<PartsIndex> => {
  const rows = await db
    .select({
      partId: messageParts.id,
      partName: messageParts.name,
      versionId: messagePartVersions.id,
      label: messagePartVersions.label,
      body: messagePartVersions.body,
      weight: messagePartVersions.weight,
    })
    .from(messageParts)
    .leftJoin(
      messagePartVersions,
      and(
        eq(messagePartVersions.partId, messageParts.id),
        eq(messagePartVersions.enabled, true),
        isNull(messagePartVersions.archivedAt)
      )
    )
    .where(isNull(messageParts.archivedAt))
    .orderBy(messageParts.name, messagePartVersions.createdAt, messagePartVersions.id);

  const index: PartsIndex = new Map();
  for (const row of rows) {
    let entry = index.get(row.partName);
    if (!entry) {
      entry = { id: row.partId, name: row.partName, versions: [] };
      index.set(row.partName, entry);
    }
    if (!row.versionId) continue;
    entry.versions.push({
      id: row.versionId,
      label: row.label ?? "",
      body: row.body ?? "",
      weight: Number(row.weight ?? 1),
    });
  }
  return index;
});

/** FNV-1a 32-bit hash. */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic weighted pick: FNV-1a of `${seed}|${part.name}` mapped to
 * [0, 1), then a cumulative walk over the part's enabled versions. Same seed
 * and part = same version, so previews and sends agree.
 */
export function pickPartVersion<T extends { name: string; versions: readonly PartIndexVersion[] }>(
  part: T,
  seed: string
): PartIndexVersion | null {
  const versions = part.versions;
  if (versions.length === 0) return null;
  const total = versions.reduce((sum, version) => sum + Math.max(0, Number(version.weight) || 0), 0);
  if (total <= 0) return versions[0] ?? null;
  const unit = fnv1a32(`${seed}|${part.name}`) / 0x100000000;
  let cursor = unit * total;
  for (const version of versions) {
    const weight = Math.max(0, Number(version.weight) || 0);
    if (cursor < weight) return version;
    cursor -= weight;
  }
  return versions[versions.length - 1] ?? null;
}

/**
 * The one seed every path uses: the recipient's phone (last 10 digits) or
 * email (lowercased) when known, else the agent id, then the preset id.
 * Contact first, because preview and send paths don't always agree on the
 * agent id (a cold send links/creates the agent only as it records) but
 * always text the same number, so the recorded picks match what went out.
 */
export function partSeed(input: {
  agentId?: string | null;
  phone?: string | null;
  presetId: string;
}): string {
  const raw = input.phone?.trim() ?? "";
  let contact = "";
  if (raw.includes("@")) contact = raw.toLowerCase();
  else {
    const digits = raw.replace(/\D/g, "");
    if (digits.length >= 10) contact = digits.slice(-10);
  }
  return `${contact || input.agentId || "anon"}|${input.presetId}`;
}

/** What an empty part substitution can leave behind: doubled spaces, spaces before punctuation/line ends. */
function cleanupEmptySubstitution(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+(?=[.,!?;:]|\r?\n|$)/g, "");
}

/**
 * Replace every `{{> part}}` in all texts with the chosen version's body.
 * One pick per part name across every text (so body, more_messages and an
 * email subject agree). Fails closed on an unknown part, a part with no
 * enabled versions, or a chosen version body that itself contains `{{>`.
 */
export function expandParts(texts: readonly string[], index: PartsIndex, seed: string): ExpandPartsResult {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const name of partNamesIn(text)) {
      if (!seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  if (names.length === 0) return { ok: true, texts: [...texts], picks: {} };

  const errors: string[] = [];
  const picks: Record<string, string> = {};
  const chosen = new Map<string, PartIndexVersion>();
  for (const name of names) {
    const part = index.get(name);
    if (!part) {
      errors.push(`Unknown part "${name}"`);
      continue;
    }
    if (part.versions.length === 0) {
      errors.push(`Part "${name}" has no enabled versions`);
      continue;
    }
    const version = pickPartVersion(part, seed);
    if (!version) {
      errors.push(`Part "${name}" has no enabled versions`);
      continue;
    }
    if (NESTED_PART_TAG.test(version.body)) {
      errors.push(`Part "${name}" version "${version.label}" contains another part tag`);
      continue;
    }
    picks[name] = version.id;
    chosen.set(name, version);
  }
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] };

  const out = texts.map((text) => {
    const re = new RegExp(PART_TAG_SOURCE, "g");
    let result = "";
    let last = 0;
    let emptySubstitution = false;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      result += text.slice(last, match.index);
      const version = chosen.get(match[1]);
      if (version) {
        if (version.body.trim().length === 0) emptySubstitution = true;
        else result += version.body;
      }
      last = re.lastIndex;
    }
    result += text.slice(last);
    return emptySubstitution ? cleanupEmptySubstitution(result) : result;
  });
  return { ok: true, texts: out, picks };
}

/** Normalizes an expansion's picks to the message_sends shape (null when no parts were referenced). */
export function partPicksOrNull(picks: Record<string, string>): Record<string, string> | null {
  return Object.keys(picks).length > 0 ? picks : null;
}

/**
 * DB-backed expansion for preview/send paths: no query at all when none of the
 * texts reference a part, so existing templates behave exactly as before.
 */
export async function expandPartsForSeed(texts: readonly string[], seed: string): Promise<ExpandPartsResult> {
  if (!texts.some(hasPartTag)) return { ok: true, texts: [...texts], picks: {} };
  return expandParts(texts, await loadPartsIndex(), seed);
}

/** Template texts that can carry part tags for a variant. */
export function variantPartTexts(variant: {
  subject?: string | null;
  body: string;
  moreMessages?: readonly string[] | null;
}): string[] {
  return [variant.subject ?? "", variant.body, ...(variant.moreMessages ?? [])];
}

/** Picks for already-known template texts; null when there are no parts (or expansion failed). */
export async function partPicksForTexts(
  texts: readonly string[],
  seed: string
): Promise<Record<string, string> | null> {
  if (!texts.some(hasPartTag)) return null;
  const expanded = await expandPartsForSeed(texts, seed);
  if (!expanded.ok) {
    console.error("partPicksForTexts: part expansion failed", expanded.errors.join("; "));
    return null;
  }
  return partPicksOrNull(expanded.picks);
}

export interface PartPicksInput {
  presetId: string;
  variantId?: string | null;
  agentId?: string | null;
  phone?: string | null;
  /** Template texts already in hand; otherwise the variant row is read. */
  texts?: readonly string[];
}

/**
 * The one-line helper for message_sends inserts: part_picks for the variant
 * (or supplied texts) with the same seed its render used, or null when the
 * template has no parts.
 */
export async function partPicksForMessageSend(input: PartPicksInput): Promise<Record<string, string> | null> {
  let texts = input.texts;
  if (!texts) {
    if (!input.variantId) return null;
    const [variant] = await db
      .select({
        subject: messagePresetVariants.subject,
        body: messagePresetVariants.body,
        moreMessages: messagePresetVariants.moreMessages,
      })
      .from(messagePresetVariants)
      .where(eq(messagePresetVariants.id, input.variantId));
    if (!variant) return null;
    texts = variantPartTexts(variant);
  }
  if (!texts.some(hasPartTag)) return null;
  const seed = partSeed({ agentId: input.agentId, phone: input.phone, presetId: input.presetId });
  return partPicksForTexts(texts, seed);
}
