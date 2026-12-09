/**
 * Merge per-market template variants into one market-null variant per letter.
 *
 * Today a market with variants of its own rotates only those ("Portland A",
 * "Sacramento B", …); every other market rotates the plain variants. This
 * script folds each label's per-market texts into one body (and subject, for
 * email) with `{{#if market == "…"}}…{{else}}…{{/if}}` branches, so there is
 * one template per purpose and the wording differences live inside it. Each
 * variant's `more_messages` (the texts sent after the body) are copied to the
 * merged row unchanged; a letter whose markets disagree on them is left
 * unmerged, since one row cannot send two different lists.
 *
 *   npx tsx --env-file=.env.local scripts/merge-market-variants.mts
 *   npx tsx --env-file=.env.local scripts/merge-market-variants.mts --write
 *
 * Dry run (default) is read-only: it prints the merged bodies, proves with the
 * real engine that OLD (what today's selection sends for each market and
 * letter) and NEW render byte-for-byte identically over every market + null
 * and several real listings per market, and exits 0 only when there are no
 * diffs. `--write` re-checks the same gate, then in ONE transaction inserts
 * the merged rows (market null) and archives the old per-market variants plus
 * the plain base each merged row replaces. Rows are never deleted: message_sends
 * point at them. Archived rows are never touched (Backup Option Portland E /
 * Sacramento E stay archived).
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

import { Pool } from "@neondatabase/serverless";
import { asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../src/db";
import {
  listings,
  markets as marketsTable,
  messagePresetVariants,
  messagePresets,
} from "../src/db/schema";
import {
  DEFAULT_DRIVE,
  MarketIndex,
  UNASSIGNED,
  variantsForMarket,
  type MarketDef,
} from "../src/lib/markets";
import { validateTemplate } from "../src/lib/template";
import { tryRenderMessageBody, tryRenderSubject } from "../src/lib/messageTemplate";

type MarketKey = string | null;

interface PresetRow {
  id: string;
  name: string;
  type: string;
  channel: "sms" | "email";
  enabled: boolean;
  leadSection: string | null;
  aiGenerated: boolean;
  protected: boolean;
}

interface VariantRow {
  id: string;
  presetId: string;
  presetName: string;
  presetChannel: "sms" | "email";
  label: string;
  market: string | null;
  enabled: boolean;
  weight: number;
  subject: string | null;
  body: string;
  /** The texts after `body`, each its own message (unrendered); see lib/template/messages.ts. */
  moreMessages: string[];
  inlinePhotos: unknown;
  createdAt: Date;
  archivedAt: Date | null;
  sends: number;
}

interface SampleContext {
  label: string;
  market: MarketKey;
  agentName: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  brokerName: string | null;
}

interface LetterPlan {
  preset: PresetRow;
  letter: string;
  /** Every live (non-archived) variant of this letter — what gets archived. */
  sources: VariantRow[];
  /** The plain variant this letter's `{{else}}` branch reproduces. */
  base: VariantRow;
  enabledSources: VariantRow[];
  marketSources: VariantRow[];
  oldByMarket: Map<MarketKey, VariantRow>;
  mergedBody: string;
  mergedSubject: string | null;
  weight: number;
  /** Old share of this letter in each market's rotation (key null = plain). */
  oldShare: Map<MarketKey, number>;
  /** The texts after the body, shared by every source (a merged row sends them unchanged). */
  moreMessages: string[];
  inlinePhotos: unknown;
}

interface PresetPlan {
  preset: PresetRow;
  plans: LetterPlan[];
  notes: string[];
}

const SAMPLE_PORTFOLIO = "https://lukashahn.media/p/variant-merge-sample";
const SAMPLE_AGENT = "Sarah Nantucket";
const SAMPLE_ADDRESS = "827 N Nantucket Ave";
const SAMPLE_BROKER = "Keller Williams Realty LLC";

function marketLabel(key: MarketKey): string {
  return key === null ? "(none)" : key;
}

/** "Portland A" / "Central Coast A" / plain "A" → "A". */
function letterOf(v: VariantRow, mk: MarketIndex): string {
  const label = v.label.trim();
  if (!v.market) return label;
  const prefixes = [mk.label(v.market), v.market, v.market.replaceAll("_", " ")]
    .map((p) => p.trim())
    .filter(Boolean);
  for (const prefix of prefixes) {
    if (label.toLowerCase().startsWith(`${prefix.toLowerCase()} `)) {
      return label.slice(prefix.length + 1).trim();
    }
  }
  const suffix = /^(.*\S)\s+([A-Za-z0-9]{1,3})$/.exec(label);
  return (suffix ? suffix[2] : label).trim();
}

