import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { messagePresetVariants, messagePresets, type Agent, type Listing } from "@/db/schema";
import {
  loadAllFeedPresets,
  renderFeedPreset,
  type FeedPreset,
  type FeedPresetMap,
  type FeedPresetVariant,
} from "@/lib/feedTemplates";
import { getMarkets } from "@/lib/marketsData";
import type { Market } from "@/lib/markets";
import { rotationSendCounts } from "@/lib/variantRotation";
import { loadPartsIndex } from "@/lib/template/parts";
import { resolveTemplateRef, type AutomationNode, type PendingSend, type RunContext } from "./spec";

export type SendNode = Extract<AutomationNode, { type: "send" }>;

/**
 * Renders a send node's templates into the exact messages that will go out.
 *
 * Templates are resolved by `message_presets.system_key` first (the stable
 * key — Lukas renames templates freely), falling back to the display name when
 * a spec still names one. The feed-preset loader covers the Follow Up presets
 * (the common case) in one read; anything outside that list is loaded by
 * key/name in one batched query with its enabled variants and rotation.
 *
 * Every template renders through the same `renderFeedPreset` the Follow Up
 * cards use, with the run's frozen extras plus the agent/listing rows loaded
 * at send time, so a template produces the same wording everywhere. The
 * send's parts are every template's messages in order; the preset/variant the
 * send is recorded on (and whose rotation advances) is the last template's.
 */

export type RenderAgent = Pick<
  Agent,
  "id" | "name" | "phone" | "brokerage" | "homeCity" | "licenseState"
>;

export type RenderListing = Pick<Listing, "address" | "city" | "state" | "agentName">;

/** Load presets referenced by systemKey or name that aren't in the feed-preset map. */
async function loadExtraPresets(refs: string[]): Promise<FeedPresetMap> {
  const out: FeedPresetMap = new Map();
  const missing = [...new Set(refs)].filter(Boolean);
  if (missing.length === 0) return out;

  const [rows, rotation, partsIndex] = await Promise.all([
    db
      .select({
        presetId: messagePresets.id,
        name: messagePresets.name,
        systemKey: messagePresets.systemKey,
      })
      .from(messagePresets)
      .where(
        and(
          or(inArray(messagePresets.systemKey, missing), inArray(messagePresets.name, missing)),
          eq(messagePresets.channel, "sms"),
          eq(messagePresets.enabled, true),
          isNull(messagePresets.archivedAt)
        )
      ),
    rotationSendCounts(),
    loadPartsIndex(),
  ]);
  if (rows.length === 0) return out;

  const byId = new Map(rows.map((row) => [row.presetId, row]));
  const variants = await db
    .select({
      presetId: messagePresetVariants.presetId,
      variantId: messagePresetVariants.id,
      label: messagePresetVariants.label,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      market: messagePresetVariants.market,
    })
    .from(messagePresetVariants)
    .where(
      and(
        inArray(messagePresetVariants.presetId, rows.map((row) => row.presetId)),
        eq(messagePresetVariants.enabled, true),
        isNull(messagePresetVariants.archivedAt)
      )
    )
    .orderBy(messagePresetVariants.label);

  const variantsByPreset = new Map<string, FeedPresetVariant[]>();
  for (const variant of variants) {
    const list = variantsByPreset.get(variant.presetId) ?? [];
    list.push({ ...variant, moreMessages: variant.moreMessages ?? [] });
    variantsByPreset.set(variant.presetId, list);
  }

  const makePreset = (row: (typeof rows)[number]): FeedPreset => ({
    name: row.name,
    systemKey: row.systemKey ?? row.name,
    presetId: row.presetId,
    variants: variantsByPreset.get(row.presetId) ?? [],
    rotation,
    partsIndex,
  });

  // First row wins per lookup string; systemKey beats a same-named display name.
  for (const ref of missing) {
    const byKey = rows.find((row) => row.systemKey === ref);
    const byName = rows.find((row) => row.name === ref);
    const row = byKey ?? byName;
    if (row && byId.has(row.presetId)) out.set(ref, makePreset(row));
  }
  return out;
}

function resolveMarket(ctx: RunContext): Market | null {
  const fromExtras = ctx.renderExtras?.market;
  if (typeof fromExtras === "string" && fromExtras) return fromExtras as Market;
  const fromFacts = ctx.facts?.market;
  if (typeof fromFacts === "string" && fromFacts) return fromFacts as Market;
  return null;
}

export async function renderSend(
  node: SendNode,
  ctx: RunContext,
  agent: RenderAgent,
  listing: RenderListing | null,
  nodeId?: string
): Promise<PendingSend | { error: string }> {
  if (node.messages.length === 0) return { error: "The send node has no templates." };

  // Resolve every ref against the run's frozen facts first: a fromFact whose
  // fact is empty means this item has no template (cold_outreach skips it), so
  // the error should name the fact rather than a missing literal template.
  const resolvedRefs: { name: string }[] = [];
  for (const message of node.messages) {
    const name = resolveTemplateRef(message, ctx.facts);
    if (name === null) {
      return { error: `The template in "${message.fromFact}" is missing or empty.` };
    }
    resolvedRefs.push({ name });
  }

  const feedPresets = await loadAllFeedPresets();
  const refs = resolvedRefs.map((ref) => ref.name);
  const missing = refs.filter((ref) => !feedPresets.has(ref));
  const extraPresets = missing.length > 0 ? await loadExtraPresets(missing) : new Map();
  const markets = await getMarkets();
  const market = resolveMarket(ctx);

  const parts: string[] = [];
  const templates: PendingSend["templates"] = [];
  let lastPresetId = "";
  let lastVariantId = "";

  for (const ref of resolvedRefs) {
    const preset = feedPresets.get(ref.name) ?? extraPresets.get(ref.name);
    if (!preset) {
      return { error: `Template "${ref.name}" is missing on the Messaging page` };
    }
    const rendered = renderFeedPreset(preset, {
      agent,
      listing,
      markets,
      ...ctx.renderExtras,
      market,
    });
    if ("error" in rendered) return { error: rendered.error };
    parts.push(...rendered.messages);
    lastPresetId = rendered.variant.presetId;
    lastVariantId = rendered.variant.variantId;
    templates.push({
      template: ref.name,
      presetId: rendered.variant.presetId,
      variantId: rendered.variant.variantId,
    });
  }

  if (parts.length === 0) return { error: "The send rendered no messages." };
  return {
    node: nodeId ?? "",
    feed: node.feed ?? "",
    parts,
    presetId: lastPresetId,
    variantId: lastVariantId,
    templates,
  };
}

/** Narrow a node from a parsed spec to a send node. */
export function isSendNode(node: AutomationNode | undefined): node is SendNode {
  return node?.type === "send";
}
