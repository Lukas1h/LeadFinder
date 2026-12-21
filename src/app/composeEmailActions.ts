"use server";

import { pickNextVariant, rotationSendCounts } from "@/lib/variantRotation";
import { attachmentMetaSql, attachmentsForMarket } from "@/lib/attachments";
import { variantsForMarket, type MarketIndex } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { db } from "@/db";
import {
  agents,
  listings,
  messagePresets,
  messagePresetVariants,
  messageSends,
  bookingLineItems,
  type PresetType,
  type Listing,
  type Agent,
} from "@/db/schema";
import { and, count, eq, isNull, sum } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import {
  DEFAULT_COLD_EMAIL_SUBJECT,
  DEFAULT_COLD_EMAIL_BODY,
  BLANK_EMAIL_SUBJECT,
  BLANK_EMAIL_BODY,
  tryRenderMessageBody,
  tryRenderSubject,
  checkRenderedText,
  AI_DRAFT_VARIANT_SENTINEL,
  PORTFOLIO_LINK_MARKER,
} from "@/lib/messageTemplate";
import { sendEmail } from "@/lib/mailer";
import { portfolioLinkForAgent } from "@/lib/portfolioLinkEmail";
import { noPortfolioLinkMessage } from "@/lib/portfolioLink";
import { emailFilesFor } from "@/lib/emailPhotos";
import { draftEmailMessage } from "@/lib/draftMessage";
import type { PresetOption, MessageOptions } from "@/app/messageActions";
import { isKnownAgent, listingAgeDays, listingMatchFacts, pickRecommendedPreset } from "@/lib/presetCriteria";
import { isNearRecentShoot } from "@/lib/nearShoots";
import { normalizeEmail, normalizeName, normalizePhone, EMAIL_RE } from "@/lib/normalize";
import { expandPartsForSeed, partPicksForMessageSend, partSeed } from "@/lib/template/parts";

/**
 * Idempotent — seeds one "Cold Outreach" email preset with Lukas's own
 * real template (given verbatim, see the messageTemplate.ts comment) the
 * first time this is called with no email presets yet. Only seeds
 * initial_outreach — no equivalent follow-up copy was given. Attach the
 * actual pricing sheet / portfolio files via the preset's own "Attach
 * file" control once seeded — they can't be seeded here since the
 * template's "I've attached..." line was written by hand, not from real
 * uploaded files.
 */
export async function ensureDefaultEmailPreset() {
  const [existing] = await db
    .select({ id: messagePresets.id })
    .from(messagePresets)
    .where(eq(messagePresets.channel, "email"))
    .limit(1);
  if (existing) return;

  const [preset] = await db
    .insert(messagePresets)
    .values({ name: "Cold Outreach", type: "initial_outreach", channel: "email" })
    .returning({ id: messagePresets.id });
  await db.insert(messagePresetVariants).values({
    presetId: preset.id,
    label: "A",
    subject: DEFAULT_COLD_EMAIL_SUBJECT,
    body: DEFAULT_COLD_EMAIL_BODY,
  });
  revalidatePath("/messaging");
}

/**
 * Idempotent — seeds a "Blank" email preset (just "Hello {{firstName}},"
 * and the signature, empty middle) the first time this is called with none
 * existing. protected: true keeps it from ever being deleted (see
 * deletePreset in src/app/messaging/actions.ts) even with zero send
 * history, since the whole point is it's always there as a scaffold — but
 * its variant body/subject stay normally editable.
 */
export async function ensureBlankEmailPreset() {
  const [existing] = await db
    .select({ id: messagePresets.id })
    .from(messagePresets)
    .where(and(eq(messagePresets.channel, "email"), eq(messagePresets.protected, true)))
    .limit(1);
  if (existing) return;

  const [preset] = await db
    .insert(messagePresets)
    .values({ name: "Blank", type: "initial_outreach", channel: "email", protected: true })
    .returning({ id: messagePresets.id });
  await db.insert(messagePresetVariants).values({
    presetId: preset.id,
    label: "A",
    subject: BLANK_EMAIL_SUBJECT,
    body: BLANK_EMAIL_BODY,
  });
  revalidatePath("/messaging");
}