function setEqual(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

function percent(share: number): string {
  return `${(share * 100).toFixed(share * 100 === Math.round(share * 100) ? 0 : 1)}%`;
}

function escapeForDiff(text: string, max = 240): string {
  const flat = text.replaceAll("\n", "\\n");
  return JSON.stringify(flat.length > max ? `${flat.slice(0, max)}…` : flat);
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => pad + line)
    .join("\n");
}

function commonPrefix(values: string[]): number {
  const shortest = Math.min(...values.map((v) => v.length));
  let i = 0;
  while (i < shortest && values.every((v) => v[i] === values[0][i])) i++;
  return i;
}

function commonSuffix(values: string[], prefix: number): number {
  const shortest = Math.min(...values.map((v) => v.length));
  let i = 0;
  while (i < shortest - prefix && values.every((v) => v[v.length - 1 - i] === values[0][values[0].length - 1 - i])) i++;
  return i;
}

/**
 * The longest string every text contains. Several separate differences (Bad
 * Photos' "some" and its closing sentence, Samples' two prices and its phone)
 * are split at the long shared middle between them, so each branch covers
 * only the words that actually differ instead of everything in between.
 */
function longestCommonSubstring(values: string[]): string {
  const shortest = values.reduce((a, b) => (a.length <= b.length ? a : b));
  const others = values.filter((v) => v !== shortest);
  const has = (length: number): boolean => {
    for (let i = 0; i + length <= shortest.length; i++) {
      const part = shortest.slice(i, i + length);
      if (others.every((v) => v.includes(part))) return true;
    }
    return false;
  };
  let low = 0;
  let high = shortest.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (has(mid)) low = mid;
    else high = mid - 1;
  }
  if (low === 0) return "";
  for (let i = 0; i + low <= shortest.length; i++) {
    const part = shortest.slice(i, i + low);
    if (others.every((v) => v.includes(part))) return part;
  }
  return "";
}

/** Split at the first occurrence of `anchor`, with boundaries that never cut a {{tag}}. */
function splitAtAnchor(values: string[], anchor: string): { heads: number[]; tails: number[] } | null {
  const heads: number[] = [];
  const tails: number[] = [];
  for (const value of values) {
    const index = value.indexOf(anchor);
    if (index < 0) return null;
    const tail = index + anchor.length;
    if (cutsInsideTag(value, index) || cutsInsideTag(value, tail)) return null;
    heads.push(index);
    tails.push(tail);
  }
  return { heads, tails };
}

/** Would cutting `text` at `index` leave an unclosed `{{` on one side? */
function cutsInsideTag(text: string, index: number): boolean {
  const before = text.slice(0, index);
  return before.lastIndexOf("{{") > before.lastIndexOf("}}");
}

function marketCondition(keys: string[]): string {
  if (keys.length === 1) return `market == ${JSON.stringify(keys[0])}`;
  return `market in [${keys.map((k) => JSON.stringify(k)).join(", ")}]`;
}

/**
 * One conditional choosing the per-market middle. `texts` includes null (the
 * else branch), so the base wording is reproduced exactly; markets whose text
 * equals the base need no branch.
 */
function conditional(texts: Map<MarketKey, string>): string {
  const base = texts.get(null);
  if (base === undefined) throw new Error("merge needs the plain (null-market) text as the else branch");
  const groups = new Map<string, string[]>();
  for (const [key, text] of texts) {
    if (key === null || text === base) continue;
    const group = groups.get(text);
    if (group) group.push(key);
    else groups.set(text, [key]);
  }
  if (groups.size === 0) return base;
  const parts = [...groups.entries()];
  let out = "";
  parts.forEach(([text, keys], index) => {
    out += index === 0 ? `{{#if ${marketCondition(keys)}}}` : `{{else if ${marketCondition(keys)}}}`;
    out += text;
  });
  return `${out}{{else}}${base}{{/if}}`;
}

/**
 * Split at a line boundary when all texts have the same shape (the Samples
 * email's price line and phone line), then at the longest shared piece between
 * differences (Bad Photos' two edits), and finally at the longest shared
 * prefix/suffix (Backup Option's "some"/"!"); a cut that would land inside a
 * `{{variable}}` falls back to one whole-text branch.
 */
