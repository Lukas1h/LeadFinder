"use server";

import { getMarkets } from "@/lib/marketsData";
import { db } from "@/db";
import {
  messagePresets,
  messagePresetVariants,
  messageSends,
  PRESET_CATEGORIES,
  type PresetCategory,
  type PresetType,
  type MessageChannel,
  type PresetAttachment,
} from "@/db/schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { attachmentMetaSql, encodeAttachment, withContentTypes, type AttachmentMeta } from "@/lib/attachments";
import { validateTemplate } from "@/lib/template";
import { presetCategory, typeForCategory } from "@/lib/template/messages";
import { loadPartsIndex, stripPartTags, validatePartReferences } from "@/lib/template/parts";

const categorySchema = z.enum(PRESET_CATEGORIES);

export interface PresetCriteriaInput {
  minScore: number | null;
  maxScore: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  maxListingAgeDays: number | null;
  minPhotoCount: number | null;
  maxPhotoCount: number | null;
  leadSection: string | null;
  comingSoon: boolean | null;
  sitting: boolean | null;
}

/** SMS only — what happens after a text from this preset (see the schema columns). */
export interface PresetFollowUpInput {
  /** The buttons on a message sent from this preset, in order (see the schema). */
  quickActionPresetIds: string[];
  /** Omitted = leave as is (see messagePresets.quickActionOnly). */
  quickActionOnly?: boolean;
  /** Omitted = leave as is (see messagePresets.pitchesListing). */
  pitchesListing?: boolean;
}

function followUpColumns(input: PresetFollowUpInput) {
  return {
    quickActionPresetIds: [...new Set(input.quickActionPresetIds)],
    ...(input.quickActionOnly != null ? { quickActionOnly: input.quickActionOnly } : {}),
    ...(input.pitchesListing != null ? { pitchesListing: input.pitchesListing } : {}),
  };
}

/**
 * Save-time engine check: [] means the template can be sent. Unknown variables,
 * bad syntax, and unknown {{> part}} names are refused; the flagged template
 * itself is validated with the part tags stripped (part bodies are validated
 * when saved on the part).
 */
async function templateErrors(text: string, label: string): Promise<string[]> {
  const mk = await getMarkets();
  const parts = await loadPartsIndex();
  const referenceErrors = validatePartReferences(text, [...parts.keys()]).map((error) => `${label}: ${error}`);
  const templateErrors = validateTemplate(stripPartTags(text), { marketKeys: mk.keys }).map(
    (error) => `${label}: ${error}`
  );
  return [...referenceErrors, ...templateErrors];
}

const MAX_MORE_MESSAGES = 10;
const MAX_TEXT_LENGTH = 1600;

/** Trims and drops blank extra texts, then enforces the stored limits. */
function cleanMoreMessages(input: readonly string[]): { messages: string[]; error: string | null } {
  const messages = input.map((message) => message.trim()).filter((message) => message.length > 0);
  if (messages.length > MAX_MORE_MESSAGES) {
    return { messages, error: `At most ${MAX_MORE_MESSAGES} extra texts` };
  }
  const tooLong = messages.findIndex((message) => message.length > MAX_TEXT_LENGTH);
  if (tooLong >= 0) {
    return { messages, error: `Text ${tooLong + 2} is too long (max ${MAX_TEXT_LENGTH} characters)` };
  }
  return { messages, error: null };
}

export async function createPreset(
  input: { name: string; category: PresetCategory; channel: MessageChannel } & PresetCriteriaInput & PresetFollowUpInput
) {
  const name = input.name.trim();
  if (!name) return { error: "Name is required" };
  const parsedCategory = categorySchema.safeParse(input.category);
  if (!parsedCategory.success) return { error: "Choose a category" };
  const category = parsedCategory.data;

  await db.insert(messagePresets).values({
    name,
    category,
    type: typeForCategory(category),
    channel: input.channel,
    minScore: input.minScore,
    maxScore: input.maxScore,
    minPrice: input.minPrice,
    maxPrice: input.maxPrice,
    maxListingAgeDays: input.maxListingAgeDays,
    leadSection: input.leadSection,
    minPhotoCount: input.minPhotoCount,
    maxPhotoCount: input.maxPhotoCount,
    comingSoon: input.comingSoon,
    sitting: input.sitting,
    ...followUpColumns(input),
  });
  revalidatePath("/messaging");
  return { error: null };
}