/**
 * Idempotent — inserts the "AI Draft" system preset for email the first
 * time it's needed, similar to SMS. Starts with zero variants since each
 * email draft is one-off and materialized only when actually sent.
 */
export async function ensureAiDraftEmailPreset(type: PresetType) {
  const [existing] = await db
    .select({ id: messagePresets.id })
    .from(messagePresets)
    .where(and(eq(messagePresets.type, type), eq(messagePresets.channel, "email"), eq(messagePresets.aiGenerated, true)));
  if (existing) return;

  await db
    .insert(messagePresets)
    .values({ name: "AI Draft", type, channel: "email", aiGenerated: true });
}

/**
 * Like getMessageOptions but for the cold-compose flow: no listing, so no
 * criteria-matching, and no separate "type" argument by default — Compose
 * shows one Template dropdown spanning both initial_outreach and follow_up
 * (grouped into sections), so picking a template also picks the type,
 * rather than making the user pick a type first to even see their
 * templates. Every enabled email preset is equally eligible; the oldest
 * (first created) is recommended by default. Same least-sent-variant
 * rotation as SMS, so email A/B stats stay honest too.
 *
 * `listingContext` is used by the per-listing Send email dialog (see
 * SendEmailDialog.tsx) rather than the standalone Compose page — it scopes
 * to one `type` (matching the listing's SendMessageDialog counterpart) and
 * renders {{firstName}}/{{street}} against that listing's actual agent,
 * the same way getMessageOptions does for SMS.
 */
