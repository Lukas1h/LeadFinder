"use server";

import type { AttachmentMeta } from "@/lib/attachments";
import { pickNextVariant, rotationSendCounts, type RotationEntry } from "@/lib/variantRotation";
import { variantsForMarket, type Market, type MarketIndex } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { clientOffices, officeClientFor, officeKey, sameArea, type OfficeClient } from "@/lib/clientOffices";
import { db } from "@/db";
import {
  listings,
  agents,
  messagePresets,
  messagePresetVariants,
  messageSends,
  bookingLineItems,
  type PresetType,
  type LeadStatus,
  type Listing,
  type PresetAttachment,
  type Agent,
  type AgentRelationshipStatus,
} from "@/db/schema";
import { and, count, eq, inArray, isNull, sum } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import {
  tryRenderMessageBody,
  checkRenderedText,
  DEFAULT_INITIAL_BODY,
  DEFAULT_FOLLOWUP_BODY,
  BLANK_SMS_BODY,
  AI_DRAFT_VARIANT_SENTINEL,
} from "@/lib/messageTemplate";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import { expandPartsForSeed, partPicksForMessageSend, partSeed } from "@/lib/template/parts";
import { draftMessage } from "@/lib/draftMessage";
import {
  isKnownAgent,
  listingAgeDays,
  listingMatchFacts,
  officePresetFor,
  pickRecommendedPreset,
  type ListingMatchFacts,
  type PresetCriteria,
} from "@/lib/presetCriteria";
import { isWarmAgentStatus } from "@/lib/pipeline";
import { presetSections } from "@/lib/presetSections";
import { NEW_AGENT_SECTION } from "@/lib/newAgents";
import { getRecentShoots, isNearRecentShoot, nearestShoot, type RecentShoot } from "@/lib/nearShoots";
import { shotAddresses } from "@/app/follow-up/feeds/shared";
import { startPendingInteraction } from "@/app/agents/interactionActions";
import { touchAgentContact } from "@/app/actions";

const AI_DRAFT_PRESET_NAME = "AI Draft";
const BLANK_SMS_PRESET_NAME = "Blank";

/**
 * Idempotent — inserts the two starter presets ("Initial Outreach",
 * "Follow-up", each with one variant carrying the app's original hardcoded
 * copy) the first time this is called with an empty message_presets table.
 * Called from getMessageOptions and the /presets page so the send flow
 * always has at least one usable preset per type.
 */
export async function ensureDefaultPresets() {
  const [existing] = await db.select({ id: messagePresets.id }).from(messagePresets).limit(1);
  if (existing) return;

  const [initial] = await db
    .insert(messagePresets)
    .values({ name: "Initial Outreach", type: "initial_outreach" })
    .returning({ id: messagePresets.id });
  await db.insert(messagePresetVariants).values({
    presetId: initial.id,
    label: "A",
    body: DEFAULT_INITIAL_BODY,
  });

  const [followUp] = await db
    .insert(messagePresets)
    .values({ name: "Follow-up", type: "follow_up" })
    .returning({ id: messagePresets.id });
  await db.insert(messagePresetVariants).values({
    presetId: followUp.id,
    label: "A",
    body: DEFAULT_FOLLOWUP_BODY,
  });
}

/**
 * Idempotent — inserts a "Blank" SMS preset for `type` (protected: true, so
 * the delete button in Messaging refuses to touch it — same reasoning as
 * ensureBlankEmailPreset in composeEmailActions.ts) the first time it's
 * needed, for texting something custom instead of picking a template. This
 * is the option getMessageOptions defaults the Send message dialog to.
 */
export async function ensureBlankSmsPreset(type: PresetType) {
  const [existing] = await db
    .select({ id: messagePresets.id })
    .from(messagePresets)
    .where(and(eq(messagePresets.type, type), eq(messagePresets.channel, "sms"), eq(messagePresets.protected, true)))
    .limit(1);
  if (existing) return;

  const [preset] = await db
    .insert(messagePresets)
    .values({ name: BLANK_SMS_PRESET_NAME, type, protected: true })
    .returning({ id: messagePresets.id });
  await db.insert(messagePresetVariants).values({
    presetId: preset.id,
    label: "A",
    body: BLANK_SMS_BODY,
  });
}