function mergeTexts(texts: Map<MarketKey, string>): string {
  const values = [...texts.values()];
  if (new Set(values).size === 1) return values[0];

  const lines = values.map((v) => v.split("\n"));
  if (lines[0].length > 1 && lines.every((l) => l.length === lines[0].length)) {
    const keys = [...texts.keys()];
    return Array.from({ length: lines[0].length }, (_, i) =>
      mergeTexts(new Map(keys.map((key, j) => [key, lines[j][i]])))
    ).join("\n");
  }

  const anchor = longestCommonSubstring(values);
  if (anchor.length >= 8) {
    const split = splitAtAnchor(values, anchor);
    if (split) {
      const keys = [...texts.keys()];
      const heads = new Map<MarketKey, string>();
      const tails = new Map<MarketKey, string>();
      keys.forEach((key, i) => {
        const value = values[i];
        heads.set(key, value.slice(0, split.heads[i]));
        tails.set(key, value.slice(split.tails[i]));
      });
      return `${mergeTexts(heads)}${anchor}${mergeTexts(tails)}`;
    }
  }

  const prefix = commonPrefix(values);
  const suffix = commonSuffix(values, prefix);
  // A one-character shared edge ("(" before each phone number) makes a
  // branch that splits a word or a number; branch the whole line instead.
  if (prefix <= 2 && suffix <= 2) return conditional(texts);
  if (values.some((v) => cutsInsideTag(v, prefix) || cutsInsideTag(v, v.length - suffix))) {
    return conditional(texts);
  }
  const middles = new Map<MarketKey, string>();
  for (const [key, text] of texts) {
    middles.set(key, text.slice(prefix, text.length - suffix));
  }
  const head = values[0].slice(0, prefix);
  const tail = suffix > 0 ? values[0].slice(values[0].length - suffix) : "";
  return `${head}${conditional(middles)}${tail}`;
}

function mergePerMarket(
  enabledSources: VariantRow[],
  base: VariantRow,
  markets: string[],
  mk: MarketIndex,
  field: "body" | "subject"
): string {
  const texts = new Map<MarketKey, string>();
  for (const market of markets) {
    const source = enabledSources.find((v) => v.market === market);
    if (source) texts.set(market, (field === "body" ? source.body : source.subject) ?? "");
  }
  texts.set(null, (field === "body" ? base.body : base.subject) ?? "");
  return mergeTexts(texts);
}

function marketMix(
  presetVariants: VariantRow[],
  key: MarketKey,
  mk: MarketIndex
): Map<string, number> | null {
  const pool = variantsForMarket(presetVariants, key);
  if (pool.length === 0) return null;
  const total = pool.reduce((sum, v) => sum + v.weight, 0);
  if (total <= 0) return null;
  const mix = new Map<string, number>();
  for (const variant of pool) {
    const letter = letterOf(variant, mk);
    mix.set(letter, (mix.get(letter) ?? 0) + variant.weight / total);
  }
  return mix;
}

/** A city that belongs to this market, for the synthetic per-market render. */
function cityForMarket(def: MarketDef | null, preferred: string[]): string | null {
  if (!def) return null;
  const candidates = [
    ...preferred,
    def.base?.name?.toLowerCase(),
    ...Object.keys(def.townPhrases ?? {}),
    ...Object.keys(def.cities ?? {}),
  ].filter((x): x is string => !!x);
  return candidates[0] ?? null;
}

const PREFERRED_CITIES: Record<string, string[]> = {
  local: ["roseburg", "sutherlin", "winston"],
  regional: ["eugene", "salem", "medford"],
  portland: ["portland", "beaverton", "hillsboro"],
  central_coast: ["lincoln city", "newport", "coos bay"],
  sacramento: ["sacramento", "roseville", "elk grove"],
};

function cityCandidates(def: MarketDef, key: string): string[] {
  const all = new Set<string>([
    ...(PREFERRED_CITIES[key] ?? []),
    ...Object.keys(def.townPhrases ?? {}),
    ...Object.keys(def.cities ?? {}),
    ...(def.subRegions ?? []).flatMap((s) => s.towns ?? []),
  ]);
  return [...all];
}

async function realListingsForMarket(
  key: string,
  def: MarketDef,
  mk: MarketIndex
): Promise<{ label: string; market: string; agentName: string | null; address: string | null; city: string | null; state: string | null; brokerName: string | null }[]> {
  const cities = cityCandidates(def, key).slice(0, 100);
  if (cities.length === 0) return [];
  const cityList = sql.join(cities.map((city) => sql`${city}`), sql`, `);
  const result = await db.execute(sql`
    select id, address, city, state, agent_name as "agentName", broker_name as "brokerName"
    from listings
    where agent_name is not null and lower(city) in (${cityList})
    order by found_at desc
    limit 20
  `);
  const rows = result.rows as {
    id: string;
    address: string | null;
    city: string | null;
    state: string | null;
    agentName: string | null;
    brokerName: string | null;
  }[];
  return rows
    .filter((row) => mk.marketFor({ city: row.city, state: row.state }) === key)
    .slice(0, 3)
    .map((row) => ({
      label: `real ${key} ${row.city ?? "?"} ${row.id.slice(0, 8)}`,
      market: key,
      agentName: row.agentName,
      address: row.address,
      city: row.city,
      state: row.state,
      brokerName: row.brokerName,
    }));
}