export async function getComposeEmailOptions(
  listingContext?: {
    type: PresetType;
    agentName: string | null;
    address: string | null;
    city: string | null;
    /** When given, the recommendation follows the presets' criteria, same as texts (see pickRecommendedPreset). */
    listingId?: string;
    /** Recipient identity fallbacks for the deterministic {{> part}} seed. */
    agentId?: string | null;
    agentPhone?: string | null;
    agentEmail?: string | null;
  },
  recipient?: { agentId?: string | null; email?: string | null; phone?: string | null }
): Promise<MessageOptions> {
  await ensureDefaultEmailPreset();
  await ensureBlankEmailPreset();
  if (listingContext) await ensureAiDraftEmailPreset(listingContext.type);

  const conditions = [
    eq(messagePresets.channel, "email"),
    eq(messagePresets.enabled, true),
    eq(messagePresets.aiGenerated, false),
    isNull(messagePresets.archivedAt),
    eq(messagePresetVariants.enabled, true),
    isNull(messagePresetVariants.archivedAt),
  ];
  if (listingContext) conditions.push(eq(messagePresets.type, listingContext.type));

  const rows = await db
    .select({
      presetId: messagePresets.id,
      presetName: messagePresets.name,
      presetType: messagePresets.type,
      // Names only (the dialogs list them; the send reads the files itself).
      // The files were read once per variant here, megabytes each time.
      attachments: attachmentMetaSql,
      ...CRITERIA_COLUMNS,
      variantId: messagePresetVariants.id,
      label: messagePresetVariants.label,
      subject: messagePresetVariants.subject,
      body: messagePresetVariants.body,
      market: messagePresetVariants.market,
    })
    .from(messagePresetVariants)
    .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
    .where(and(...conditions))
    .orderBy(messagePresets.createdAt);

  if (rows.length === 0) return { presets: [] };

  const rotation = await rotationSendCounts();

  const rowsByPreset = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = rowsByPreset.get(row.presetId);
    if (group) group.push(row);
    else rowsByPreset.set(row.presetId, [row]);
  }

  const aiPreset = listingContext ? await getAiEmailPreset(listingContext.type) : null;
  const [listing] = listingContext?.listingId
    ? await db.select().from(listings).where(eq(listings.id, listingContext.listingId))
    : [];
  // For a listing, the same criteria contest as texts; otherwise (Compose)
  // the oldest non-Blank template.
  const recommendedPresetId = listing
    ? pickRecommendedPreset(
        Array.from(rowsByPreset.values()).map((group) => ({ ...group[0], id: group[0].presetId })),
        aiPreset,
        listingMatchFacts(listing, await isNearRecentShoot(listing)),
        await isKnownAgent(listing.agentId)
      )
    : (Array.from(rowsByPreset.values()).find((group) => !group[0].protected)?.[0].presetId ?? null);

  // A listing in a market whose template has variants of its own gets those
  // (the Portland prices and pricing sheet); Compose, with no listing, the regular ones.
  const mk = await getMarkets();
  const listingMarket = listing ? mk.marketFor(listing) : null;
  // The recipient identity for the deterministic part pick, matching the send:
  // a known agent id first, else phone/email. Standalone Compose resolves the
  // agent by the typed email when one is supplied.
  const recipientEmail = recipient?.email?.trim() ? normalizeEmail(recipient.email) : null;
  let emailAgentId: string | null = null;
  if (!listing && recipientEmail) {
    const [byEmail] = await db.select({ id: agents.id }).from(agents).where(eq(agents.email, recipientEmail));
    emailAgentId = byEmail?.id ?? null;
  }
  const seedAgentId =
    listing?.agentId ?? listingContext?.agentId ?? emailAgentId ?? recipient?.agentId ?? null;
  const seedPhone =
    listing?.agentPhone ??
    listingContext?.agentPhone ??
    listingContext?.agentEmail ??
    recipient?.phone ??
    recipientEmail ??
    null;

  const presets: PresetOption[] = [];
  for (const all of rowsByPreset.values()) {
    const group = variantsForMarket(all, listingMarket);
    if (group.length === 0) continue;

    const picked = pickNextVariant(group, rotation, (r) => r.variantId) ?? group[0];
    const extras = {
      markets: mk,
      marketKey: listingMarket ?? picked.market,
      listingState: listing?.state ?? null,
      variant: picked.label,
      channel: "email" as const,
      leadSection: picked.leadSection,
      office: listing?.brokerName ?? null,
    };
    const seed = partSeed({ agentId: seedAgentId, phone: seedPhone, presetId: picked.presetId });
    const expanded = await expandPartsForSeed([picked.subject ?? "", picked.body], seed);
    if (!expanded.ok) {
      const error = expanded.errors.join("; ");
      presets.push({
        presetId: picked.presetId,
        presetName: picked.presetName,
        variantId: picked.variantId,
        variantLabel: picked.label,
        text: error,
        subject: error,
        error,
        attachments: attachmentsForMarket(picked.attachments, picked.market),
        type: picked.presetType,
        recommended: picked.presetId === recommendedPresetId,
        blank: picked.protected,
      });
      continue;
    }
    const [expandedSubject, expandedBody] = expanded.texts;
    const rendered = listingContext
      ? tryRenderMessageBody(
          expandedBody,
          listingContext.agentName,
          listingContext.address,
          listingContext.city,
          null,
          null,
          extras
        )
      : null;
    const renderedSubject = listingContext ? tryRenderSubject(expandedSubject, listingContext.agentName, extras) : null;

    presets.push({
      presetId: picked.presetId,
      presetName: picked.presetName,
      variantId: picked.variantId,
      variantLabel: picked.label,
      text: rendered ? ("text" in rendered ? rendered.text : rendered.error) : expandedBody,
      subject: renderedSubject ? ("text" in renderedSubject ? renderedSubject.text : renderedSubject.error) : expandedSubject,
      error:
        (rendered && "error" in rendered ? rendered.error : undefined) ??
        (renderedSubject && "error" in renderedSubject ? renderedSubject.error : undefined),
      attachments: attachmentsForMarket(picked.attachments, picked.market),
      type: picked.presetType,
      recommended: picked.presetId === recommendedPresetId,
      blank: picked.protected,
    });
  }

  // Add AI Draft preset for listing context (same pattern as SMS)
  if (listingContext) {
    if (aiPreset) {
      presets.push({
        presetId: aiPreset.id,
        presetName: aiPreset.name,
        variantId: AI_DRAFT_VARIANT_SENTINEL,
        variantLabel: "AI",
        text: "",
        subject: "",
        recommended: recommendedPresetId === aiPreset.id,
      });
    }
  }

  return { presets };
}