/**
 * Idempotent — inserts the "AI Draft" system preset for each type the
 * first time it's needed. Unlike ensureDefaultPresets, these start with
 * zero variants: a variant only gets created (see sendMessage) at the
 * moment an AI draft is actually sent, since each one is a one-off drafted
 * for that specific listing rather than reusable template text.
 */
export async function ensureAiDraftPresets(type: PresetType) {
  const [existing] = await db
    .select({ id: messagePresets.id })
    .from(messagePresets)
    .where(and(eq(messagePresets.type, type), eq(messagePresets.channel, "sms"), eq(messagePresets.aiGenerated, true)));
  if (existing) return;

  await db.insert(messagePresets).values({ name: AI_DRAFT_PRESET_NAME, type, channel: "sms", aiGenerated: true });
}

export interface PresetOption {
  presetId: string;
  presetName: string;
  /** Stable template id for automations (message_presets.system_key), when the preset has one. */
  systemKey?: string | null;
  variantId: string;
  variantLabel: string;
  text: string;
  /** Only set for email options — see getComposeEmailOptions in composeEmailActions.ts. */
  subject?: string;
  /** Names and sizes only, for listing; the send reads the files itself. */
  attachments?: AttachmentMeta[];
  /** Only set for email options, which span both types in one list — see getComposeEmailOptions. */
  type?: PresetType;
  recommended: boolean;
  /** The "Blank"/"type your own" preset — see ensureBlankSmsPreset. Send dialogs default to this over `recommended`. */
  blank?: boolean;
  /** Texts only: every message to send, first included, each link its own message (rendered). */
  messages?: string[];
  /** Texts only: everything after the first message, joined — copied on Send for one paste (older builds). */
  secondMessage?: string | null;
  /** Set when this option failed to render; the dialog shows it instead of text and the send is refused. */
  error?: string;
}

export interface MessageOptions {
  presets: PresetOption[];
}

/** The enabled SMS variants of every non-AI, non-quick-action preset for `type`. */
async function loadOutreachRows(type: PresetType) {
  return db
    .select({
      presetId: messagePresets.id,
      presetName: messagePresets.name,
      systemKey: messagePresets.systemKey,
      protected: messagePresets.protected,
      leadSection: messagePresets.leadSection,
      minScore: messagePresets.minScore,
      maxScore: messagePresets.maxScore,
      minPrice: messagePresets.minPrice,
      maxPrice: messagePresets.maxPrice,
      maxListingAgeDays: messagePresets.maxListingAgeDays,
      minPhotoCount: messagePresets.minPhotoCount,
      maxPhotoCount: messagePresets.maxPhotoCount,
      comingSoon: messagePresets.comingSoon,
      sitting: messagePresets.sitting,
      sameOffice: messagePresets.sameOffice,
      officeBrokerage: messagePresets.officeBrokerage,
      officeCity: messagePresets.officeCity,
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
        eq(messagePresets.type, type),
        eq(messagePresets.channel, "sms"),
        eq(messagePresets.enabled, true),
        eq(messagePresets.aiGenerated, false),
        // The vCard and photo samples are buttons on a sent message, not openers.
        eq(messagePresets.quickActionOnly, false),
        isNull(messagePresets.archivedAt),
        eq(messagePresetVariants.enabled, true),
        isNull(messagePresetVariants.archivedAt)
      )
    )
    .orderBy(messagePresets.createdAt);
}

type OutreachRow = Awaited<ReturnType<typeof loadOutreachRows>>[number];
type AiPreset = NonNullable<Awaited<ReturnType<typeof getAiPreset>>>;

/**
 * Shared read-only data for batch callers (the cold-outreach equivalence
 * script): every query getMessageOptions makes that depends only on the type
 * or on the whole listing/agent set rather than one listing. Production calls
 * leave this undefined and the normal queries run exactly as before.
 */
interface ListingOptionPrefetch {
  listings: Map<string, Listing>;
  listingAgents: Map<string, { id: string; status: AgentRelationshipStatus }>;
  knownAgents: Map<string, boolean>;
  mk: MarketIndex;
  offices: Map<string, OfficeClient[]>;
  rotation: Map<string, RotationEntry>;
  rows: OutreachRow[];
  aiPreset: AiPreset | null;
  recentShoots: RecentShoot[];
  shotKeys: Set<string>;
}