export async function updatePreset(
  id: string,
  input: { name: string; category: PresetCategory } & PresetCriteriaInput & PresetFollowUpInput
) {
  const name = input.name.trim();
  if (!name) return { error: "Name is required" };
  const parsedCategory = categorySchema.safeParse(input.category);
  if (!parsedCategory.success) return { error: "Choose a category" };
  const category = parsedCategory.data;

  await db
    .update(messagePresets)
    .set({
      name,
      category,
      type: typeForCategory(category),
      minScore: input.minScore,
      maxScore: input.maxScore,
      minPrice: input.minPrice,
      maxPrice: input.maxPrice,
      maxListingAgeDays: input.maxListingAgeDays,
      leadSection: input.leadSection,
      minPhotoCount: input.minPhotoCount,
      maxPhotoCount: input.maxPhotoCount,
      comingSoon: input.comingSoon,
      sitting: input.sitting,
      ...followUpColumns(input),
    })
    .where(eq(messagePresets.id, id));
  revalidatePath("/messaging");
  return { error: null };
}

export async function togglePreset(id: string, enabled: boolean) {
  await db.update(messagePresets).set({ enabled }).where(eq(messagePresets.id, id));
  revalidatePath("/messaging");
}

export async function deletePreset(id: string) {
  const [preset] = await db
    .select({ protected: messagePresets.protected })
    .from(messagePresets)
    .where(eq(messagePresets.id, id));
  if (preset?.protected) return { error: "This is a built-in preset and can't be deleted." };

  const [sent] = await db
    .select({ id: messageSends.id })
    .from(messageSends)
    .where(eq(messageSends.presetId, id))
    .limit(1);
  if (sent) {
    // Keep its sends (they're the contact history for those agents) and
    // just hide it — see messagePresets.archivedAt.
    await db.update(messagePresets).set({ archivedAt: new Date(), enabled: false }).where(eq(messagePresets.id, id));
    revalidatePath("/messaging");
    return { error: null, archived: true };
  }

  await db.delete(messagePresets).where(eq(messagePresets.id, id));
  revalidatePath("/messaging");
  return { error: null, archived: false };
}

export async function createVariant(
  presetId: string,
  input: {
    label: string;
    body: string;
    subject?: string;
    market?: string | null;
    moreMessages?: string[];
    weight?: number;
  }
) {
  const label = input.label.trim();
  const body = input.body.trim();
  const subject = input.subject?.trim() || null;
  if (!label) return { error: "Label is required" };
  if (!body) return { error: "Message body is required" };
  if (input.weight !== undefined && !(Number.isFinite(input.weight) && input.weight > 0)) {
    return { error: "Weight must be a number above 0" };
  }
  const extra = cleanMoreMessages(input.moreMessages ?? []);
  if (extra.error) return { error: extra.error };
  const bodyErrors = await templateErrors(body, "Message");
  if (bodyErrors.length) return { error: bodyErrors[0] };
  for (let i = 0; i < extra.messages.length; i++) {
    const extraErrors = await templateErrors(extra.messages[i], `Text ${i + 2}`);
    if (extraErrors.length) return { error: extraErrors[0] };
  }
  if (subject) {
    const subjectErrors = await templateErrors(subject, "Subject");
    if (subjectErrors.length) return { error: subjectErrors[0] };
  }

  const [preset] = await db
    .select({ channel: messagePresets.channel })
    .from(messagePresets)
    .where(eq(messagePresets.id, presetId));
  if (preset?.channel === "email" && !subject) return { error: "Subject is required for email" };

  await db.insert(messagePresetVariants).values({
    presetId,
    label,
    body,
    subject,
    market: (await getMarkets()).parse(input.market),
    moreMessages: extra.messages,
    weight: input.weight ?? 1,
  });
  revalidatePath("/messaging");
  return { error: null };
}

