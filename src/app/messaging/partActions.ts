"use server";

import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import {
  messagePartVersions,
  messageParts,
  messagePresetVariants,
  messagePresets,
  messageSends,
  type MessageChannel,
} from "@/db/schema";
import { getMarkets } from "@/lib/marketsData";
import type { Market } from "@/lib/markets";
import {
  tryRenderMessageBody,
  tryRenderSubject,
  PORTFOLIO_LINK_PLACEHOLDER,
  type MessageRenderExtras,
} from "@/lib/messageTemplate";
import { validateTemplate } from "@/lib/template";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import { expandParts, loadPartsIndex, partNamesIn } from "@/lib/template/parts";

const PART_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const PREVIEW_AGENT = "Sarah Nantucket";
const PREVIEW_ADDRESS = "827 Nantucket Ave";
const PREVIEW_CITY = "Eugene";
const PREVIEW_PORTFOLIO_LINK = "https://lukashahn.media/portfolio/abc123";

// ── Types (the Messaging page's Parts section builds on these) ───────────────

export interface PartVersionStats {
  sends: number;
  replied: number;
  /** replied / sends, 0–1 (0 when there are no sends). */
  replyRate: number;
  booked: number;
}

export interface PartVersionWithStats {
  id: string;
  partId: string;
  label: string;
  body: string;
  enabled: boolean;
  weight: number;
  archived: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  stats: PartVersionStats;
}

export interface PartWithStats {
  id: string;
  name: string;
  description: string | null;
  archived: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  versions: PartVersionWithStats[];
}

export interface PreviewPartPick {
  name: string;
  versionId: string;
  /** The chosen version's label. */
  label: string;
  /** The chosen version's body (template text, before variable rendering). */
  body: string;
}

export interface PreviewVariantWithPartsOk {
  ok: true;
  variantId: string;
  presetId: string;
  label: string;
  channel: MessageChannel;
  /** The seed used for this preview (random when none was passed in). */
  seed: string;
  subject: string | null;
  /** Rendered messages: texts split like a send (links their own bubble), or the email body. */
  messages: string[];
  /** messages joined by a blank line. */
  text: string;
  picks: PreviewPartPick[];
}

export type PreviewVariantWithPartsResult =
  | PreviewVariantWithPartsOk
  | { ok: false; errors: string[] };

export interface PreviewDraftInput {
  channel: MessageChannel;
  subject?: string | null;
  body: string;
  moreMessages?: string[];
  seed?: string;
  market?: string;
}

export interface PreviewDraftResult {
  ok: boolean;
  errors?: string[];
  seed: string;
  subject: string | null;
  messages: string[];
  picks: PreviewPartPick[];
}

export interface PartMutationResult {
  error: string | null;
}
export interface PartCreateResult extends PartMutationResult {
  id?: string;
}
export interface DeletePartVersionResult extends PartMutationResult {
  archived?: boolean;
}

// ── Queries ─────────────────────────────────────────────────────────────────

interface PartStatsRow {
  [key: string]: unknown;
  part_id: string;
  name: string;
  description: string | null;
  created_at: string | Date;
  archived_at: string | Date | null;
  version_id: string | null;
  label: string | null;
  body: string | null;
  enabled: boolean | null;
  weight: number | null;
  version_created_at: string | Date | null;
  version_archived_at: string | Date | null;
  sends: number;
  replied: number;
  booked: number;
}

function asDate(value: string | Date | null | undefined): Date | null {
  if (value == null) return null;
  return value instanceof Date ? value : new Date(value);
}

/**
 * Every part (non-archived first, archived flagged) with its versions and
 * per-version stats, all in one aggregated SQL query (no N+1).
 */