interface ListingOptionsContext {
  listing: Listing;
  offered: OutreachRow[][];
  officeClient: OfficeClient | null;
  mk: MarketIndex;
  listingMarket: Market;
  rotation: Map<string, RotationEntry>;
  aiPreset: AiPreset | null;
  facts: ListingMatchFacts;
  nearShoot: boolean;
  knownAgent: boolean;
}

/**
 * Loads the listing, offered presets and decision inputs once. Extracted from
 * getMessageOptions so the cold-queue facts helper reads the exact same
 * office/preset/near-shoot/known-agent context without duplicating the rules.
 */
async function loadListingOptionsContext(
  listingId: string,
  type: PresetType,
  prefetch?: ListingOptionPrefetch
): Promise<ListingOptionsContext | null> {
  let listing: Listing | undefined;
  if (prefetch) {
    listing = prefetch.listings.get(listingId);
  } else {
    // Full row (not a curated field list) — draftAiPresetOption below feeds
    // the AI draft literally everything we have on the listing.
    const [row] = await db.select().from(listings).where(eq(listings.id, listingId));
    listing = row;
  }
  if (!listing) return null;

  // aiGenerated presets are excluded here — they have no reusable variants
  // to rotate through (see ensureAiDraftPresets); the AI option is drafted
  // fresh below instead.
  const allRows = prefetch ? prefetch.rows : await loadOutreachRows(type);
  // The "Newly licensed" template belongs to the listing-less new-agent
  // cards (newAgents.ts). It must never be offered for a listing: its copy is
  // written for someone with no property to talk about.
  const rows = allRows.filter((row) => !presetSections(row.leadSection).includes(NEW_AGENT_SECTION));
  const rotation = prefetch ? prefetch.rotation : await rotationSendCounts();

  const rowsByPreset = new Map<string, OutreachRow[]>();
  for (const row of rows) {
    const group = rowsByPreset.get(row.presetId);
    if (group) group.push(row);
    else rowsByPreset.set(row.presetId, [row]);
  }

  // Same rules as the Leads page's "Same office" group: a real agent, not the
  // client or someone who declined or never replied, near where the client works.
  let offices: Map<string, OfficeClient[]>;
  let listingAgent: { id: string; status: AgentRelationshipStatus } | null;
  if (prefetch) {
    offices = prefetch.offices;
    listingAgent = listing.agentId ? prefetch.listingAgents.get(listing.agentId) ?? null : null;
  } else {
    const [fetchedOffices, [agentRow]] = await Promise.all([
      clientOffices(),
      listing.agentId
        ? db.select({ id: agents.id, status: agents.relationshipStatus }).from(agents).where(eq(agents.id, listing.agentId))
        : Promise.resolve([]),
    ]);
    offices = fetchedOffices;
    listingAgent = agentRow ?? null;
  }
  const office = listingAgent ? officeClientFor(offices, listing.brokerName, [listing.city]) : null;
  const officeClient =
    office &&
    office.agentId !== listingAgent?.id &&
    listingAgent?.status !== "declined" &&
    listingAgent?.status !== "ignored"
      ? office
      : null;

  // An office template is a false statement for anyone else, so it's only
  // offered when it fits. One written for this very office replaces the general one.
  // Each template rotates through the variants written for this listing's
  // market (Portland's "I do real estate photography…"), else its regular
  // ones; a template with neither isn't offered (lib/markets.ts).
  const mk = prefetch ? prefetch.mk : await getMarkets();
  const listingMarket = mk.marketFor(listing);
  const groups = Array.from(rowsByPreset.values())
    .map((group) => variantsForMarket(group, listingMarket))
    .filter((group) => group.length > 0);
  const forThisOffice = (p: OutreachRow) =>
    officeClient != null &&
    officeKey(p.officeBrokerage) === officeKey(listing.brokerName) &&
    (!p.officeCity || sameArea(listing.city, p.officeCity));
  const officeSpecific = groups.some((group) => group[0].sameOffice && forThisOffice(group[0]));
  const offered = groups.filter((group) => {
    const p = group[0];
    if (!p.sameOffice) return true;
    if (!officeClient) return false;
    return p.officeBrokerage ? forThisOffice(p) : !officeSpecific;
  });

  const aiPreset = prefetch ? prefetch.aiPreset : await getAiPreset(type);
  const nearShoot = prefetch
    ? nearestShoot(listing, prefetch.recentShoots, prefetch.shotKeys) != null
    : await isNearRecentShoot(listing);
  const facts = listingMatchFacts(listing, nearShoot);
  const knownAgent = prefetch
    ? prefetch.knownAgents.get(listing.agentId ?? "") ?? false
    : await isKnownAgent(listing.agentId);
  return {
    listing,
    offered,
    officeClient,
    mk,
    listingMarket,
    rotation,
    aiPreset,
    facts,
    nearShoot,
    knownAgent,
  };
}