const CRITERIA_COLUMNS = {
  protected: messagePresets.protected,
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
};

async function getAiEmailPreset(type: PresetType) {
  const [preset] = await db
    .select({ id: messagePresets.id, name: messagePresets.name, ...CRITERIA_COLUMNS })
    .from(messagePresets)
    .where(
      and(
        eq(messagePresets.type, type),
        eq(messagePresets.channel, "email"),
        eq(messagePresets.aiGenerated, true),
        eq(messagePresets.enabled, true),
        isNull(messagePresets.archivedAt)
      )
    );
  return preset ?? null;
}


/**
 * Drafts an AI email for a listing — called on demand when user selects
 * "AI Draft" from the email preset dropdown in SendContactDialog.
 */
export async function draftAiEmailPresetOption(
  listingId: string,
  type: PresetType,
  instruction?: string
): Promise<PresetOption | null> {
  const [listing] = await db.select().from(listings).where(eq(listings.id, listingId));
  if (!listing) return null;
  const ageDays = listingAgeDays(listing.listedAt, listing.foundAt);
  return buildAiEmailDraftOption(listingId, type, listing, ageDays, await getMarkets(), instruction);
}

/**
 * Drafts and returns the AI email option, or null on failure. Like the SMS
 * counterpart, this is one-off content drafted when the user selects AI Draft,
 * not eagerly on every dialog open.
 */