export async function listPartsWithStats(): Promise<PartWithStats[]> {
  const result = await db.execute<PartStatsRow>(sql`
    with stats as (
      select pick.key as part_name,
             pick.value as version_id,
             count(*)::int as sends,
             count(*) filter (where s.responded_at is not null)::int as replied,
             count(*) filter (where s.result = 'booked')::int as booked
      from message_sends s
      cross join lateral jsonb_each_text(coalesce(s.part_picks, '{}'::jsonb)) pick
      where s.part_picks is not null and s.part_picks <> '{}'::jsonb
      group by pick.key, pick.value
    )
    select p.id as part_id,
           p.name,
           p.description,
           p.created_at,
           p.archived_at,
           v.id as version_id,
           v.label,
           v.body,
           v.enabled,
           v.weight,
           v.created_at as version_created_at,
           v.archived_at as version_archived_at,
           coalesce(st.sends, 0)::int as sends,
           coalesce(st.replied, 0)::int as replied,
           coalesce(st.booked, 0)::int as booked
    from message_parts p
    left join message_part_versions v on v.part_id = p.id
    left join stats st on st.part_name = p.name and st.version_id = v.id::text
    order by (p.archived_at is not null), p.name, v.created_at nulls last, v.id nulls last
  `);

  const parts = new Map<string, PartWithStats>();
  for (const row of result.rows as PartStatsRow[]) {
    let part = parts.get(row.part_id);
    if (!part) {
      part = {
        id: row.part_id,
        name: row.name,
        description: row.description,
        archived: row.archived_at != null,
        archivedAt: asDate(row.archived_at),
        createdAt: asDate(row.created_at) ?? new Date(0),
        versions: [],
      };
      parts.set(row.part_id, part);
    }
    if (!row.version_id) continue;
    const sends = Number(row.sends ?? 0);
    const replied = Number(row.replied ?? 0);
    part.versions.push({
      id: row.version_id,
      partId: row.part_id,
      label: row.label ?? "",
      body: row.body ?? "",
      enabled: !!row.enabled,
      weight: Number(row.weight ?? 1),
      archived: row.version_archived_at != null,
      archivedAt: asDate(row.version_archived_at),
      createdAt: asDate(row.version_created_at) ?? new Date(0),
      stats: {
        sends,
        replied,
        replyRate: sends > 0 ? replied / sends : 0,
        booked: Number(row.booked ?? 0),
      },
    });
  }
  return [...parts.values()];
}

interface ReferencingVariant {
  presetName: string;
  label: string;
  body: string;
  subject: string | null;
  moreMessages: string[];
}

/** Variants whose saved texts reference `partName`. */
async function variantsReferencing(
  partName: string,
  opts: { enabledOnly?: boolean } = {}
): Promise<ReferencingVariant[]> {
  const rows = await db
    .select({
      presetName: messagePresets.name,
      label: messagePresetVariants.label,
      body: messagePresetVariants.body,
      subject: messagePresetVariants.subject,
      moreMessages: messagePresetVariants.moreMessages,
    })
    .from(messagePresetVariants)
    .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
    .where(
      opts.enabledOnly
        ? and(isNull(messagePresetVariants.archivedAt), eq(messagePresetVariants.enabled, true))
        : isNull(messagePresetVariants.archivedAt)
    );
  return rows.filter((row) => {
    const texts = [row.body, row.subject ?? "", ...(row.moreMessages ?? [])];
    return texts.some((text) => partNamesIn(text).includes(partName));
  });
}

function referenceSummary(rows: ReferencingVariant[]): string {
  const first = rows[0];
  const example = first ? ` (e.g. "${first.presetName} / ${first.label}")` : "";
  return `${rows.length} variant${rows.length === 1 ? "" : "s"}${example}`;
}