async function buildMessageOptionsFromContext(context: ListingOptionsContext): Promise<MessageOptions> {
  const { listing, offered, officeClient, mk, listingMarket, rotation, aiPreset, facts, knownAgent } = context;
  const recommendedPresetId = pickRecommendedPreset(
    offered.map((group) => ({ ...group[0], id: group[0].presetId })),
    aiPreset,
    facts,
    knownAgent,
    officeClient != null
  );
  // Someone he has already texted must not land on an opener, and until there
  // is a template written for them nothing is recommended. Blank is flagged
  // instead, because a dialog with no recommendation falls back to whichever
  // template comes first (the iPhone app does), and that is an opener.
  const blankForTexted = recommendedPresetId == null && facts.leadSection === "texted";

  const presets: PresetOption[] = [];
  for (const group of offered) {
    const picked = pickNextVariant(group, rotation, (r) => r.variantId) ?? group[0];

    const extras = {
      markets: mk,
      marketKey: listingMarket,
      listingState: listing.state,
      variant: picked.label,
      channel: "sms" as const,
      leadSection: picked.leadSection,
      office: listing.brokerName,
    };
    const renderedMessages: string[] = [];
    let renderError: string | undefined;
    const templates = variantMessages(picked);
    if (templates.length === 0) renderError = `Template "${picked.presetName}" has an empty variant`;
    const expanded = renderError
      ? null
      : await expandPartsForSeed(
          templates,
          partSeed({ agentId: listing.agentId, phone: listing.agentPhone, presetId: picked.presetId })
        );
    if (expanded && !expanded.ok) renderError = expanded.errors.join("; ");
    for (const template of expanded?.ok ? expanded.texts : []) {
      if (renderError) break;
      const message = tryRenderMessageBody(
        template,
        listing.agentName,
        listing.address,
        listing.city,
        officeClient?.name ?? null,
        null,
        extras
      );
      if ("error" in message) renderError = message.error;
      else renderedMessages.push(message.text);
    }
    const messages = renderError ? [] : splitLinkMessages(renderedMessages);
    if (!renderError && messages.length === 0) renderError = `Template "${picked.presetName}" rendered empty`;
    presets.push({
      presetId: picked.presetId,
      presetName: picked.presetName,
      systemKey: picked.systemKey ?? null,
      variantId: picked.variantId,
      variantLabel: picked.label,
      text: messages[0] ?? renderError ?? "",
      messages,
      error: renderError,
      recommended: picked.presetId === recommendedPresetId || (blankForTexted && picked.protected),
      blank: picked.protected,
      secondMessage: messages.slice(1).join("\n\n") || null,
    });
  }

  // A placeholder only — no Gemini call here; drafting stays on demand so an
  // unused recommendation costs nothing. Appended, not unshifted, so it can't
  // become the presets[0] fallback if nothing else is recommended either.
  if (aiPreset) {
    presets.push({
      presetId: aiPreset.id,
      presetName: aiPreset.name,
      systemKey: null,
      variantId: AI_DRAFT_VARIANT_SENTINEL,
      variantLabel: "AI",
      text: "",
      messages: [],
      recommended: recommendedPresetId === aiPreset.id,
      secondMessage: aiPreset.secondMessage,
    });
  }

  return { presets };
}

/**
 * Loads every enabled preset for `type`, each paired with whichever of its
 * enabled variants is next in rotation (furthest behind its weighted share —
 * see pickNextVariant — tie broken by label so the rotation is a
 * deterministic A/B/A/B… sequence rather than a random pick) — the sender only chooses a preset, never a variant, so
 * split-test stats stay honest. Exactly one preset (the most specific one
 * whose photo-score/price/listing-age criteria the listing satisfies) is
 * flagged `recommended` for the dialog to default to.
 */