async function main() {
  const write = process.argv.includes("--write");
  const startedAt = new Date();

  // ------------------------------------------------------------------ reads
  const presets = (await db
    .select({
      id: messagePresets.id,
      name: messagePresets.name,
      type: messagePresets.type,
      channel: messagePresets.channel,
      enabled: messagePresets.enabled,
      leadSection: messagePresets.leadSection,
      aiGenerated: messagePresets.aiGenerated,
      protected: messagePresets.protected,
      archivedAt: messagePresets.archivedAt,
    })
    .from(messagePresets)
    .where(isNull(messagePresets.archivedAt))
    .orderBy(asc(messagePresets.name))) as (PresetRow & { archivedAt: Date | null })[];

  const presetById = new Map(presets.map((p) => [p.id, p]));

  const allVariants = (await db
    .select({
      id: messagePresetVariants.id,
      presetId: messagePresetVariants.presetId,
      label: messagePresetVariants.label,
      market: messagePresetVariants.market,
      enabled: messagePresetVariants.enabled,
      weight: messagePresetVariants.weight,
      subject: messagePresetVariants.subject,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      inlinePhotos: messagePresetVariants.inlinePhotos,
      createdAt: messagePresetVariants.createdAt,
      archivedAt: messagePresetVariants.archivedAt,
      sends: sql<number>`(select count(*)::int from message_sends s where s.variant_id = message_preset_variants.id)`,
    })
    .from(messagePresetVariants)
    .orderBy(asc(messagePresetVariants.createdAt))) as Omit<VariantRow, "presetName" | "presetChannel">[];

  const variants: VariantRow[] = allVariants
    .filter((v) => presetById.has(v.presetId))
    .map((v) => {
      const preset = presetById.get(v.presetId)!;
      return { ...v, presetName: preset.name, presetChannel: preset.channel, sends: Number(v.sends) };
    });

  const marketRows = await db.select().from(marketsTable).orderBy(asc(marketsTable.sortOrder));
  // Attachment metadata only (never bytes): a market-tagged sheet is chosen by
  // variant.market today, and merged variants all have market null. Warn if
  // any preset in scope would lose that selection.
  const marketAttachmentRows = (
    await db.execute(sql`
      select p.id as "presetId", p.name, a->>'filename' as filename, a->>'market' as market
      from message_presets p
      cross join lateral jsonb_array_elements(coalesce(p.attachments, '[]'::jsonb)) a
      where p.archived_at is null and a->>'market' is not null
    `)
  ).rows as { presetId: string; name: string; filename: string; market: string }[];
  const defs = marketRows.map(
    (row, index) =>
      ({
        key: row.key,
        label: row.label,
        kind: row.kind,
        status: row.status,
        sortOrder: row.sortOrder ?? index,
        state: row.state,
        states: row.states ?? [],
        timeZone: row.timeZone,
        base: row.base ?? null,
        cities: row.cities ?? {},
        pointArea: row.pointArea ?? null,
        areaCodes: row.areaCodes ?? [],
        drive: row.drive ?? DEFAULT_DRIVE,
        areaPhrase: row.areaPhrase,
        townPhrases: row.townPhrases ?? {},
        portfolioArea: row.portfolioArea,
        pageLocation: row.pageLocation,
        vcard: row.vcardCity ? { city: row.vcardCity, note: row.vcardNote ?? "" } : null,
        jobsPerWeek: row.jobsPerWeek,
        prices: row.prices ?? {},
        pricingTemplate: row.pricingTemplate ?? "standard",
        templatePrices: {},
        phone: row.phone,
        websitePhone: row.websitePhone,
        areaSlug: row.areaSlug,
        areaPage: row.areaPage ?? null,
        portfolio: row.portfolio ?? {},
        outreach: row.outreach ?? {},
        subRegions: row.subRegions ?? [],
        listingsStreetOnly: row.listingsStreetOnly ?? false,
        testimonialNameOnly: row.testimonialNameOnly ?? false,
        launchedAt: row.launchedAt?.toISOString() ?? null,
        killedAt: row.killedAt?.toISOString() ?? null,
        notes: row.notes,
        shooters: [],
      }) as unknown as MarketDef
  );
  const mk = new MarketIndex(defs);
  const marketKeys = mk.all.map((m) => m.key);
  const allKeys: MarketKey[] = [...marketKeys, null, UNASSIGNED];

  const liveByPreset = new Map<string, VariantRow[]>();
  for (const variant of variants) {
    if (variant.archivedAt) continue;
    const list = liveByPreset.get(variant.presetId);
    if (list) list.push(variant);
    else liveByPreset.set(variant.presetId, [variant]);
  }

  const archivedMarketVariants = variants.filter((v) => v.archivedAt && v.market != null);
  // Presets that are archived themselves are out of scope; name them so the
  // report is explicit about what was skipped (Response to Text Message, Send
  // pricing sheet, … as of this run).
  const archivedPresetRows = (
    await db.execute(sql`
      select distinct p.name, p.channel
      from message_presets p
      join message_preset_variants v on v.preset_id = p.id
      where p.archived_at is not null and v.market is not null and v.archived_at is null
      order by p.name
    `)
  ).rows as { name: string; channel: "sms" | "email" }[];

  console.log(`=== Variant merge — ${write ? "WRITE" : "DRY RUN (no writes)"} ===`);
  console.log(`Markets: ${marketKeys.join(", ")} (+ null, + ${UNASSIGNED} as an extra test key)`);
  console.log(
    `Non-archived presets: ${presets.length}; archived variants left untouched: ${
      variants.filter((v) => v.archivedAt).length
    } (${archivedMarketVariants.length} market-specific shown)`
  );
  for (const v of archivedMarketVariants) {
    console.log(`  archived: ${v.presetName} "${v.label}" [${marketLabel(v.market)}] ${v.id}`);
  }
  if (archivedPresetRows.length > 0) {
    console.log(
      `Skipped archived preset${archivedPresetRows.length === 1 ? "" : "s"} with market variants: ${archivedPresetRows
        .map((p) => `${p.name} (${p.channel})`)
        .join(", ")}`
    );
  }

  const notes: string[] = [];
  const problems: string[] = [];
  const presetPlans: PresetPlan[] = [];

  // ------------------------------------------------------- build the plans
  for (const preset of presets) {
    const presetVariants = liveByPreset.get(preset.id) ?? [];
    if (presetVariants.length === 0) continue;
    if (!presetVariants.some((v) => v.market !== null)) continue;

    const enabledPresetVariants = presetVariants.filter((v) => v.enabled);
    const byLetter = new Map<string, VariantRow[]>();
    for (const variant of presetVariants) {
      const letter = letterOf(variant, mk);
      const list = byLetter.get(letter);
      if (list) list.push(variant);
      else byLetter.set(letter, [variant]);
    }

    const plans: LetterPlan[] = [];
    const presetNotes: string[] = [];
    if (presetVariants.some((v) => v.moreMessages.some((message) => message.includes("{{variant")))) {
      presetNotes.push(
        'a variant\'s more_messages use {{variant}}; merged labels become "A"/"B"/… instead of "Portland A", so their rendered text would change. Review before --write.'
      );
    }
    for (const [letter, sources] of [...byLetter.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const enabledSources = sources.filter((v) => v.enabled);
      if (enabledSources.length === 0) {
        presetNotes.push(`letter ${letter}: only disabled variants — left alone`);
        continue;
      }
      const base = enabledSources.find((v) => v.market === null);
      if (!base) {
        problems.push(
          `${preset.name} / ${letter}: no plain (null-market) variant, so there is no safe {{else}} branch. ` +
            `Today a market without its own variant never gets this letter; merging it would add it. Left unmerged.`
        );
        continue;
      }
      const marketSources = enabledSources.filter((v) => v.market !== null);
      const unknown = marketSources.find((v) => !marketKeys.includes(v.market as string));
      if (unknown) {
        problems.push(`${preset.name} / ${letter}: variant "${unknown.label}" has market "${unknown.market}" not in the markets table. Left unmerged.`);
        continue;
      }
      const duplicated = marketKeys.filter(
        (key) => enabledSources.filter((v) => v.market === key).length > 1
      );
      if (duplicated.length > 0) {
        problems.push(`${preset.name} / ${letter}: ${duplicated.join(", ")} has more than one enabled variant of this letter. Left unmerged.`);
        continue;
      }
      const extras = new Set(enabledSources.map((v) => JSON.stringify(v.moreMessages)));
      if (extras.size > 1) {
        problems.push(
          `${preset.name} / ${letter}: more_messages differs by market; one merged row cannot reproduce it. Left unmerged.`
        );
        continue;
      }
      const inlinePhotos = new Set(enabledSources.map((v) => JSON.stringify(v.inlinePhotos ?? null)));
      if (inlinePhotos.size > 1) {
        problems.push(`${preset.name} / ${letter}: inline_photos differs by market; one merged row cannot reproduce it. Left unmerged.`);
        continue;
      }

      const mergedBody = mergePerMarket(enabledSources, base, marketKeys, mk, "body");
      const mergedSubjectRaw = preset.channel === "email" ? mergePerMarket(enabledSources, base, marketKeys, mk, "subject") : null;
      const mergedSubject = mergedSubjectRaw && mergedSubjectRaw.trim() !== "" ? mergedSubjectRaw : null;

      const invalid = validateTemplate(mergedBody, { marketKeys: mk.keys });
      if (preset.channel === "email" && mergedSubject) invalid.push(...validateTemplate(mergedSubject, { marketKeys: mk.keys }));
      if (invalid.length > 0) {
        problems.push(`${preset.name} / ${letter}: merged template does not validate: ${invalid.join("; ")}. Left unmerged.`);
        continue;
      }

      const oldByMarket = new Map<MarketKey, VariantRow>();
      for (const key of allKeys) {
        const pool = variantsForMarket(enabledPresetVariants, key);
        const old = pool.find((v) => letterOf(v, mk) === letter);
        if (old) oldByMarket.set(key, old);
      }

      const shares: { key: MarketKey; share: number }[] = [];
      for (const key of [...marketKeys, null, UNASSIGNED]) {
        const mix = marketMix(enabledPresetVariants, key, mk);
        const share = mix?.get(letter);
        if (share !== undefined) shares.push({ key, share });
      }
      const distinctShares = [...new Set(shares.map((s) => s.share.toFixed(9)))];
      const weight =
        distinctShares.length === 1
          ? Number(distinctShares[0])
          : Number((shares.reduce((sum, s) => sum + s.share, 0) / shares.length).toFixed(9));
      if (!(weight > 0)) {
        problems.push(`${preset.name} / ${letter}: proposed weight is ${weight}. Left unmerged.`);
        continue;
      }
      if (distinctShares.length > 1) {
        presetNotes.push(
          `letter ${letter}: markets do not agree on today's share (${shares
            .map((s) => `${marketLabel(s.key)} ${percent(s.share)}`)
            .join(", ")}); proposed the average ${weight}.`
        );
      }

      plans.push({
        preset,
        letter,
        sources,
        base,
        enabledSources,
        marketSources,
        oldByMarket,
        mergedBody,
        mergedSubject,
        weight,
        oldShare: new Map(shares.map((s) => [s.key, s.share])),
        moreMessages: [...enabledSources[0].moreMessages],
        inlinePhotos: enabledSources[0].inlinePhotos ?? null,
      });
    }

    if (plans.length > 0) presetPlans.push({ preset, plans, notes: presetNotes });
  }

  // ------------------------------------------------------------- plan print
  if (presetPlans.length > 0) {
    console.log(
      `\nPresets with market-specific variants: ${presetPlans.length} (${presetPlans
        .map((p) => p.preset.name)
        .join(", ")})`
    );
  }
  for (const { preset } of presetPlans) {
    const tagged = marketAttachmentRows.filter((a) => a.presetId === preset.id);
    if (tagged.length > 0) {
      notes.push(
        `${preset.name}: has ${tagged.length} market-tagged attachment(s) (${tagged
          .map((a) => `${a.filename} [${a.market}]`)
          .join(", ")}). Merged variants have market null, so variant.market no longer selects them; check attachments after --write.`
      );
    }
  }

  for (const { preset, plans, notes: presetNotes } of presetPlans) {
    console.log(`\n${preset.name} (${preset.type}, ${preset.channel}) — ${plans.length} merged letter${plans.length === 1 ? "" : "s"}`);
    for (const plan of plans) {
      const sourceList = plan.enabledSources
        .map((v) => `${v.label}=${v.id} [${marketLabel(v.market)}]${v.enabled ? "" : " off"} (${v.sends} sends)`)
        .join(" · ");
      const branchMarkets = plan.marketSources.map((v) => marketLabel(v.market)).join(", ");
      console.log(`  ${plan.letter}  weight ${plan.weight}  old sources: ${sourceList}`);
      console.log(`     branches: ${branchMarkets || "(none — all markets use the plain wording)"} ; else: plain "${plan.base.label}"`);
      if (plan.mergedSubject !== null) console.log(`     subject: ${JSON.stringify(plan.mergedSubject)}`);
      console.log(indent(plan.mergedBody, 7));
      if (plan.moreMessages.length > 0) {
        console.log(`     extra texts (unchanged): ${JSON.stringify(plan.moreMessages)}`);
      }
    }
    for (const note of presetNotes) console.log(`  note: ${note}`);
  }

  // ------------------------------------------------------ equivalence gate
  const contexts: SampleContext[] = [];
  for (const key of marketKeys) {
    const def = mk.get(key);
    contexts.push({
      label: `synthetic ${key}`,
      market: key,
      agentName: SAMPLE_AGENT,
      address: SAMPLE_ADDRESS,
      city: cityForMarket(def, PREFERRED_CITIES[key] ?? []),
      state: def?.state ?? null,
      brokerName: SAMPLE_BROKER,
    });
    // Agent-only send (queue/MCP with no listing): no street, but the agent's
    // market still supplies {{area}}/prices. Covered separately because
    // {{street}} falls to its default there.
    contexts.push({
      label: `synthetic agent ${key}`,
      market: key,
      agentName: SAMPLE_AGENT,
      address: null,
      city: cityForMarket(def, PREFERRED_CITIES[key] ?? []),
      state: def?.state ?? null,
      brokerName: SAMPLE_BROKER,
    });
  }
  contexts.push({
    label: "synthetic null market",
    market: null,
    agentName: SAMPLE_AGENT,
    address: null,
    city: null,
    state: null,
    brokerName: SAMPLE_BROKER,
  });
  contexts.push({
    label: `synthetic ${UNASSIGNED} (Boise, ID)`,
    market: UNASSIGNED,
    agentName: SAMPLE_AGENT,
    address: SAMPLE_ADDRESS,
    city: "Boise",
    state: "ID",
    brokerName: SAMPLE_BROKER,
  });

  for (const key of marketKeys) {
    const def = mk.get(key);
    if (!def) continue;
    const real = await realListingsForMarket(key, def, mk);
    if (real.length === 0) notes.push(`No real listings found for ${key}; it was covered by the synthetic context only.`);
    contexts.push(...real);
  }

  const diffs: string[] = [];
  let bodyChecks = 0;
  let subjectChecks = 0;

  for (const { preset, plans } of presetPlans) {
    const extrasFor = (ctx: SampleContext, label: string) => ({
      markets: mk,
      marketKey: ctx.market,
      listingState: ctx.state,
      variant: label,
      channel: preset.channel,
      portfolioLink: SAMPLE_PORTFOLIO,
      office: ctx.brokerName,
    });

    // Letters each market can receive must not change.
    const mergedLetters = new Set(plans.map((p) => p.letter));
    for (const key of [...marketKeys, null, UNASSIGNED]) {
      const oldPool = variantsForMarket(
        (liveByPreset.get(preset.id) ?? []).filter((v) => v.enabled),
        key
      );
      const oldLetters = new Set(oldPool.map((v) => letterOf(v, mk)));
      if (!setEqual(oldLetters, mergedLetters)) {
        diffs.push(
          `${preset.name} [${marketLabel(key)}] letters OLD {${[...oldLetters].sort().join(",")}} != NEW {${[...mergedLetters].sort().join(",")}}`
        );
      }
    }

    for (const plan of plans) {
      for (const ctx of contexts) {
        const old = plan.oldByMarket.get(ctx.market);
        if (!old) continue; // the letters-set check above already reports this market.
        const oldBody = tryRenderMessageBody(old.body, ctx.agentName, ctx.address, ctx.city, null, null, extrasFor(ctx, old.label));
        const newBody = tryRenderMessageBody(plan.mergedBody, ctx.agentName, ctx.address, ctx.city, null, null, extrasFor(ctx, plan.letter));
        bodyChecks++;
        const oldText = "text" in oldBody ? oldBody.text : `ERROR: ${oldBody.error}`;
        const newText = "text" in newBody ? newBody.text : `ERROR: ${newBody.error}`;
        if (oldText !== newText) {
          diffs.push(
            `${preset.name} / ${plan.letter} [${marketLabel(ctx.market)}] ${ctx.label} body: OLD(${old.label}) ${escapeForDiff(oldText)} != NEW ${escapeForDiff(newText)}`
          );
        }

        if (preset.channel === "email") {
          const oldSubject = tryRenderSubject(old.subject ?? "", ctx.agentName, extrasFor(ctx, old.label));
          const newSubject = tryRenderSubject(plan.mergedSubject ?? "", ctx.agentName, extrasFor(ctx, plan.letter));
          subjectChecks++;
          const oldText2 = "text" in oldSubject ? oldSubject.text : `ERROR: ${oldSubject.error}`;
          const newText2 = "text" in newSubject ? newSubject.text : `ERROR: ${newSubject.error}`;
          if (oldText2 !== newText2) {
            diffs.push(
              `${preset.name} / ${plan.letter} [${marketLabel(ctx.market)}] ${ctx.label} subject: OLD ${escapeForDiff(oldText2)} != NEW ${escapeForDiff(newText2)}`
            );
          }
        }
      }
    }
  }

  console.log("\n=== Equivalence gate ===");
  console.log(`Contexts: ${contexts.length} = listing + agent-only synthetic per market (${marketKeys.length}×2) + null + ${UNASSIGNED} + real listings:`);
  for (const key of marketKeys) {
    const real = contexts.filter((c) => c.market === key && c.label.startsWith("real "));
    console.log(`  ${key}: ${real.length} real (${real.map((c) => c.label.replace(/^real \S+ /, "")).join(", ") || "none"})`);
  }
  console.log(`Renders compared: ${bodyChecks} bodies + ${subjectChecks} subjects`);

  if (problems.length > 0) {
    console.log("\nProblems (not merged; the gate below decides):");
    for (const problem of problems) console.log(`  ! ${problem}`);
  }
  if (notes.length > 0) {
    console.log("\nNotes:");
    for (const note of notes) console.log(`  - ${note}`);
  }

  if (diffs.length > 0) {
    console.log(`\nDIFF (${diffs.length}):`);
    for (const diff of diffs) console.log(`  ${diff}`);
    console.log("\nDRY RUN FAILED — nothing written.");
    process.exitCode = 1;
    return;
  }

  if (presetPlans.length === 0) {
    console.log("\nNothing to merge: no live preset has market-specific variants.");
    return;
  }

  console.log(`\nOK: OLD and NEW are identical for every market and every real sample (${bodyChecks} body renders, ${subjectChecks} subject renders).`);

  // Letter sets, per preset.
  console.log("\nLetters each market can receive (OLD -> NEW):");
  for (const { preset, plans } of presetPlans) {
    const mergedLetters = [...new Set(plans.map((p) => p.letter))].sort();
    console.log(`  ${preset.name}:`);
    for (const key of [...marketKeys, null, UNASSIGNED]) {
      const oldPool = variantsForMarket(
        (liveByPreset.get(preset.id) ?? []).filter((v) => v.enabled),
        key
      );
      const oldLetters = [...new Set(oldPool.map((v) => letterOf(v, mk)))].sort();
      console.log(`    ${marketLabel(key)}: {${oldLetters.join(",")}} -> {${mergedLetters.join(",")}}  same`);
    }
  }

  // Rotation.
  console.log("\nRotation weights:");
  for (const { preset, plans, notes: presetNotes } of presetPlans) {
    const allSame = plans.every((plan) => {
      const values = new Set([...plan.oldShare.values()].map((s) => s.toFixed(9)));
      return values.size === 1;
    });
    const summary = plans.map((p) => `${p.letter} ${percent(p.weight)}`).join(" · ");
    console.log(`  ${preset.name}: ${summary}`);
    if (allSame) {
      console.log("    every market's old letter mix matches these weights exactly; after the merge the mix is preserved, but the variants now rotate in one group per template instead of one per market.");
    } else {
      console.log("    today's markets do not agree on one letter mix; after the merge they share one global mix:");
      for (const key of [...marketKeys, null, UNASSIGNED]) {
        const old = plans
          .map((p) => `${p.letter} ${percent(p.oldShare.get(key) ?? 0)}`)
          .join(" · ");
        const drift = plans
          .map((p) => `${p.letter} ${((p.oldShare.get(key) ?? 0) - p.weight) * 100 >= 0 ? "+" : ""}${(((p.oldShare.get(key) ?? 0) - p.weight) * 100).toFixed(1)}pp`)
          .join(" · ");
        console.log(`      ${marketLabel(key)} old: ${old} -> new: ${summary} (drift ${drift})`);
      }
    }
    for (const note of presetNotes) console.log(`    note: ${note}`);
  }

  const insertCount = presetPlans.reduce((sum, p) => sum + p.plans.length, 0);
  const archiveCount = presetPlans.reduce((sum, p) => sum + p.plans.reduce((n, plan) => n + plan.sources.length, 0), 0);
  console.log(`\nPlan: insert ${insertCount} merged variants (market null), archive ${archiveCount} old source variants (per-market rows + the plain base each merged row replaces), in one transaction.`);
  console.log("Archived variants are left exactly as they are; message_sends still point at every old row.");

  if (!write) {
    console.log("\nDRY RUN OK — nothing written (read-only). Re-run with --write to apply.");
    return;
  }

  // ------------------------------------------------------------- write path
  console.log("\n=== Applying (--write) — one transaction ===");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  const inserted: { preset: string; letter: string; id: string }[] = [];
  const archived: { preset: string; label: string; market: MarketKey; id: string }[] = [];
  try {
    await client.query("begin");
    for (const { preset, plans } of presetPlans) {
      for (const plan of plans) {
        const result = await client.query<{ id: string }>(
          `insert into message_preset_variants
             (preset_id, label, subject, body, enabled, market, more_messages, weight, inline_photos)
           values ($1, $2, $3, $4, true, null, $5::text[], $6, $7::jsonb)
           returning id`,
          [
            preset.id,
            plan.letter,
            plan.mergedSubject,
            plan.mergedBody,
            plan.moreMessages,
            plan.weight,
            plan.inlinePhotos === null ? null : JSON.stringify(plan.inlinePhotos),
          ]
        );
        inserted.push({ preset: preset.name, letter: plan.letter, id: result.rows[0].id });

        const ids = plan.sources.map((v) => v.id);
        await client.query(
          `update message_preset_variants
              set archived_at = now(), enabled = false
            where id = any($1::uuid[])
              and archived_at is null`,
          [ids]
        );
        for (const source of plan.sources) {
          archived.push({ preset: preset.name, label: source.label, market: source.market, id: source.id });
        }
      }
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }

  console.log(`Inserted ${inserted.length} merged variants:`);
  for (const row of inserted) console.log(`  ${row.preset} "${row.letter}" ${row.id}`);
  console.log(`Archived ${archived.length} old variants:`);
  for (const row of archived) console.log(`  ${row.preset} "${row.label}" [${marketLabel(row.market)}] ${row.id}`);
  console.log(`\nWROTE in one transaction (started ${startedAt.toISOString()}).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