async function versionBodyErrors(body: string): Promise<string[]> {
  if (partNamesIn(body).length > 0 || /\{\{\s*>/.test(body)) {
    return ["Part text can't contain another part tag"];
  }
  const mk = await getMarkets();
  return validateTemplate(body, { marketKeys: mk.keys }).map((error) => `Text: ${error}`);
}

function cleanWeight(weight: number | undefined): string | null {
  if (weight === undefined) return null;
  if (!(Number.isFinite(weight) && weight > 0)) return "Weight must be a number above 0";
  return null;
}

// ── Actions ─────────────────────────────────────────────────────────────────

export async function createPart(input: {
  name: string;
  description?: string | null;
}): Promise<PartCreateResult> {
  const name = input.name.trim();
  if (!name) return { error: "Name is required" };
  if (!PART_NAME_RE.test(name)) {
    return { error: "Name must start with a letter and use only letters, digits and underscores" };
  }
  const [existing] = await db
    .select({ id: messageParts.id })
    .from(messageParts)
    .where(eq(messageParts.name, name));
  if (existing) return { error: `A part named "${name}" already exists` };

  const description = input.description?.trim() || null;
  const [created] = await db
    .insert(messageParts)
    .values({ name, description })
    .returning({ id: messageParts.id });
  revalidatePath("/messaging");
  return { error: null, id: created.id };
}

export async function updatePart(
  id: string,
  input: { name?: string; description?: string | null }
): Promise<PartMutationResult> {
  const [existing] = await db
    .select({ id: messageParts.id, name: messageParts.name })
    .from(messageParts)
    .where(eq(messageParts.id, id));
  if (!existing) return { error: "Part not found" };

  const set: Partial<typeof messageParts.$inferInsert> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) return { error: "Name is required" };
    if (!PART_NAME_RE.test(name)) {
      return { error: "Name must start with a letter and use only letters, digits and underscores" };
    }
    if (name !== existing.name) {
      const [clash] = await db
        .select({ id: messageParts.id })
        .from(messageParts)
        .where(and(eq(messageParts.name, name), ne(messageParts.id, id)));
      if (clash) return { error: `A part named "${name}" already exists` };
      const refs = await variantsReferencing(existing.name);
      if (refs.length > 0) {
        return {
          error: `Can't rename "${existing.name}": ${referenceSummary(refs)} still reference {{> ${existing.name}}}. Update those templates first.`,
        };
      }
      set.name = name;
    }
  }
  if (input.description !== undefined) {
    set.description = input.description?.trim() || null;
  }
  if (Object.keys(set).length > 0) {
    await db.update(messageParts).set(set).where(eq(messageParts.id, id));
  }
  revalidatePath("/messaging");
  return { error: null };
}

export async function archivePart(id: string): Promise<PartMutationResult> {
  const [existing] = await db
    .select({ id: messageParts.id, name: messageParts.name, archivedAt: messageParts.archivedAt })
    .from(messageParts)
    .where(eq(messageParts.id, id));
  if (!existing) return { error: "Part not found" };
  if (existing.archivedAt) return { error: null };
  const refs = await variantsReferencing(existing.name, { enabledOnly: true });
  if (refs.length > 0) {
    return {
      error: `Can't archive "${existing.name}": ${referenceSummary(refs)} still use {{> ${existing.name}}}.`,
    };
  }
  await db.update(messageParts).set({ archivedAt: new Date() }).where(eq(messageParts.id, id));
  revalidatePath("/messaging");
  return { error: null };
}

export async function createPartVersion(
  partId: string,
  input: { label: string; body: string; weight?: number; enabled?: boolean }
): Promise<PartCreateResult> {
  const [part] = await db
    .select({ id: messageParts.id, archivedAt: messageParts.archivedAt })
    .from(messageParts)
    .where(eq(messageParts.id, partId));
  if (!part) return { error: "Part not found" };
  if (part.archivedAt) return { error: "This part is archived" };
  const label = input.label.trim();
  if (!label) return { error: "Label is required" };
  const weightError = cleanWeight(input.weight);
  if (weightError) return { error: weightError };
  const bodyErrors = await versionBodyErrors(input.body);
  if (bodyErrors.length > 0) return { error: bodyErrors[0] };

  const [created] = await db
    .insert(messagePartVersions)
    .values({
      partId,
      label,
      body: input.body,
      weight: input.weight ?? 1,
      enabled: input.enabled ?? true,
    })
    .returning({ id: messagePartVersions.id });
  revalidatePath("/messaging");
  return { error: null, id: created.id };
}

export async function updatePartVersion(
  id: string,
  input: { label?: string; body?: string; weight?: number; enabled?: boolean }
): Promise<PartMutationResult> {
  const [existing] = await db
    .select({ id: messagePartVersions.id })
    .from(messagePartVersions)
    .where(eq(messagePartVersions.id, id));
  if (!existing) return { error: "Version not found" };

  const set: Partial<typeof messagePartVersions.$inferInsert> = {};
  if (input.label !== undefined) {
    const label = input.label.trim();
    if (!label) return { error: "Label is required" };
    set.label = label;
  }
  if (input.weight !== undefined) {
    const weightError = cleanWeight(input.weight);
    if (weightError) return { error: weightError };
    set.weight = input.weight;
  }
  if (input.enabled !== undefined) set.enabled = input.enabled;
  if (input.body !== undefined) {
    const bodyErrors = await versionBodyErrors(input.body);
    if (bodyErrors.length > 0) return { error: bodyErrors[0] };
    set.body = input.body;
  }
  if (Object.keys(set).length > 0) {
    await db.update(messagePartVersions).set(set).where(eq(messagePartVersions.id, id));
  }
  revalidatePath("/messaging");
  return { error: null };
}