export async function getMessageOptions(listingId: string, type: PresetType): Promise<MessageOptions> {
  await ensureDefaultPresets();
  await ensureBlankSmsPreset(type);
  await ensureAiDraftPresets(type);
  return getMessageOptionsReadOnly(listingId, type);
}

/**
 * Read-only form of getMessageOptions (no ensure* inserts). Used by the
 * cold-queue equivalence check; `prefetch` supplies the same batch-loaded
 * rows/offices/rotation/near-shoot/agents so checking hundreds of leads is a
 * handful of queries instead of one full read per lead.
 */
export async function getMessageOptionsReadOnly(
  listingId: string,
  type: PresetType,
  prefetch?: ListingOptionPrefetch
): Promise<MessageOptions> {
  const context = await loadListingOptionsContext(listingId, type, prefetch);
  return context ? await buildMessageOptionsFromContext(context) : { presets: [] };
}

/**
 * The same decision metadata getMessageOptions computes for a listing, for
 * coldQueueFacts: officeTemplate is the name of the exact same-office preset
 * pickRecommendedPreset would select (null when none/texted), plus the facts
 * it decides on. Read-only.
 */
export async function getListingColdOutreachMeta(
  listingId: string,
  type: PresetType = "initial_outreach",
  prefetch?: ListingOptionPrefetch
) {
  const context = await loadListingOptionsContext(listingId, type, prefetch);
  if (!context) return null;
  const officePreset = officePresetFor(
    context.offered.map((group) => ({ ...group[0], id: group[0].presetId })),
    context.facts,
    context.officeClient != null
  );
  return {
    officeTemplate: officePreset?.presetName ?? null,
    nearShoot: context.nearShoot,
    knownAgent: context.knownAgent,
    listingMarket: context.listingMarket,
    facts: context.facts,
    listedAt: context.listing.listedAt ?? null,
    foundAt: context.listing.foundAt,
  };
}

/** Batch-loads the shared read-only data getMessageOptionsReadOnly accepts. */
export async function buildMessageOptionsPrefetch(type: PresetType, listingIds: string[]): Promise<ListingOptionPrefetch> {
  const ids = [...new Set(listingIds)];
  const [listingRows, rows, aiPreset, rotation, mk, offices, recentShoots, shotKeys, agentRows] = await Promise.all([
    ids.length ? db.select().from(listings).where(inArray(listings.id, ids)) : Promise.resolve([] as Listing[]),
    loadOutreachRows(type),
    getAiPreset(type),
    rotationSendCounts(),
    getMarkets(),
    clientOffices(),
    getRecentShoots(),
    shotAddresses(),
    db.select({ id: agents.id, status: agents.relationshipStatus }).from(agents),
  ] as const);
  const listingAgents = new Map<string, { id: string; status: AgentRelationshipStatus }>();
  const knownAgents = new Map<string, boolean>();
  for (const row of agentRows) {
    listingAgents.set(row.id, { id: row.id, status: row.status });
    knownAgents.set(row.id, isWarmAgentStatus(row.status));
  }
  return {
    listings: new Map(listingRows.map((row) => [row.id, row] as const)),
    listingAgents,
    knownAgents,
    mk,
    offices,
    rotation,
    rows,
    aiPreset,
    recentShoots,
    shotKeys,
  };
}

async function getAiPreset(
  type: PresetType
): Promise<(PresetCriteria & { id: string; name: string; secondMessage: string | null }) | null> {
  const [preset] = await db
    .select({
      id: messagePresets.id,
      name: messagePresets.name,
      secondMessage: messagePresets.secondMessage,
      minScore: messagePresets.minScore,
      maxScore: messagePresets.maxScore,
      minPrice: messagePresets.minPrice,
      maxPrice: messagePresets.maxPrice,
      maxListingAgeDays: messagePresets.maxListingAgeDays,
      minPhotoCount: messagePresets.minPhotoCount,
      maxPhotoCount: messagePresets.maxPhotoCount,
      leadSection: messagePresets.leadSection,
      comingSoon: messagePresets.comingSoon,
      sitting: messagePresets.sitting,
    })
    .from(messagePresets)
    .where(
      and(
        eq(messagePresets.type, type),
        eq(messagePresets.channel, "sms"),
        eq(messagePresets.aiGenerated, true),
        eq(messagePresets.enabled, true),
        isNull(messagePresets.archivedAt)
      )
    );
  return preset ?? null;
}