export async function updateVariant(
  id: string,
  input: {
    label: string;
    body: string;
    subject?: string;
    market?: string | null;
    moreMessages?: string[];
    weight?: number;
  }
) {
  const label = input.label.trim();
  const body = input.body.trim();
  const subject = input.subject?.trim() || null;
  if (!label) return { error: "Label is required" };
  if (!body) return { error: "Message body is required" };
  if (input.weight !== undefined && !(Number.isFinite(input.weight) && input.weight > 0)) {
    return { error: "Weight must be a number above 0" };
  }
  const extra = input.moreMessages !== undefined ? cleanMoreMessages(input.moreMessages) : null;
  if (extra?.error) return { error: extra.error };
  const bodyErrors = await templateErrors(body, "Message");
  if (bodyErrors.length) return { error: bodyErrors[0] };
  if (extra) {
    for (let i = 0; i < extra.messages.length; i++) {
      const extraErrors = await templateErrors(extra.messages[i], `Text ${i + 2}`);
      if (extraErrors.length) return { error: extraErrors[0] };
    }
  }
  if (subject) {
    const subjectErrors = await templateErrors(subject, "Subject");
    if (subjectErrors.length) return { error: subjectErrors[0] };
  }

  const [variant] = await db
    .select({
      presetId: messagePresetVariants.presetId,
      market: messagePresetVariants.market,
      weight: messagePresetVariants.weight,
    })
    .from(messagePresetVariants)
    .where(eq(messagePresetVariants.id, id));
  if (variant) {
    const [preset] = await db
      .select({ channel: messagePresets.channel })
      .from(messagePresets)
      .where(eq(messagePresets.id, variant.presetId));
    if (preset?.channel === "email" && !subject) return { error: "Subject is required for email" };
  }

  // Left out (the phone's editor) keeps the variant's market as it is. A value
  // is checked against the markets table's keys, so a stale key becomes "all".
  const market = input.market !== undefined ? (await getMarkets()).parse(input.market) : undefined;
  // A new weight or market restarts the group's rotation counts (lib/variantRotation.ts).
  const rotationChanged =
    !!variant &&
    ((input.weight !== undefined && input.weight !== variant.weight) ||
      (market !== undefined && market !== variant.market));

  await db
    .update(messagePresetVariants)
    .set({
      label,
      body,
      subject,
      ...(market !== undefined ? { market } : {}),
      // Left out (the phone's editor) keeps the extra texts as they are.
      ...(extra ? { moreMessages: extra.messages } : {}),
      ...(input.weight !== undefined ? { weight: input.weight } : {}),
      ...(rotationChanged ? { rotationSince: new Date() } : {}),
    })
    .where(eq(messagePresetVariants.id, id));
  revalidatePath("/messaging");
  return { error: null };
}

export async function toggleVariant(id: string, enabled: boolean) {
  // Restoring one restarts its group's rotation counts, so it takes its share
  // from now on instead of catching up on sends it missed while archived.
  await db
    .update(messagePresetVariants)
    .set({ enabled, ...(enabled ? { rotationSince: new Date() } : {}) })
    .where(eq(messagePresetVariants.id, id));
  revalidatePath("/messaging");
}

/** Hides a variant instead of deleting it, keeping its sends — see messagePresetVariants.archivedAt. */
export async function archiveVariant(id: string) {
  await db
    .update(messagePresetVariants)
    .set({ archivedAt: new Date(), enabled: false })
    .where(eq(messagePresetVariants.id, id));
  revalidatePath("/messaging");
}

/** Brings an archived variant back into the lists, still disabled until Lukas switches it on. */
export async function unarchiveVariant(id: string) {
  await db.update(messagePresetVariants).set({ archivedAt: null }).where(eq(messagePresetVariants.id, id));
  revalidatePath("/messaging");
}

/** Brings an archived preset back into the lists. */
export async function unarchivePreset(id: string) {
  await db.update(messagePresets).set({ archivedAt: null }).where(eq(messagePresets.id, id));
  revalidatePath("/messaging");
}

export async function deleteVariant(id: string) {
  const [sent] = await db
    .select({ id: messageSends.id })
    .from(messageSends)
    .where(eq(messageSends.variantId, id))
    .limit(1);
  if (sent) {
    // Its sends are the contact history for those agents; hide it instead.
    await db
      .update(messagePresetVariants)
      .set({ archivedAt: new Date(), enabled: false })
      .where(eq(messagePresetVariants.id, id));
    revalidatePath("/messaging");
    return { error: null, archived: true };
  }

  await db.delete(messagePresetVariants).where(eq(messagePresetVariants.id, id));
  revalidatePath("/messaging");
  return { error: null, archived: false };
}

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** Uploads a file (pricing sheet, portfolio sample, vCard) and attaches it to every message sent from this preset. */
export async function uploadPresetAttachment(presetId: string, formData: FormData) {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a file" };
  if (file.size > MAX_ATTACHMENT_BYTES) return { error: "File is too large (max 8MB)" };
  return addPresetAttachment(presetId, await encodeAttachment(file));
}

/** Adds an already-encoded file to a preset: the upload above, and the phone's (api/app/v1/presets). */
export async function addPresetAttachment(presetId: string, encoded: PresetAttachment) {
  const [preset] = await db
    .select({ attachments: messagePresets.attachments })
    .from(messagePresets)
    .where(eq(messagePresets.id, presetId));
  if (!preset) return { error: "Preset not found" };

  await db
    .update(messagePresets)
    .set({ attachments: [...preset.attachments, encoded] })
    .where(eq(messagePresets.id, presetId));

  revalidatePath("/messaging");
  return { error: null };
}