/**
 * Deletes a version that no send used; archives + disables one that appears in
 * any message_sends.part_picks (so those sends' stats and history survive).
 */
export async function deletePartVersion(id: string): Promise<DeletePartVersionResult> {
  const [existing] = await db
    .select({ id: messagePartVersions.id })
    .from(messagePartVersions)
    .where(eq(messagePartVersions.id, id));
  if (!existing) return { error: "Version not found" };

  const [used] = await db
    .select({ id: messageSends.id })
    .from(messageSends)
    .where(
      sql`exists (
        select 1 from jsonb_each_text(coalesce(${messageSends.partPicks}, '{}'::jsonb)) pick
        where pick.value = ${id}
      )`
    )
    .limit(1);
  if (used) {
    await db
      .update(messagePartVersions)
      .set({ archivedAt: new Date(), enabled: false })
      .where(eq(messagePartVersions.id, id));
    revalidatePath("/messaging");
    return { error: null, archived: true };
  }
  await db.delete(messagePartVersions).where(eq(messagePartVersions.id, id));
  revalidatePath("/messaging");
  return { error: null, archived: false };
}

/**
 * Preview a saved variant through the parts expansion and the normal template
 * engine, using the variant form's sample agent/listing. A random seed when
 * none is given is the UI's "shuffle" button; the picks come back with labels.
 */
export async function previewVariantWithParts(
  variantId: string,
  opts?: { seed?: string; market?: string }
): Promise<PreviewVariantWithPartsResult> {
  const [variant] = await db
    .select({
      id: messagePresetVariants.id,
      presetId: messagePresetVariants.presetId,
      label: messagePresetVariants.label,
      subject: messagePresetVariants.subject,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      channel: messagePresets.channel,
    })
    .from(messagePresetVariants)
    .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
    .where(eq(messagePresetVariants.id, variantId));
  if (!variant) return { ok: false, errors: ["Variant not found"] };

  const channel = variant.channel;
  const seed = opts?.seed && opts.seed.length > 0 ? opts.seed : crypto.randomUUID();
  const rawTexts =
    channel === "email"
      ? [variant.subject ?? "", variant.body]
      : variantMessages({ body: variant.body, moreMessages: variant.moreMessages });

  const index = await loadPartsIndex();
  const expanded = expandParts(rawTexts, index, seed);
  if (!expanded.ok) return { ok: false, errors: expanded.errors };

  const picks: PreviewPartPick[] = [];
  const seen = new Set<string>();
  for (const text of rawTexts) {
    for (const name of partNamesIn(text)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const versionId = expanded.picks[name];
      const part = index.get(name);
      const version = part?.versions.find((candidate) => candidate.id === versionId);
      picks.push({
        name,
        versionId: versionId ?? "",
        label: version?.label ?? "",
        body: version?.body ?? "",
      });
    }
  }

  const mk = opts?.market ? await getMarkets() : null;
  // Same sample context VariantForm uses; a market adds its wording/prices.
  const renderExtras: MessageRenderExtras = {
    markets: mk,
    marketKey: (opts?.market as Market | undefined) ?? null,
    channel,
    portfolioLink: PREVIEW_PORTFOLIO_LINK,
  };

  if (channel === "email") {
    const subjectRendered = tryRenderSubject(expanded.texts[0], PREVIEW_AGENT, renderExtras);
    if ("error" in subjectRendered) return { ok: false, errors: [subjectRendered.error] };
    const bodyRendered = tryRenderMessageBody(
      expanded.texts[1],
      PREVIEW_AGENT,
      PREVIEW_ADDRESS,
      PREVIEW_CITY,
      null,
      null,
      renderExtras
    );
    if ("error" in bodyRendered) return { ok: false, errors: [bodyRendered.error] };
    const body = bodyRendered.text
      .replaceAll(PORTFOLIO_LINK_PLACEHOLDER, PREVIEW_PORTFOLIO_LINK)
      .replaceAll("{{portfolioLink}}", PREVIEW_PORTFOLIO_LINK);
    const messages = body.trim() ? [body] : [];
    return {
      ok: true,
      variantId: variant.id,
      presetId: variant.presetId,
      label: variant.label,
      channel,
      seed,
      subject: subjectRendered.text,
      messages,
      text: messages.join("\n\n"),
      picks,
    };
  }

  const rendered: string[] = [];
  for (const text of expanded.texts) {
    const message = tryRenderMessageBody(
      text,
      PREVIEW_AGENT,
      PREVIEW_ADDRESS,
      PREVIEW_CITY,
      null,
      null,
      renderExtras
    );
    if ("error" in message) return { ok: false, errors: [message.error] };
    rendered.push(message.text.replaceAll(PORTFOLIO_LINK_PLACEHOLDER, PREVIEW_PORTFOLIO_LINK));
  }
  const messages = splitLinkMessages(rendered);
  return {
    ok: true,
    variantId: variant.id,
    presetId: variant.presetId,
    label: variant.label,
    channel,
    seed,
    subject: null,
    messages,
    text: messages.join("\n\n"),
    picks,
  };
}