/**
 * Actually drafts the AI option — called on demand when the user selects
 * "AI Draft" from the dropdown (see the placeholder appended in
 * getMessageOptions above), never eagerly. Confirmed with Lukas: the AI
 * draft should never be auto-selected/default, only used when explicitly
 * chosen — drafting it upfront on every dialog open (the old behavior)
 * would burn a real Gemini call most of the time for nothing.
 */
export async function draftAiPresetOption(
  listingId: string,
  type: PresetType,
  instruction?: string
): Promise<PresetOption | null> {
  const [listing] = await db.select().from(listings).where(eq(listings.id, listingId));
  if (!listing) return null;
  const ageDays = listingAgeDays(listing.listedAt, listing.foundAt);
  return buildAiDraftOption(listingId, type, listing, ageDays, await getMarkets(), instruction);
}

/**
 * Drafts and returns the AI option, or null if there's no enabled AI-draft
 * preset for this type or the draft call fails — either way the dialog
 * just falls back to the regular presets. `instruction` is Lukas's own
 * steering for this specific redraft ("shorter," "mention the drone shot")
 * — see the "Regenerate" control in SendMessageDialog.
 */
async function buildAiDraftOption(
  listingId: string,
  type: PresetType,
  listing: Listing,
  ageDays: number,
  mk: MarketIndex,
  instruction?: string
): Promise<PresetOption | null> {
  const [preset] = await db
    .select({ id: messagePresets.id, name: messagePresets.name, secondMessage: messagePresets.secondMessage })
    .from(messagePresets)
    .where(
      and(
        eq(messagePresets.type, type),
        eq(messagePresets.channel, "sms"),
        eq(messagePresets.aiGenerated, true),
        eq(messagePresets.enabled, true),
        isNull(messagePresets.archivedAt)
      )
    );
  if (!preset) return null;

  let agent: Agent | null = null;
  let agentListingCount = 0;
  if (listing.agentId) {
    const [agentRow] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, listing.agentId));
    agent = agentRow ?? null;

    const [{ count: listingCount }] = await db
      .select({ count: count() })
      .from(listings)
      .where(eq(listings.agentId, listing.agentId));
    agentListingCount = listingCount;
  }

  // Price now lives as line items on the listing's linked booking, not a
  // flat column here — sum them for the prompt if one exists.
  let bookingValue: number | null = null;
  if (listing.bookingId) {
    const [row] = await db
      .select({ total: sum(bookingLineItems.amount) })
      .from(bookingLineItems)
      .where(eq(bookingLineItems.bookingId, listing.bookingId));
    bookingValue = row?.total != null ? Number(row.total) : null;
  }

  // Everything we have on the listing, not a curated subset — including
  // the actual photos (draftMessage judges them itself, vision-based,
  // rather than being handed the pre-computed photoScore).
  const text = await draftMessage({
    type,
    address: listing.address,
    city: listing.city,
    state: listing.state,
    zipcode: listing.zipcode,
    price: listing.price,
    bedrooms: listing.bedrooms,
    bathrooms: listing.bathrooms,
    livingArea: listing.livingArea,
    homeType: listing.homeType,
    isComingSoon: listing.isComingSoon,
    listingUrl: listing.listingUrl,
    brokerName: listing.brokerName,
    status: listing.status,
    notes: listing.notes,
    bookingValue,
    photoCount: listing.photoCount,
    photos: listing.photos,
    ageDays,
    agentName: listing.agentName,
    agentRelationshipStatus: agent?.relationshipStatus ?? null,
    agentListingCount,
    agentLastContactedAt: agent?.lastContactedAt ?? null,
    agentNotes: agent?.notes ?? null,
    listing,
    agent,
    instruction,
    mk,
  });
  if (!text) return null;
  const draftError = checkRenderedText(text, "AI draft");
  if (draftError) return null;

  // AI drafts are per-send: the one extra message is the preset's secondMessage
  // (the single exception while the template's own messages are per variant).
  const second = preset.secondMessage?.trim() || null;
  return {
    presetId: preset.id,
    presetName: preset.name,
    variantId: AI_DRAFT_VARIANT_SENTINEL,
    variantLabel: "AI",
    text,
    messages: [text, ...(second ? [second] : [])],
    // Never — see draftAiPresetOption's comment above.
    recommended: false,
    secondMessage: second,
  };
}