export async function removePresetAttachment(presetId: string, attachmentId: string) {
  const [preset] = await db
    .select({ attachments: messagePresets.attachments })
    .from(messagePresets)
    .where(eq(messagePresets.id, presetId));
  if (!preset) return { error: "Preset not found" };

  await db
    .update(messagePresets)
    .set({ attachments: preset.attachments.filter((a: PresetAttachment) => a.id !== attachmentId) })
    .where(eq(messagePresets.id, presetId));

  revalidatePath("/messaging");
  return { error: null };
}

/** A template as the editors list it: everything but the attachment bytes. */
export interface PresetSummary {
  id: string;
  name: string;
  type: PresetType;
  category: PresetCategory;
  channel: MessageChannel;
  enabled: boolean;
  aiGenerated: boolean;
  protected: boolean;
  quickActionPresetIds: string[];
  quickActionOnly: boolean;
  attachments: AttachmentMeta[];
  variants: {
    id: string;
    label: string;
    subject: string | null;
    body: string;
    moreMessages: string[];
    enabled: boolean;
    market: string | null;
  }[];
}

/** Every template that isn't archived, oldest first, with its variants. */
export async function listPresets(): Promise<PresetSummary[]> {
  const [presets, variants] = await Promise.all([
    db
      .select({
        id: messagePresets.id,
        name: messagePresets.name,
        type: messagePresets.type,
        category: messagePresets.category,
        channel: messagePresets.channel,
        enabled: messagePresets.enabled,
        aiGenerated: messagePresets.aiGenerated,
        protected: messagePresets.protected,
        quickActionPresetIds: messagePresets.quickActionPresetIds,
        quickActionOnly: messagePresets.quickActionOnly,
        attachments: attachmentMetaSql,
      })
      .from(messagePresets)
      .where(isNull(messagePresets.archivedAt))
      .orderBy(messagePresets.createdAt),
    db
      .select({
        id: messagePresetVariants.id,
        presetId: messagePresetVariants.presetId,
        label: messagePresetVariants.label,
        subject: messagePresetVariants.subject,
        body: messagePresetVariants.body,
        moreMessages: messagePresetVariants.moreMessages,
        enabled: messagePresetVariants.enabled,
        market: messagePresetVariants.market,
      })
      .from(messagePresetVariants)
      .where(isNull(messagePresetVariants.archivedAt))
      .orderBy(messagePresetVariants.createdAt),
  ]);
  return presets.map((p) => ({
    ...p,
    category: presetCategory(p),
    attachments: withContentTypes(p.attachments),
    // An AI draft's "variants" are the one-off drafts it has sent, not something to edit.
    variants: p.aiGenerated ? [] : variants.filter((v) => v.presetId === p.id).map(({ presetId: _, ...v }) => v),
  }));
}

/**
 * The phone's template editor: changes only the fields it sends. The
 * recommendation criteria stay on the web, where there's room for them.
 */
export async function patchPreset(
  id: string,
  input: { name?: string; enabled?: boolean; category?: PresetCategory; quickActionPresetIds?: string[] }
): Promise<{ error: string | null }> {
  const set: Partial<typeof messagePresets.$inferInsert> = {};
  if (input.name != null) {
    const name = input.name.trim();
    if (!name) return { error: "Name is required" };
    set.name = name;
  }
  if (input.enabled != null) set.enabled = input.enabled;
  if (input.category !== undefined) {
    const parsedCategory = categorySchema.safeParse(input.category);
    if (!parsedCategory.success) return { error: "Choose a category" };
    set.category = parsedCategory.data;
    set.type = typeForCategory(parsedCategory.data);
  }
  if (input.quickActionPresetIds) {
    const ids = [...new Set(input.quickActionPresetIds)];
    if (ids.includes(id)) return { error: "A template can't be its own quick action" };
    if (ids.length > 0) {
      const found = await db
        .select({ id: messagePresets.id })
        .from(messagePresets)
        .where(and(inArray(messagePresets.id, ids), isNull(messagePresets.archivedAt)));
      if (found.length !== ids.length) return { error: "One of those quick actions isn't a template" };
    }
    set.quickActionPresetIds = ids;
  }
  if (Object.keys(set).length === 0) return { error: null };

  const updated = await db.update(messagePresets).set(set).where(eq(messagePresets.id, id)).returning({ id: messagePresets.id });
  if (updated.length === 0) return { error: "Preset not found" };
  revalidatePath("/messaging");
  return { error: null };
}