async function buildAiEmailDraftOption(
  listingId: string,
  type: PresetType,
  listing: Listing,
  ageDays: number,
  mk: MarketIndex,
  instruction?: string
): Promise<PresetOption | null> {
  const [preset] = await db
    .select({ id: messagePresets.id, name: messagePresets.name })
    .from(messagePresets)
    .where(
      and(
        eq(messagePresets.type, type),
        eq(messagePresets.channel, "email"),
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

  let bookingValue: number | null = null;
  if (listing.bookingId) {
    const [row] = await db
      .select({ total: sum(bookingLineItems.amount) })
      .from(bookingLineItems)
      .where(eq(bookingLineItems.bookingId, listing.bookingId));
    bookingValue = row?.total != null ? Number(row.total) : null;
  }

  // Use draftEmailMessage like SMS does with draftMessage
  const draftOutput = await draftEmailMessage({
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

  if (!draftOutput) return null;

  return {
    presetId: preset.id,
    presetName: preset.name,
    variantId: AI_DRAFT_VARIANT_SENTINEL,
    variantLabel: "AI",
    text: draftOutput.body,
    subject: draftOutput.subject,
    recommended: false,
  };
}

export interface SendListingEmailInput {
  listingId: string;
  type: PresetType;
  presetId: string;
  variantId: string;
  agentEmail: string;
  agentName: string | null;
  subject: string;
  body: string;
}

/**
 * Listing-scoped counterpart to sendComposeEmail, for the per-listing Send
 * email dialog — same send-first-log-on-success order (a real SMTP call,
 * unlike sms:'s client-side deep link, can fail server-side), but also
 * applies the same listing-status side effect sendMessage (SMS) does:
 * initial outreach moves the lead to "contacted". The email address is
 * always whatever's in the dialog when Send is clicked — pre-filled from
 * the agent's email if known, but editable/fillable either way (this
 * listing's agent might not have an email on file yet). On success, that
 * address gets attached to the listing's agent the same way
 * sendComposeEmail attaches one to a standalone Compose send — see
 * touchAgentEmailContact below for exactly how.
 */
export async function sendListingEmail(input: SendListingEmailInput): Promise<{ error?: string }> {
  const email = normalizeEmail(input.agentEmail);
  const subjectInput = input.subject.trim();
  let bodyInput = input.body.trim();
  if (!EMAIL_RE.test(email)) return { error: "Enter a valid email address" };
  if (!subjectInput) return { error: "Subject is required" };
  if (!bodyInput) return { error: "Message body is required" };
  const [listing] = await db
    .select({
      agentId: listings.agentId,
      agentPhone: listings.agentPhone,
      address: listings.address,
      city: listings.city,
      state: listings.state,
      brokerName: listings.brokerName,
    })
    .from(listings)
    .where(eq(listings.id, input.listingId));
  const mk = await getMarkets();
  const market = listing ? mk.marketFor(listing) : null;
  const seed = partSeed({
    agentId: listing?.agentId ?? null,
    phone: listing?.agentPhone ?? input.agentEmail,
    presetId: input.presetId,
  });
  const expandedInputs = await expandPartsForSeed([subjectInput, bodyInput], seed);
  if (!expandedInputs.ok) return { error: expandedInputs.errors.join("; ") };
  const expandedSubject = expandedInputs.texts[0];
  const expandedBody = expandedInputs.texts[1];
  let portfolioLink: string | null = null;
  if (expandedBody.includes(PORTFOLIO_LINK_MARKER)) {
    // {{portfolioLink}}: the listing's agent's page, else whoever has this address.
    const [byEmail] = listing?.agentId ? [] : await db.select({ id: agents.id }).from(agents).where(eq(agents.email, email));
    const linkAgentId = listing?.agentId ?? byEmail?.id ?? null;
    if (!linkAgentId) return { error: noPortfolioLinkMessage(input.agentName) };
    const link = await portfolioLinkForAgent(linkAgentId);
    if ("error" in link) return { error: link.error };
    portfolioLink = link.url;
  }
  const extras = {
    markets: mk,
    marketKey: market,
    listingState: listing?.state ?? null,
    channel: "email" as const,
    office: listing?.brokerName ?? null,
    portfolioLink,
  };
  const renderedSubject = tryRenderSubject(expandedSubject, input.agentName, extras);
  if ("error" in renderedSubject) return { error: renderedSubject.error };
  const renderedBody = tryRenderMessageBody(expandedBody, input.agentName, listing?.address ?? null, listing?.city ?? null, null, null, extras);
  if ("error" in renderedBody) return { error: renderedBody.error };
  const subject = renderedSubject.text.trim();
  const body = renderedBody.text.trim();
  if (!subject) return { error: "Subject is required" };
  if (!body) return { error: "Message body is required" };

  const [preset] = await db
    .select({ attachments: messagePresets.attachments, pitchesListing: messagePresets.pitchesListing })
    .from(messagePresets)
    .where(eq(messagePresets.id, input.presetId));

  try {
    await sendEmail({
      to: email,
      toName: input.agentName,
      subject,
      text: body,
      ...(await emailFilesFor(input.variantId, preset?.attachments)),
    });
  } catch (err) {
    console.error("sendListingEmail: SMTP send failed", err);
    return { error: "Failed to send — check the address and try again." };
  }

  const now = new Date();

  // If this is an AI draft, materialize it as a variant now (same as SMS)
  let resolvedVariantId = input.variantId;
  if (input.variantId === AI_DRAFT_VARIANT_SENTINEL) {
    const [variant] = await db
      .insert(messagePresetVariants)
      .values({
        presetId: input.presetId,
        label: `AI · ${now.toLocaleDateString()}`,
        subject,
        body,
        // A one-off send kept for its stats, never a template to rotate. The
        // queue files these under a regular preset, where enabled meant the
        // compose page started offering someone else's email (2026-11-10).
        enabled: false,
      })
      .returning({ id: messagePresetVariants.id });
    resolvedVariantId = variant.id;
  }

  const [lead] = await db
    .update(listings)
    .set({
      contactedAt: now,
      statusChangedAt: now,
      // See messagePresets.pitchesListing.
      ...(input.type === "initial_outreach"
        ? { status: preset?.pitchesListing === false ? ("outreach" as const) : ("contacted" as const) }
        : {}),
    })
    .where(eq(listings.id, input.listingId))
    .returning({ agentPhone: listings.agentPhone, agentName: listings.agentName });

  const agentId = lead ? await touchAgentEmailContact(input.listingId, lead.agentPhone, lead.agentName, email) : null;

  const partPicks = await partPicksForMessageSend({
    presetId: input.presetId,
    variantId: resolvedVariantId,
    agentId: listing?.agentId ?? null,
    phone: listing?.agentPhone ?? input.agentEmail,
  });
  await db.insert(messageSends).values({
    listingId: input.listingId,
    agentId,
    presetId: input.presetId,
    variantId: resolvedVariantId,
    type: input.type,
    channel: "email",
    sentAt: now,
    body,
    recipientName: input.agentName,
    partPicks,
  });

  revalidatePath("/");
  revalidatePath("/messaging");
  revalidatePath("/agents");

  return {};
}

/**
 * Like touchAgentContact (src/app/actions.ts), but also attaches the email
 * address this send actually used — the one gap that action has no reason
 * to cover, since SMS never carries an email. Phone stays the primary
 * match key when the listing has one (that's this app's canonical agent
 * identity); email only fills in when that agent doesn't already have one,
 * and never overwrites a different email already on file, or one that
 * already belongs to a different agent row (the column is unique) — those
 * cases just skip the email write and fall through to the same contact-
 * tracking update touchAgentContact does. Falls back to matching/creating
 * by email alone on the rare listing with no agentPhone at all, mirroring
 * sendComposeEmail's standalone resolution.
 */
async function touchAgentEmailContact(
  listingId: string,
  rawAgentPhone: string | null,
  rawAgentName: string | null,
  email: string
): Promise<string | null> {
  const now = new Date();
  const agentPhone = rawAgentPhone ? normalizePhone(rawAgentPhone) : null;
  const agentName = rawAgentName ? normalizeName(rawAgentName) : null;

  if (!agentPhone) {
    const [existing] = await db.select({ id: agents.id }).from(agents).where(eq(agents.email, email));
    if (existing) {
      await db
        .update(agents)
        .set({ name: agentName ?? undefined, lastContactedAt: now, lastContactedListingId: listingId })
        .where(eq(agents.id, existing.id));
      return existing.id;
    }
    const [inserted] = await db
      .insert(agents)
      .values({ email, name: agentName, lastContactedAt: now, lastContactedListingId: listingId })
      .returning({ id: agents.id });
    return inserted.id;
  }

  const [existingByPhone] = await db.select().from(agents).where(eq(agents.phone, agentPhone));
  const [emailOwner] = await db.select({ id: agents.id }).from(agents).where(eq(agents.email, email));
  const emailIsFree = !emailOwner || emailOwner.id === existingByPhone?.id;

  if (existingByPhone) {
    await db
      .update(agents)
      .set({
        name: agentName ?? existingByPhone.name,
        lastContactedAt: now,
        lastContactedListingId: listingId,
        email: existingByPhone.email ?? (emailIsFree ? email : null),
      })
      .where(eq(agents.id, existingByPhone.id));
    return existingByPhone.id;
  }

  const [inserted] = await db
    .insert(agents)
    .values({
      phone: agentPhone,
      email: emailIsFree ? email : null,
      name: agentName,
      lastContactedAt: now,
      lastContactedListingId: listingId,
    })
    .onConflictDoUpdate({
      target: agents.phone,
      set: { name: agentName, lastContactedAt: now, lastContactedListingId: listingId },
    })
    .returning({ id: agents.id });
  return inserted.id;
}

export interface SendComposeEmailInput {
  name: string;
  email: string;
  type: PresetType;
  presetId: string;
  variantId: string;
  subject: string;
  body: string;
}

/**
 * Sends first, writes to the DB only on success — inverted from sendMessage
 * (SMS)'s order, since an actual SMTP call can fail server-side, unlike an
 * sms: deep link which can't meaningfully fail client-side. On success:
 * resolves the target agent by exact email match (this also covers a
 * fuzzy-matched agent explicitly merged moments earlier via
 * mergeAgentEmail — merging sets the email column live, so by send time
 * it's already an exact match here, no separate branch needed) or else
 * creates a new agent row — and always logs a messageSends row with no
 * listingId, so this shows up in the same A/B stats as SMS sends.
 */
export async function sendComposeEmail(input: SendComposeEmailInput): Promise<{ error?: string }> {
  const name = input.name.trim() ? normalizeName(input.name) : "";
  const email = normalizeEmail(input.email);
  const subjectInput = input.subject.trim();
  const bodyInput = input.body.trim();

  if (!name) return { error: "Name is required" };
  if (!EMAIL_RE.test(email)) return { error: "Enter a valid email address" };
  if (!subjectInput) return { error: "Subject is required" };
  if (!bodyInput) return { error: "Message body is required" };
  const [known] = await db.select({ id: agents.id }).from(agents).where(eq(agents.email, email));
  const seed = partSeed({ agentId: known?.id ?? null, phone: email, presetId: input.presetId });
  const expandedInputs = await expandPartsForSeed([subjectInput, bodyInput], seed);
  if (!expandedInputs.ok) return { error: expandedInputs.errors.join("; ") };
  const expandedSubject = expandedInputs.texts[0];
  const expandedBody = expandedInputs.texts[1];
  let portfolioLink: string | null = null;
  if (expandedBody.includes(PORTFOLIO_LINK_MARKER)) {
    if (!known?.id) return { error: noPortfolioLinkMessage(name) };
    const link = await portfolioLinkForAgent(known.id);
    if ("error" in link) return { error: link.error };
    portfolioLink = link.url;
  }
  const renderedSubject = tryRenderSubject(expandedSubject, name, { channel: "email", portfolioLink });
  if ("error" in renderedSubject) return { error: renderedSubject.error };
  const renderedBody = tryRenderMessageBody(expandedBody, name, null, null, null, null, { channel: "email", portfolioLink });
  if ("error" in renderedBody) return { error: renderedBody.error };
  const subject = renderedSubject.text.trim();
  const body = renderedBody.text.trim();
  if (!subject) return { error: "Subject is required" };
  if (!body) return { error: "Message body is required" };
  const textError = checkRenderedText(body, "Message");
  if (textError) return { error: textError };

  const [preset] = await db
    .select({ attachments: messagePresets.attachments })
    .from(messagePresets)
    .where(eq(messagePresets.id, input.presetId));

  try {
    await sendEmail({
      to: email,
      toName: name,
      subject,
      text: body,
      ...(await emailFilesFor(input.variantId, preset?.attachments)),
    });
  } catch (err) {
    console.error("sendComposeEmail: SMTP send failed", err);
    return { error: "Failed to send — check the address and try again." };
  }

  const now = new Date();
  const [exactMatch] = await db.select({ id: agents.id }).from(agents).where(eq(agents.email, email));

  let agentId: string;
  if (exactMatch) {
    await db.update(agents).set({ name, lastContactedAt: now }).where(eq(agents.id, exactMatch.id));
    agentId = exactMatch.id;
  } else {
    const [inserted] = await db
      .insert(agents)
      .values({ email, name, lastContactedAt: now })
      .returning({ id: agents.id });
    agentId = inserted.id;
  }

  const partPicks = await partPicksForMessageSend({
    presetId: input.presetId,
    variantId: input.variantId,
    agentId: known?.id ?? null,
    phone: email,
  });
  await db.insert(messageSends).values({
    listingId: null,
    agentId,
    presetId: input.presetId,
    variantId: input.variantId,
    type: input.type,
    channel: "email",
    sentAt: now,
    body,
    recipientName: name,
    partPicks,
  });

  revalidatePath("/messaging");
  revalidatePath("/agents");

  return {};
}