/**
 * Logs a send against the chosen preset variant, then applies the same
 * listing mutation the old hardcoded flow did: initial outreach moves the
 * lead to "contacted"; a follow-up just resets the follow-up clock.
 *
 * `finalText` is the exact text actually sent (after any edits made in the
 * dialog). It's only used when `variantId` is the AI-draft sentinel — that
 * variant doesn't exist yet, since each AI draft is one-off, so it's
 * materialized as a real messagePresetVariants row here, at the moment of
 * sending, rather than speculatively for every dialog open.
 */
export async function sendMessage(
  listingId: string,
  type: PresetType,
  presetId: string,
  variantId: string,
  finalText: string
): Promise<{ pendingInteractionId?: string | null; error?: string }> {
  const textError = checkRenderedText(finalText);
  if (textError) return { error: textError };
  const now = new Date();

  let resolvedVariantId = variantId;
  if (variantId === AI_DRAFT_VARIANT_SENTINEL) {
    const [variant] = await db
      .insert(messagePresetVariants)
      // Switched off from the start: a one-off send kept for its stats, never a template to rotate.
      .values({ presetId, label: `AI · ${now.toLocaleDateString()}`, body: finalText, enabled: false })
      .returning({ id: messagePresetVariants.id });
    resolvedVariantId = variant.id;
  }

  // Captured before the optimistic mark below overwrites it, so a later "no, I
  // didn't send it" can put the listing back where it actually came from. An
  // initial_outreach goes out from the leads page ("new") or from the
  // pipeline's saved row ("saved"), and both are reachable from the same
  // button — reading the status back off the row at revert time can't tell
  // them apart, by then it's been overwritten to "contacted" either way.
  let statusBefore: LeadStatus | null = null;
  if (type === "initial_outreach") {
    const [prior] = await db
      .select({ status: listings.status })
      .from(listings)
      .where(eq(listings.id, listingId));
    statusBefore = prior?.status ?? null;
  }

  // A text about the agent rather than the property (Backup Option) still
  // takes the listing off Leads, but as "outreach", which isn't a property
  // pitch — see messagePresets.pitchesListing.
  const [preset] = await db
    .select({ pitchesListing: messagePresets.pitchesListing })
    .from(messagePresets)
    .where(eq(messagePresets.id, presetId));
  const sentStatus = preset?.pitchesListing === false ? ("outreach" as const) : ("contacted" as const);

  const [lead] = await db
    .update(listings)
    .set({
      contactedAt: now,
      statusChangedAt: now,
      ...(type === "initial_outreach" ? { status: sentStatus } : {}),
    })
    .where(eq(listings.id, listingId))
    .returning({ agentId: listings.agentId, agentPhone: listings.agentPhone, agentName: listings.agentName });

  const agentId = lead ? await touchAgentContact(listingId, lead.agentPhone, lead.agentName) : null;

  // Same seed the Send dialog's preview used: the listing's linked agent id
  // if it had one, else the agent phone.
  const partPicks = await partPicksForMessageSend({
    presetId,
    variantId: resolvedVariantId,
    agentId: lead?.agentId ?? null,
    phone: lead?.agentPhone ?? null,
  });

  const [send] = await db
    .insert(messageSends)
    .values({
      listingId,
      agentId,
      presetId,
      variantId: resolvedVariantId,
      type,
      channel: "sms",
      sentAt: now,
      body: finalText,
      recipientName: lead?.agentName ?? null,
      partPicks,
    })
    .returning({ id: messageSends.id });

  // This only ever means "the Messages composer was opened" — the app hands off
  // via an sms: link and never learns whether the text was actually sent. The
  // send is still recorded up front so nothing is lost, and a pending
  // interaction is confirmed on the way back in; its Undo removes the send
  // again (see resolvePendingInteraction) so unsent drafts stop counting toward
  // a variant's stats.
  let pendingInteractionId: string | null = null;
  if (agentId) {
    pendingInteractionId = await startPendingInteraction({
      agentId,
      listingId,
      channel: "text",
      messageSendId: send?.id ?? null,
      listingStatusBefore: statusBefore,
    });
  }

  revalidatePath("/");
  revalidatePath("/messaging");

  return { pendingInteractionId };
}