/** Unsaved variant form preview through the same parts expansion/sample context. */
export async function previewVariantDraft(input: PreviewDraftInput): Promise<PreviewDraftResult> {
  const seed = input.seed && input.seed.length > 0 ? input.seed : crypto.randomUUID();
  const channel = input.channel;
  const rawTexts =
    channel === "email"
      ? [input.subject ?? "", input.body]
      : variantMessages({ body: input.body, moreMessages: input.moreMessages ?? [] });
  const index = await loadPartsIndex();
  const expanded = expandParts(rawTexts, index, seed);
  if (!expanded.ok) return { ok: false, errors: expanded.errors, seed, subject: null, messages: [], picks: [] };

  const picks: PreviewPartPick[] = [];
  const seen = new Set<string>();
  for (const text of rawTexts) {
    for (const name of partNamesIn(text)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const versionId = expanded.picks[name];
      const version = index.get(name)?.versions.find((candidate) => candidate.id === versionId);
      picks.push({ name, versionId: versionId ?? "", label: version?.label ?? "", body: version?.body ?? "" });
    }
  }

  const mk = input.market ? await getMarkets() : null;
  const renderExtras: MessageRenderExtras = {
    markets: mk,
    marketKey: (input.market as Market | undefined) ?? null,
    channel,
    portfolioLink: PREVIEW_PORTFOLIO_LINK,
  };
  if (channel === "email") {
    const subjectRendered = tryRenderSubject(expanded.texts[0], PREVIEW_AGENT, renderExtras);
    if ("error" in subjectRendered) {
      return { ok: false, errors: [subjectRendered.error], seed, subject: null, messages: [], picks };
    }
    const bodyRendered = tryRenderMessageBody(
      expanded.texts[1],
      PREVIEW_AGENT,
      PREVIEW_ADDRESS,
      PREVIEW_CITY,
      null,
      null,
      renderExtras
    );
    if ("error" in bodyRendered) {
      return { ok: false, errors: [bodyRendered.error], seed, subject: null, messages: [], picks };
    }
    return {
      ok: true,
      seed,
      subject: subjectRendered.text,
      messages: bodyRendered.text
        ? [bodyRendered.text.replaceAll(PORTFOLIO_LINK_PLACEHOLDER, PREVIEW_PORTFOLIO_LINK)]
        : [],
      picks,
    };
  }
  const rendered: string[] = [];
  for (const text of expanded.texts) {
    const message = tryRenderMessageBody(
      text,
      PREVIEW_AGENT,
      PREVIEW_ADDRESS,
      PREVIEW_CITY,
      null,
      null,
      renderExtras
    );
    if ("error" in message) {
      return { ok: false, errors: [message.error], seed, subject: null, messages: [], picks };
    }
    rendered.push(message.text.replaceAll(PORTFOLIO_LINK_PLACEHOLDER, PREVIEW_PORTFOLIO_LINK));
  }
  return { ok: true, seed, subject: null, messages: splitLinkMessages(rendered), picks };
}
