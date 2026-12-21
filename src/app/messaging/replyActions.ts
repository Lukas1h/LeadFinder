"use server";

// The Message history detail card: what was sent, to whom, about which
// listing, and one-tap handling of the reply — "send samples", "keep in
// touch", or "declined". Replaces sending a screenshot to the assistant to log
// a reply, then opening the agent, adding their email and picking the
// follow-up template by hand.

import { pickNextVariant, rotationSendCounts } from "@/lib/variantRotation";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  listings,
  messagePresets,
  messagePresetVariants,
  messageSends,
  portfolioLinks,
  type Agent,
  type AgentRelationshipStatus,
  type Listing,
  type MessageChannel,
  type MessageResult,
  type PresetType,
} from "@/db/schema";
import { and, count, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { attachmentMetaSql, attachmentsForMarket, withContentTypes, type AttachmentMeta } from "@/lib/attachments";
import { variantsForMarket, type Market, type MarketIndex } from "@/lib/markets";
import { getMarkets } from "@/lib/marketsData";
import { withDriveLines, type WithDriveLines } from "@/lib/driveLines";
import { agentMarkets } from "@/lib/agentMarket";
import { resolvePendingInteraction, startPendingInteraction } from "@/app/agents/interactionActions";
import { revalidatePath } from "next/cache";
import { sendEmail } from "@/lib/mailer";
import { portfolioLinkForAgent } from "@/lib/portfolioLinkEmail";
import {
  PHOTOS_MARKER,
  PHOTOS_SLOT,
  PORTFOLIO_LINK_MARKER,
  PORTFOLIO_LINK_PLACEHOLDER,
  tryRenderMessageBody,
  tryRenderSubject,
  checkRenderedText,
} from "@/lib/messageTemplate";
import { recentWorkLine } from "@/lib/recentWork";
import { emailFilesFor, splitEmailFiles } from "@/lib/emailPhotos";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import {
  expandPartsForSeed,
  partPicksOrNull,
  partSeed,
  variantPartTexts,
} from "@/lib/template/parts";
import { noPortfolioLinkMessage } from "@/lib/portfolioLink";
import { normalizeEmail, EMAIL_RE } from "@/lib/normalize";
import { coldFollowUpSince, setAgentRelationshipStatus } from "@/lib/agentIdentity";
import type { FrozenAttachment } from "@/lib/autoReply/types";

export interface SendDetail {
  id: string;
  channel: MessageChannel;
  type: PresetType;
  sentAt: Date;
  respondedAt: Date | null;
  result: MessageResult;
  presetName: string;
  /** What went out. Sends from before 2026-10-19 didn't store it, so those show the template re-rendered. */
  text: string;
  /** The name the message greeted, which can differ from agent.name when two people share a number. */
  recipientName: string | null;
  agent: Agent | null;
  /** With the drive lines its ListingRow modal shows, computed on the server. */
  listing: WithDriveLines<Listing> | null;
  /** The template's quick actions, in order (see messagePresets.quickActionPresetIds). */
  quickActions: QuickAction[];
}

/**
 * The "Portfolio link" SMS template is identified by its stable system_key,
 * never its display name: Lukas renames templates freely, and a name lookup
 * silently broke sends after a rename. Its quick action opens the builder,
 * whose "Text it" sends it.
 */
const PORTFOLIO_PRESET_SYSTEM_KEY = "Portfolio link";
/**
 * Its twin for a page built around one of his shoots (content.featuredBookingId,
 * the yes to a cold "can I share a few pics from it?"), whose second text talks
 * about that shoot. Falls back to "Portfolio link" when missing or off. Also a
 * stable system_key, not a name.
 */
const FEATURED_PORTFOLIO_PRESET_SYSTEM_KEY = "Portfolio link: featured shoot";

/** One button on a sent message: another template, ready to go to the same agent. */
export interface QuickAction {
  presetId: string;
  name: string;
  /** The preset's stable system_key (null for old presets): code matches this, never the name. */
  systemKey: string | null;
  /** An email is sent by the server; a text opens Messages with this filled in. */
  channel: MessageChannel;
  variantId: string;
  /** The body as it reads for this agent and listing. */
  text: string;
  /**
   * Every text to send for an sms action (first included, links split), so a
   * template's extra messages aren't lost. Absent for emails.
   */
  messages?: string[];
  subject: string | null;
  /** No bytes: the phone fetches each file when it builds the text. */
  attachments: AttachmentMeta[];
  /**
   * Set for "Portfolio link": the button opens the portfolio builder for this
   * agent instead of a text. The builder's "Text it" sends the two texts
   * (recordPortfolioLinkText) once a link exists.
   */
  builderHref: string | null;
  /** An email with {{portfolioLink}}: the phone shows the Create portfolio step before it sends. */
  usesPortfolioLink: boolean;
  /** Set when the template can't render; text holds the error and the action must not send. */
  error?: string;
}

/**
 * The enabled variant that is next in the weighted rotation (pickNextVariant),
 * the same one as the send dialogs. With a market, a template's variants written
 * for that market are used when it has any (variantsForMarket), so a Portland
 * agent gets the Portland prices and pricing sheet.
 */
async function nextVariants(presetIds: string[], market: Market | null = null) {
  if (presetIds.length === 0)
    return new Map<
      string,
      { id: string; label: string; subject: string | null; body: string; moreMessages: string[]; market: string | null }
    >();
  const rows = await db
    .select({
      id: messagePresetVariants.id,
      presetId: messagePresetVariants.presetId,
      label: messagePresetVariants.label,
      subject: messagePresetVariants.subject,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      inlinePhotos: messagePresetVariants.inlinePhotos,
      market: messagePresetVariants.market,
    })
    .from(messagePresetVariants)
    .where(and(inArray(messagePresetVariants.presetId, presetIds), eq(messagePresetVariants.enabled, true)));
  const variants = presetIds.flatMap((id) => variantsForMarket(rows.filter((v) => v.presetId === id), market));
  if (variants.length === 0) return new Map();
  const rotation = await rotationSendCounts();
  const next = new Map<string, (typeof variants)[number]>();
  for (const presetId of presetIds) {
    const picked = pickNextVariant(variants.filter((v) => v.presetId === presetId), rotation, (v) => v.id);
    if (picked) next.set(presetId, picked);
  }
  return next;
}

/**
 * A template's quick actions, rendered for one agent. One that has been
 * switched off, archived or left with no variant is dropped rather than shown
 * as a button that can't work.
 */
async function loadQuickActions(
  mk: MarketIndex,
  presetIds: string[],
  who: {
    agentId: string | null;
    agentName: string | null;
    phone?: string | null;
    address: string | null;
    city: string | null;
    state: string | null;
  },
  market: Market | null = null
): Promise<QuickAction[]> {
  if (presetIds.length === 0) return [];
  const [presets, variants] = await Promise.all([
    db
      .select({
        id: messagePresets.id,
        name: messagePresets.name,
        systemKey: messagePresets.systemKey,
        channel: messagePresets.channel,
        attachments: attachmentMetaSql,
      })
      .from(messagePresets)
      .where(and(inArray(messagePresets.id, presetIds), eq(messagePresets.enabled, true))),
    nextVariants(presetIds, market),
  ]);
  const byId = new Map(presets.map((p) => [p.id, p]));
  // {{recentWork}} needs a DB lookup, shared by every quick action since it
  // only depends on the agent's city, not the preset.
  const recentWork = await recentWorkLine(who.city, mk);
  // An email's {{portfolioLink}} preview shows the newest link that will go
  // out — or the sentence its send would fail with. It is never made here.
  const portfolio = who.agentId ? await portfolioLinkForAgent(who.agentId) : { error: noPortfolioLinkMessage(who.agentName) };
  const portfolioPreview = "url" in portfolio ? portfolio.url : portfolio.error;
  return (
    await Promise.all(
      presetIds.map(async (id) => {
        const preset = byId.get(id);
        const variant = variants.get(id);
        if (!preset || !variant) return [];
        // "Portfolio link" opens the builder: no agent, nothing to build for.
        const opensBuilder = preset.systemKey === PORTFOLIO_PRESET_SYSTEM_KEY;
        if (opensBuilder && !who.agentId) return [];
        const files = splitEmailFiles(attachmentsForMarket(withContentTypes(preset.attachments), variant.market), variant.inlinePhotos);
        const rawTexts = variantPartTexts(variant);
        const expanded = await expandPartsForSeed(
          rawTexts,
          partSeed({ agentId: who.agentId, phone: who.phone ?? null, presetId: preset.id })
        );
        const expansionError = expanded.ok ? undefined : expanded.errors.join("; ");
        const subjectTemplate = expanded.ok ? expanded.texts[0] : (variant.subject ?? "");
        const bodyTemplate = expanded.ok ? expanded.texts[1] : variant.body;
        const moreTemplates = expanded.ok
          ? expanded.texts
              .slice(2)
              .filter((_, index) => (variant.moreMessages?.[index] ?? "").trim().length > 0)
          : [];
        // A preview never creates the page. An sms preview with no page yet
        // renders the placeholder sentinel itself: the thread send
        // path creates the page on send and swaps the URL in, and the
        // composer paths refuse a placeholder instead of sending it.
        const smsPortfolioLink =
          preset.channel === "sms"
            ? "url" in portfolio
              ? portfolio.url
              : [bodyTemplate, ...moreTemplates].some((template) => template.includes(PORTFOLIO_LINK_MARKER))
                ? PORTFOLIO_LINK_PLACEHOLDER
                : null
            : null;
        const extras = {
          markets: mk,
          marketKey: market,
          listingState: who.state,
          variant: variant.label,
          channel: preset.channel,
          portfolioLink: preset.channel === "email" ? portfolioPreview : smsPortfolioLink,
          recentWork,
          // A preview: show how many photos go in the body, not the send marker.
          photos: files.inlinePhotos.length > 0 ? `[${files.inlinePhotos.length} photos shown here]` : "",
        };
        const rendered = expansionError
          ? { error: expansionError }
          : tryRenderMessageBody(
              bodyTemplate,
              who.agentName,
              who.address,
              who.city,
              null,
              null,
              extras
            );
        // Sms actions carry the variant's whole list (body, then moreMessages,
        // each rendered, links split); any message failing fails the action.
        let messages: string[] | undefined;
        let messagesError: string | undefined = expansionError;
        if (preset.channel === "sms" && !messagesError && "text" in rendered) {
          const parts: string[] = [];
          for (const template of moreTemplates) {
            const extra = tryRenderMessageBody(template, who.agentName, who.address, who.city, null, null, extras);
            if ("error" in extra) {
              messagesError = extra.error;
              break;
            }
            parts.push(extra.text);
          }
          if (!messagesError) messages = splitLinkMessages([rendered.text, ...parts]);
        }
        const renderedSubject = expansionError
          ? { error: expansionError }
          : variant.subject
            ? tryRenderSubject(subjectTemplate, who.agentName, extras)
            : null;
        return [
          {
            presetId: preset.id,
            name: preset.name,
            systemKey: preset.systemKey,
            channel: preset.channel,
            variantId: variant.id,
            text: messagesError ? messagesError : "text" in rendered ? rendered.text : rendered.error,
            messages,
            subject: renderedSubject ? ("text" in renderedSubject ? renderedSubject.text : renderedSubject.error) : null,
            attachments: files.attachments,
            builderHref: opensBuilder ? `/portfolio-links/new?agent=${who.agentId}` : null,
            usesPortfolioLink: preset.channel === "email" && bodyTemplate.includes(PORTFOLIO_LINK_MARKER),
            error:
              messagesError ??
              ("error" in rendered ? rendered.error : undefined) ??
              (renderedSubject && "error" in renderedSubject ? renderedSubject.error : undefined),
          },
        ];
      })
    )
  ).flat();
}

export async function getSendDetail(sendId: string): Promise<SendDetail | null> {
  const [row] = await db
    .select({
      send: messageSends,
      presetName: messagePresets.name,
      quickActionPresetIds: messagePresets.quickActionPresetIds,
      body: messagePresetVariants.body,
      agent: agents,
      listing: listings,
    })
    .from(messageSends)
    .innerJoin(messagePresets, eq(messageSends.presetId, messagePresets.id))
    .innerJoin(messagePresetVariants, eq(messageSends.variantId, messagePresetVariants.id))
    .leftJoin(agents, eq(messageSends.agentId, agents.id))
    .leftJoin(listings, eq(messageSends.listingId, listings.id))
    .where(eq(messageSends.id, sendId));
  if (!row) return null;

  const who = {
    agentId: row.agent?.id ?? null,
    agentName: greetingName(row.send, row.agent?.name, row.listing?.agentName),
    phone: row.agent?.phone ?? row.agent?.email ?? row.listing?.agentPhone ?? null,
    address: row.listing?.address ?? null,
    city: row.listing?.city ?? row.agent?.homeCity ?? null,
    state: row.listing?.state ?? null,
  };
  const mk = await getMarkets();
  const market = row.listing ? mk.marketFor(row.listing) : row.agent ? await agentMarket(row.agent.id) : null;
  const quickActions = await loadQuickActions(mk, row.quickActionPresetIds, who, market);

  let renderedFallback: { text: string } | { error: string } | null = null;
  if (!row.send.body) {
    const expandedFallback = await expandPartsForSeed(
      [row.body],
      partSeed({ agentId: who.agentId, phone: who.phone, presetId: row.send.presetId })
    );
    renderedFallback = expandedFallback.ok
      ? tryRenderMessageBody(
          expandedFallback.texts[0],
          who.agentName,
          who.address,
          who.city,
          null,
          null,
          { markets: mk, marketKey: market, listingState: who.state, channel: row.send.channel }
        )
      : { error: expandedFallback.errors.join("; ") };
  }
  return {
    id: row.send.id,
    channel: row.send.channel,
    type: row.send.type,
    sentAt: row.send.sentAt,
    respondedAt: row.send.respondedAt,
    result: row.send.result,
    presetName: row.presetName,
    text: row.send.body ?? (renderedFallback && "text" in renderedFallback ? renderedFallback.text : renderedFallback?.error ?? ""),
    recipientName: who.agentName,
    agent: row.agent,
    listing: row.listing ? withDriveLines(row.listing, mk) : null,
    quickActions,
  };
}

type ReplyKind = "samples" | "keep_in_touch" | "declined";

/** Past clients keep their status whatever one reply says. */
const CLIENT_STATUSES: AgentRelationshipStatus[] = ["worked_once", "regular"];

/**
 * Records that the agent replied to this send: an inbound row in their
 * history, respondedAt on the send itself (not just their latest one), and
 * the status changes the reply implies. A reply makes a cold agent warm;
 * "interested" is for someone asking more than "sure, send them".
 *
 * Except when a cold follow-up text went out after the send: then the reply is
 * answering that text, not this one, and respondedAt stays unset
 * (coldFollowUpSince in lib/agentIdentity.ts).
 */
async function recordReply(
  send: { id: string; channel: MessageChannel; listingId: string | null },
  agent: Agent,
  kind: ReplyKind,
  note: string
) {
  const now = new Date();
  const [current] = await db
    .select({ respondedAt: messageSends.respondedAt, sentAt: messageSends.sentAt })
    .from(messageSends)
    .where(eq(messageSends.id, send.id));
  // A second quick action on the same message (photos, then the vCard) is
  // still answering the one reply, so it isn't logged as another.
  if (kind === "samples" && current?.respondedAt) return;

  // A cold follow-up text that went out after this send and before now is what
  // they're answering, so this send stays unanswered (see coldFollowUpSince).
  // The reply itself is still logged, and still warms them up.
  const creditsSend = current ? !(await coldFollowUpSince(agent.id, current.sentAt, now)) : false;

  await db.insert(agentInteractions).values({
    agentId: agent.id,
    listingId: send.listingId,
    channel: send.channel === "email" ? "email" : "text",
    direction: "inbound",
    note,
    occurredAt: now,
    source: "app",
  });

  await db
    .update(messageSends)
    .set({
      ...(current?.respondedAt || !creditsSend ? {} : { respondedAt: now }),
      ...(kind === "declined" ? { result: "declined" as const } : {}),
    })
    .where(eq(messageSends.id, send.id));

  if (kind === "declined") {
    if (!CLIENT_STATUSES.includes(agent.relationshipStatus)) await setAgentRelationshipStatus(agent.id, "declined");
  } else if (
    agent.relationshipStatus === "cold" ||
    agent.relationshipStatus === "declined" ||
    agent.relationshipStatus === "ignored"
  ) {
    await setAgentRelationshipStatus(agent.id, "warm");
  }

  if (send.listingId) {
    if (kind === "declined") {
      await db
        .update(listings)
        .set({ status: "declined", statusChangedAt: now })
        // An "outreach" listing was never pursued, so the no is the agent's
        // (recorded above), not the property's.
        .where(
          and(
            eq(listings.id, send.listingId),
            inArray(listings.status, ["new", "saved", "contacted", "replied", "quoted"])
          )
        );
    } else {
      await db
        .update(listings)
        .set({ status: "replied", statusChangedAt: now })
        .where(and(eq(listings.id, send.listingId), inArray(listings.status, ["new", "saved", "contacted"])));
    }
  }
}

function revalidateAll() {
  revalidatePath("/messaging");
  revalidatePath("/agents");
  revalidatePath("/");
}

/** The market an agent works in (lib/agentMarket.ts), for a conversation with no listing. */
async function agentMarket(agentId: string): Promise<Market | null> {
  return (await agentMarkets([agentId])).get(agentId) ?? null;
}

/** The market a conversation is in: its listing's, else the agent's. Matches getSendDetail's quick actions. */
async function sendMarket(
  mk: MarketIndex,
  row: NonNullable<Awaited<ReturnType<typeof loadSend>>>
): Promise<Market | null> {
  if (row.listingCity != null || row.listingState != null) {
    return mk.marketFor({ city: row.listingCity, state: row.listingState });
  }
  return row.agent ? agentMarket(row.agent.id) : null;
}

async function loadSend(sendId: string) {
  const [row] = await db
    .select({
      send: messageSends,
      agent: agents,
      quickActionPresetIds: messagePresets.quickActionPresetIds,
      listingAgentName: listings.agentName,
      address: listings.address,
      listingCity: listings.city,
      listingState: listings.state,
      // No listing on the send (a cold text): where the agent mostly lists.
      city: sql<string | null>`coalesce(${listings.city}, ${agents.homeCity})`,
    })
    .from(messageSends)
    .innerJoin(messagePresets, eq(messageSends.presetId, messagePresets.id))
    .leftJoin(agents, eq(messageSends.agentId, agents.id))
    .leftJoin(listings, eq(messageSends.listingId, listings.id))
    .where(eq(messageSends.id, sendId));
  return row ?? null;
}

/**
 * Who a follow-up to this send should greet: whoever the first message did.
 * Two people can share one number (a teammate's cell on a listing), so the
 * linked agent record isn't always the person the conversation is with.
 * Older sends didn't store it; a listing's texts and emails were written to
 * the listing's agent name, so that's the better guess for those.
 */
function greetingName(
  send: { recipientName: string | null },
  agentName: string | null | undefined,
  listingAgentName: string | null | undefined
): string | null {
  return send.recipientName ?? listingAgentName ?? agentName ?? null;
}

/** "Keep in touch" or "Declined": logs the reply, no message goes out. */
export async function markSendReply(
  sendId: string,
  kind: "keep_in_touch" | "declined"
): Promise<{ error?: string }> {
  const row = await loadSend(sendId);
  if (!row?.agent) return { error: "This message has no agent attached" };
  await recordReply(
    row.send,
    row.agent,
    kind,
    kind === "declined" ? "Replied: not interested." : "Replied: not right now, keep in touch."
  );
  revalidateAll();
  return {};
}

/**
 * How an email quick action goes out, beyond the template: the address
 * (typed or pasted, forgiving: "Sure! jane@x.com" still finds it; blank =
 * the one on file), `portfolioLinkId` (the link the phone's Create portfolio
 * step made or saved — validated, though {{portfolioLink}} always resolves to
 * the agent's newest existing link), and the variant a preview showed, so the
 * send matches it.
 */
/**
 * An auto-reply email step, frozen when the candidate was rendered: its
 * preset name/subject/body/to and files are sent exactly as stored, with no
 * preset or variant read at send time. `body` may still carry the
 * PORTFOLIO_LINK_PLACEHOLDER sentinel (no page existed at render time); the
 * send creates/finds the page then, like every other send path.
 */
export interface FrozenQuickActionEmail {
  presetId: string;
  variantId: string;
  presetName: string;
  presetType?: PresetType;
  recipientName?: string | null;
  subject: string;
  body: string;
  to: string;
  attachments: FrozenAttachment[];
  inlinePhotos?: FrozenAttachment[];
  /** Which {{> part}} versions the frozen text used (null/absent when none). */
  partPicks?: Record<string, string> | null;
}

/**
 * The frozen facts an auto-reply text's after_send carries, so the bridge
 * result route can record message_sends without loading the send, preset or
 * variant again (any of which may have been edited or deleted after the run
 * was scheduled).
 */
export interface FrozenQuickActionTextRecord {
  sendId: string;
  presetId: string;
  variantId: string;
  presetName: string;
  presetType?: PresetType;
  /** What actually went out, from the frozen step. */
  body: string;
  recipientName?: string | null;
  agentId: string;
  listingId?: string | null;
  /** Which {{> part}} versions the frozen text used (null/absent when none). */
  partPicks?: Record<string, string> | null;
}

export interface QuickEmailOptions {
  email?: string | null;
  portfolioLinkId?: string | null;
  variantId?: string | null;
  /** A run step's frozen email: send exactly this, no preset/variant lookup. */
  frozen?: FrozenQuickActionEmail;
  /**
   * Send-time only: create the agent's portfolio page when the template
   * needs {{portfolioLink}} and none exists yet. Previews leave this unset
   * and keep failing with the "make one first" sentence.
   */
  createPortfolioLink?: boolean;
  /**
   * The auto-reply dispatcher: the preset is a reply template, not one of
   * the original send's quick actions, so the membership check is skipped
   * (the dispatcher only sends candidates it rendered for this agent).
   */
  fromAutoReply?: boolean;
}

/** An email quick action rendered for sending or previewing. Creates the portfolio page only on a send that asks for it. */
async function prepareQuickActionEmail(sendId: string, presetId: string, opts: QuickEmailOptions) {
  const row = await loadSend(sendId);
  if (!row?.agent) return { error: "This message has no agent attached" } as const;
  if (!opts.fromAutoReply && !row.quickActionPresetIds.includes(presetId)) return { error: "That isn't one of this template's quick actions" } as const;
  const agent = row.agent;

  const typed = (opts.email ?? "").match(/[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}/i)?.[0] ?? "";
  const email = typed ? normalizeEmail(typed) : (agent.email ?? "");
  if (!EMAIL_RE.test(email)) return { error: "That isn't a valid email address" } as const;

  const [preset] = await db
    .select({
      id: messagePresets.id,
      name: messagePresets.name,
      type: messagePresets.type,
      channel: messagePresets.channel,
      enabled: messagePresets.enabled,
      attachments: messagePresets.attachments,
    })
    .from(messagePresets)
    .where(eq(messagePresets.id, presetId));
  if (!preset || !preset.enabled) return { error: "That template is gone or switched off" } as const;
  if (preset.channel !== "email") return { error: `"${preset.name}" is a text, not an email` } as const;

  const mk = await getMarkets();
  const market = await sendMarket(mk, row);
  let variant = (await nextVariants([preset.id], market)).get(preset.id);
  if (opts.variantId && opts.variantId !== variant?.id) {
    const [pinned] = await db
      .select({ id: messagePresetVariants.id, label: messagePresetVariants.label, subject: messagePresetVariants.subject, body: messagePresetVariants.body, market: messagePresetVariants.market })
      .from(messagePresetVariants)
      .where(and(eq(messagePresetVariants.id, opts.variantId), eq(messagePresetVariants.presetId, preset.id), eq(messagePresetVariants.enabled, true)));
    if (pinned) variant = pinned;
  }
  if (!variant) return { error: `"${preset.name}" has no enabled variant` } as const;

  if (opts.portfolioLinkId) {
    const [link] = await db
      .select({ id: portfolioLinks.id })
      .from(portfolioLinks)
      .where(and(eq(portfolioLinks.id, opts.portfolioLinkId), eq(portfolioLinks.agentId, agent.id)));
    if (!link) return { error: "That portfolio link isn't theirs or is gone" } as const;
  }

  const name = greetingName(row.send, agent.name, row.listingAgentName);
  const expanded = await expandPartsForSeed(
    [variant.subject ?? "", variant.body],
    partSeed({ agentId: agent.id, phone: agent.phone ?? agent.email, presetId: preset.id })
  );
  if (!expanded.ok) return { error: expanded.errors.join("; ") } as const;
  const expandedSubject = expanded.texts[0];
  const expandedBody = expanded.texts[1];
  // {{portfolioLink}} is the agent's newest existing link. None = this exact
  // sentence as the preview error; on an actual send (createPortfolioLink)
  // the page is created now, on send.
  let portfolioLink: string | null = null;
  if (expandedBody.includes(PORTFOLIO_LINK_MARKER)) {
    const link = await portfolioLinkForAgent(agent.id);
    if ("error" in link) {
      if (!opts.createPortfolioLink) return { error: link.error } as const;
      const { ensurePortfolioLinkForAgent } = await import("@/app/portfolio-links/actions");
      const ensured = await ensurePortfolioLinkForAgent(agent.id);
      if ("error" in ensured) return { error: ensured.error } as const;
      portfolioLink = ensured.url;
    } else {
      portfolioLink = link.url;
    }
  }
  const extras = {
    markets: mk,
    marketKey: market,
    listingState: row.listingState,
    variant: variant.label,
    channel: "email" as const,
    portfolioLink,
    recentWork: await recentWorkLine(row.city, mk),
  };
  const rendered = tryRenderMessageBody(expandedBody, name, row.address, row.city, null, null, extras);
  if ("error" in rendered) return { error: rendered.error } as const;
  const renderedSubject = tryRenderSubject(expandedSubject, name, extras);
  if ("error" in renderedSubject) return { error: renderedSubject.error } as const;
  const files = await emailFilesFor(variant.id, preset.attachments);
  return {
    row,
    agent,
    preset,
    variant,
    email,
    name,
    subject: renderedSubject.text,
    body: rendered.text,
    files,
    partPicks: partPicksOrNull(expanded.picks),
  } as const;
}

/**
 * The email a quick action would send, exactly: address, subject, body (the
 * newest existing link filled in for {{portfolioLink}}, or an error when the
 * agent has none) and file names. Sends and makes nothing; pass `variantId`
 * back to the send so it matches.
 */
export async function previewQuickActionEmail(
  sendId: string,
  presetId: string,
  opts: QuickEmailOptions = {}
): Promise<{ error?: string; preview?: { to: string; subject: string; body: string; variantId: string; attachments: string[]; inlinePhotos: number } }> {
  const p = await prepareQuickActionEmail(sendId, presetId, opts);
  if ("error" in p) return { error: p.error };
  return {
    preview: {
      to: p.email,
      subject: p.subject,
      body: p.body
        .replaceAll(PHOTOS_MARKER, p.files.inlinePhotos.length > 0 ? `[${p.files.inlinePhotos.length} photos shown here]` : "")
        .replaceAll(PHOTOS_SLOT, p.files.inlinePhotos.length > 0 ? `[${p.files.inlinePhotos.length} photos shown here]` : ""),
      variantId: p.variant.id,
      attachments: p.files.attachments.map((a) => a.filename ?? "file"),
      inlinePhotos: p.files.inlinePhotos.length,
    },
  };
}

/**
 * Whether message_sends can still point at this preset and its variant. Both
 * columns are NOT NULL with FKs, so a send whose preset was deleted after the
 * run was rendered cannot be logged that way (a null fallback would need a
 * schema change). Every other part of the bookkeeping still runs.
 */
async function sendRefsExist(
  presetId: string,
  variantId: string
): Promise<{ presetId: string; variantId: string } | null> {
  const [preset] = await db.select({ id: messagePresets.id }).from(messagePresets).where(eq(messagePresets.id, presetId));
  if (!preset) return null;
  const [variant] = await db
    .select({ id: messagePresetVariants.id })
    .from(messagePresetVariants)
    .where(and(eq(messagePresetVariants.id, variantId), eq(messagePresetVariants.presetId, presetId)));
  if (!variant) return null;
  return { presetId: preset.id, variantId: variant.id };
}

/**
 * Sends a scheduled auto-reply's frozen email: the subject/body/to and files
 * captured at render time, through the same sender sendQuickActionEmail uses.
 * No preset or variant is read, so a rename/edit/delete after scheduling
 * cannot change or break the send.
 */
async function sendFrozenQuickActionEmail(
  sendId: string,
  frozen: FrozenQuickActionEmail
): Promise<{ error?: string; note?: string }> {
  const row = await loadSend(sendId);
  if (!row?.agent) return { error: "This message has no agent attached" };
  const agent = row.agent;

  // The frozen body may still say PORTFOLIO_LINK_PLACEHOLDER (no page existed
  // when the run was rendered). Create/fetch the page now, exactly like the
  // other send paths, so the sentinel never reaches the agent.
  let body = frozen.body;
  let subject = frozen.subject;
  if (body.includes(PORTFOLIO_LINK_PLACEHOLDER) || subject.includes(PORTFOLIO_LINK_PLACEHOLDER)) {
    const { ensurePortfolioLinkForAgent } = await import("@/app/portfolio-links/actions");
    const ensured = await ensurePortfolioLinkForAgent(agent.id);
    if ("error" in ensured) return { error: ensured.error };
    body = body.split(PORTFOLIO_LINK_PLACEHOLDER).join(ensured.url);
    subject = subject.split(PORTFOLIO_LINK_PLACEHOLDER).join(ensured.url);
  }
  const textError = checkRenderedText(body, "Email body");
  if (textError) return { error: textError };

  // Same address bookkeeping as a manual quick-action email: a typed address
  // that isn't on file becomes theirs unless another agent already has it.
  let emailOwner: string | null = null;
  if (agent.email !== frozen.to) {
    const [owner] = await db
      .select({ name: agents.name })
      .from(agents)
      .where(and(eq(agents.email, frozen.to), ne(agents.id, agent.id)));
    if (owner) emailOwner = owner.name ?? "another agent";
  }

  const attachments = frozen.attachments
    .filter((file) => file.dataBase64 != null)
    .map((file) => ({ filename: file.filename, content: file.dataBase64 as string }));
  const inlinePhotos = (frozen.inlinePhotos ?? [])
    .filter((file) => file.dataBase64 != null)
    .map((file) => ({
      filename: file.filename,
      content: file.dataBase64 as string,
      contentType: file.contentType ?? undefined,
    }));

  try {
    await sendEmail({
      to: frozen.to,
      toName: frozen.recipientName ?? agent.name,
      subject,
      text: body,
      attachments,
      inlinePhotos,
    });
  } catch (err) {
    console.error("sendFrozenQuickActionEmail: send failed", err);
    return { error: "Couldn't send the email — check the address and try again." };
  }

  const now = new Date();
  await db
    .update(agents)
    .set({
      lastContactedAt: now,
      ...(agent.email !== frozen.to && !emailOwner ? { email: frozen.to } : {}),
    })
    .where(eq(agents.id, agent.id));
  const refs = await sendRefsExist(frozen.presetId, frozen.variantId);
  if (refs) {
    await db.insert(messageSends).values({
      listingId: row.send.listingId,
      agentId: agent.id,
      presetId: refs.presetId,
      variantId: refs.variantId,
      type: frozen.presetType ?? "follow_up",
      channel: "email",
      sentAt: now,
      body,
      recipientName: frozen.recipientName ?? agent.name ?? null,
      partPicks: frozen.partPicks ?? null,
    });
  } else {
    console.error(
      "sendFrozenQuickActionEmail: preset/variant gone, send not logged in message_sends",
      frozen.presetId,
      frozen.variantId
    );
  }
  await recordReply(row.send, agent, "samples", `Replied: wants samples. Sent "${frozen.presetName}" to ${frozen.to}.`);

  revalidateAll();
  return emailOwner ? { note: `That email is on ${emailOwner}'s record, so it wasn't saved here` } : {};
}

/**
 * An email quick action ("Send samples"): emails that template to the agent
 * and records the reply. A typed address that isn't the one on file becomes
 * theirs (replacing it) unless another agent already has it.
 *
 * **Sends real email.** Only ever called from a button press on the message,
 * or by the auto-reply dispatcher with a frozen step.
 */
export async function sendQuickActionEmail(
  sendId: string,
  presetId: string,
  emailInput?: string,
  opts: Omit<QuickEmailOptions, "email"> = {}
): Promise<{ error?: string; note?: string }> {
  if (opts.frozen) return sendFrozenQuickActionEmail(sendId, opts.frozen);
  const p = await prepareQuickActionEmail(sendId, presetId, { ...opts, email: emailInput, createPortfolioLink: true });
  if ("error" in p) return { error: p.error };
  const { row, agent, preset, variant, email, name, subject, files } = p;

  // The address can already sit on another record of the same person (an
  // email-only row from the cold email run). Send anyway; just don't move it.
  let emailOwner: string | null = null;
  if (agent.email !== email) {
    const [owner] = await db
      .select({ name: agents.name })
      .from(agents)
      .where(and(eq(agents.email, email), ne(agents.id, agent.id)));
    if (owner) emailOwner = owner.name ?? "another agent";
  }

  // {{portfolioLink}} was already filled by prepareQuickActionEmail (or it
  // returned the sentence to show instead); nothing has been sent yet.
  const body = p.body;
  const textError = checkRenderedText(body, "Email body");
  if (textError) return { error: textError };

  try {
    await sendEmail({ to: email, toName: name, subject, text: body, ...files });
  } catch (err) {
    console.error("sendQuickActionEmail: send failed", err);
    return { error: "Couldn't send the email — check the address and try again." };
  }

  const now = new Date();
  await db
    .update(agents)
    .set({ lastContactedAt: now, ...(agent.email !== email && !emailOwner ? { email } : {}) })
    .where(eq(agents.id, agent.id));
  await db.insert(messageSends).values({
    listingId: row.send.listingId,
    agentId: agent.id,
    presetId: preset.id,
    variantId: variant.id,
    type: preset.type,
    channel: "email",
    sentAt: now,
    body,
    recipientName: name,
    partPicks: p.partPicks,
  });
  await recordReply(row.send, agent, "samples", `Replied: wants samples. Sent "${preset.name}" to ${email}.`);

  revalidateAll();
  return emailOwner ? { note: `That email is on ${emailOwner}'s record, so it wasn't saved here` } : {};
}

/**
 * A text quick action ("Send contact", "Photo samples"): records that it went
 * out. Nothing is sent from here — the phone opens Messages with the text and
 * the template's files and calls this once the composer says it was sent
 * (`confirmed`); the web opens an sms: link and can't know, so its send waits
 * on the usual "did it go?" prompt.
 */
export async function recordQuickActionText(
  sendId: string,
  presetId: string,
  variantId: string,
  confirmed: boolean,
  // Auto-reply steps record reply templates that aren't quick actions of the
  // original send; the bridge result route opts in only for run rows. A run
  // row also carries `frozen`, so recording never re-reads the send, preset
  // or variant (which may have been edited or deleted since it was rendered).
  opts: { allowNonQuickAction?: boolean; frozen?: FrozenQuickActionTextRecord } = {}
): Promise<{ error?: string }> {
  if (opts.frozen) {
    const frozen = opts.frozen;
    const [agent] = await db.select().from(agents).where(eq(agents.id, frozen.agentId));
    if (!agent) return { error: "This message has no agent attached" };

    const now = new Date();
    await db.update(agents).set({ lastContactedAt: now }).where(eq(agents.id, agent.id));
    const refs = await sendRefsExist(frozen.presetId, frozen.variantId);
    let sentId: string | null = null;
    if (refs) {
      const [sent] = await db
        .insert(messageSends)
        .values({
          listingId: frozen.listingId ?? null,
          agentId: agent.id,
          presetId: refs.presetId,
          variantId: refs.variantId,
          type: frozen.presetType ?? "follow_up",
          channel: "sms",
          sentAt: now,
          body: frozen.body,
          recipientName: frozen.recipientName ?? null,
          partPicks: frozen.partPicks ?? null,
        })
        .returning({ id: messageSends.id });
      sentId = sent?.id ?? null;
    } else {
      // message_sends.preset_id/variant_id are NOT NULL, so a send whose
      // preset was deleted cannot be logged there; the contact is still
      // recorded below (interaction, reply, lastContactedAt).
      console.error(
        "recordQuickActionText: frozen preset/variant gone, send not logged in message_sends",
        frozen.presetId,
        frozen.variantId
      );
    }
    const interactionId = await startPendingInteraction({
      agentId: agent.id,
      listingId: frozen.listingId ?? null,
      channel: "text",
      messageSendId: sentId,
    });
    if (confirmed && interactionId) {
      await resolvePendingInteraction(interactionId, "sent", `Sent "${frozen.presetName}".`);
    }
    await recordReply(
      { id: frozen.sendId, channel: "sms", listingId: frozen.listingId ?? null },
      agent,
      "samples",
      `Replied. Sent "${frozen.presetName}".`
    );

    revalidateAll();
    return {};
  }

  const row = await loadSend(sendId);
  if (!row?.agent) return { error: "This message has no agent attached" };
  if (!opts.allowNonQuickAction && !row.quickActionPresetIds.includes(presetId)) return { error: "That isn't one of this template's quick actions" };
  const agent = row.agent;

  const [preset] = await db
    .select({ id: messagePresets.id, name: messagePresets.name, type: messagePresets.type, channel: messagePresets.channel })
    .from(messagePresets)
    .where(eq(messagePresets.id, presetId));
  if (!preset) return { error: "That template is gone" };
  if (preset.channel !== "sms") return { error: `"${preset.name}" is an email, not a text` };
  const [variant] = await db
    .select({
      id: messagePresetVariants.id,
      label: messagePresetVariants.label,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      market: messagePresetVariants.market,
    })
    .from(messagePresetVariants)
    .where(and(eq(messagePresetVariants.id, variantId), eq(messagePresetVariants.presetId, presetId)));
  if (!variant) return { error: "That variant doesn't belong to the template" };

  // The same texts the quick action handed to Messages (see loadQuickActions):
  // the whole list, joined for the record.
  const name = greetingName(row.send, agent.name, row.listingAgentName);
  const mk = await getMarkets();
  const market = await sendMarket(mk, row);
  // The composer path sends the previewed text as-is, so it can only record
  // a template whose {{portfolioLink}} already resolves to a real page.
  const existingLink = await portfolioLinkForAgent(agent.id);
  const renderExtras = {
    markets: mk,
    marketKey: market,
    listingState: row.listingState,
    variant: variant.label,
    channel: "sms" as const,
    portfolioLink: "url" in existingLink ? existingLink.url : null,
  };
  const expanded = await expandPartsForSeed(
    variantMessages(variant),
    partSeed({ agentId: agent.id, phone: agent.phone ?? agent.email, presetId: preset.id })
  );
  if (!expanded.ok) return { error: expanded.errors.join("; ") };
  const renderedParts: string[] = [];
  for (const template of expanded.texts) {
    const rendered = tryRenderMessageBody(template, name, row.address, row.city, null, null, renderExtras);
    if ("error" in rendered) return { error: rendered.error };
    renderedParts.push(rendered.text);
  }
  const rendered = { text: splitLinkMessages(renderedParts).join("\n\n") };
  const now = new Date();
  await db.update(agents).set({ lastContactedAt: now }).where(eq(agents.id, agent.id));
  const [sent] = await db
    .insert(messageSends)
    .values({
      listingId: row.send.listingId,
      agentId: agent.id,
      presetId: preset.id,
      variantId: variant.id,
      type: preset.type,
      channel: "sms",
      sentAt: now,
      body: rendered.text,
      recipientName: name,
      partPicks: partPicksOrNull(expanded.picks),
    })
    .returning({ id: messageSends.id });
  const interactionId = await startPendingInteraction({
    agentId: agent.id,
    listingId: row.send.listingId,
    channel: "text",
    messageSendId: sent?.id ?? null,
  });
  if (confirmed && interactionId) await resolvePendingInteraction(interactionId, "sent", `Sent "${preset.name}".`);
  await recordReply(row.send, agent, "samples", `Replied. Sent "${preset.name}".`);

  revalidateAll();
  return {};
}

/**
 * The two "Portfolio link" texts for one agent, as they'll read: the
 * template's body first ("Thanks!"), then its second message with the link
 * filled in ({{portfolioLink}}). Always the agent's newest existing link —
 * `url` is accepted for callers that hold a link id, but an older duplicate
 * must not go back out. No side effects.
 */
export async function portfolioLinkTexts(
  agentId: string,
  url?: string
): Promise<{ error?: string; first?: string; second?: string; messages?: string[]; phone?: string }> {
  // Callers that hold a link id pass its URL. It is only checked: the agent's
  // newest existing link is what goes out.
  if (url !== undefined && !/^https?:\/\//.test(url)) return { error: "That isn't a portfolio link" };
  const link = await portfolioLinkForAgent(agentId);
  if ("error" in link) return { error: link.error };
  const ctx = await portfolioLinkContext(agentId, link.url);
  if ("error" in ctx) return { error: ctx.error };
  return {
    first: ctx.first,
    second: ctx.secondTemplate,
    messages: ctx.messages,
    phone: ctx.agent.phone!,
  };
}

async function portfolioLinkContext(agentId: string, url: string) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!agent) return { error: "That agent is gone" } as const;
  if (!agent.phone) return { error: `${agent.name ?? "They"} have no phone number on file` } as const;
  // A page built around one of his shoots gets the featured-shoot wording.
  const slug = url.split("/").filter(Boolean).pop() ?? "";
  const [link] = slug
    ? await db.select({ content: portfolioLinks.content }).from(portfolioLinks).where(eq(portfolioLinks.slug, slug))
    : [];
  const keys = link?.content.featuredBookingId
    ? [FEATURED_PORTFOLIO_PRESET_SYSTEM_KEY, PORTFOLIO_PRESET_SYSTEM_KEY]
    : [PORTFOLIO_PRESET_SYSTEM_KEY];
  const found = await db
    .select({ id: messagePresets.id, name: messagePresets.name, systemKey: messagePresets.systemKey, type: messagePresets.type })
    .from(messagePresets)
    .where(and(inArray(messagePresets.systemKey, keys), eq(messagePresets.channel, "sms"), eq(messagePresets.enabled, true), isNull(messagePresets.archivedAt)));
  const variants = await nextVariants(found.map((p) => p.id));
  const preset = keys.map((key) => found.find((p) => p.systemKey === key && variants.has(p.id))).find(Boolean);
  if (!preset) return { error: `The "${PORTFOLIO_PRESET_SYSTEM_KEY}" text template is missing, off or has no variant switched on` } as const;
  const variant = variants.get(preset.id)!;
  // Their latest message from Lukas: the one this link answers.
  const [latest] = await db
    .select({ id: messageSends.id, channel: messageSends.channel, listingId: messageSends.listingId, recipientName: messageSends.recipientName })
    .from(messageSends)
    .where(eq(messageSends.agentId, agent.id))
    .orderBy(desc(messageSends.sentAt))
    .limit(1);
  const name = latest?.recipientName ?? agent.name;
  // The link goes in the second text; an older single-text body carries it itself.
  // The agent's market brings its prices; {{area}} still falls back to the
  // Oregon wording because a portfolio link has no listing town.
  const mk = await getMarkets();
  const market = await agentMarket(agent.id);
  const extras = {
    markets: mk,
    marketKey: market,
    variant: variant.label,
    channel: "sms" as const,
    featuredShoot: !!link?.content.featuredBookingId,
    portfolioLink: url,
  };
  const expanded = await expandPartsForSeed(
    variantMessages(variant),
    partSeed({ agentId: agent.id, phone: agent.phone ?? agent.email, presetId: preset.id })
  );
  if (!expanded.ok) return { error: expanded.errors.join("; ") } as const;
  // Every message of the variant, each rendered on its own, then links split
  // out: "Thanks!" and the link text go as two texts.
  const rendered: string[] = [];
  for (const template of expanded.texts) {
    const message = tryRenderMessageBody(template, name, null, null, null, null, extras);
    if ("error" in message) return { error: message.error } as const;
    rendered.push(message.text);
  }
  const messages = splitLinkMessages(rendered);
  if (messages.length === 0) return { error: `The "${preset.name}" template has an empty variant` } as const;
  return {
    agent,
    preset,
    variant,
    latest,
    name,
    first: messages[0],
    secondTemplate: messages.slice(1).join("\n\n"),
    messages,
    partPicks: partPicksOrNull(expanded.picks),
  };
}

/**
 * Records the "Portfolio link" texts as sent to this agent (one send in their
 * message history holding both texts, like any quick action), and a reply to
 * their latest message, since a link only goes to someone who answered.
 * Always texts their newest existing link (an old duplicate's URL would only
 * redirect). Nothing is sent from here. The web opens Messages with the first
 * text and copies the second (the usual "did it go?" prompt confirms it); the
 * phone sends both and calls this with `confirmed`.
 */
export async function recordPortfolioLinkText(
  agentId: string,
  url?: string,
  confirmed = false
): Promise<{ error?: string; text?: string; second?: string; messages?: string[]; phone?: string }> {
  // Same compatibility parameter as portfolioLinkTexts: checked, not used for
  // the URL that goes out.
  if (url !== undefined && !/^https?:\/\//.test(url)) return { error: "That isn't a portfolio link" };
  const link = await portfolioLinkForAgent(agentId);
  if ("error" in link) return { error: link.error };
  const ctx = await portfolioLinkContext(agentId, link.url);
  if ("error" in ctx) return { error: ctx.error };
  const { agent, preset, variant, latest, name, first } = ctx;
  const second = ctx.secondTemplate;
  const firstText = first;
  const now = new Date();
  if (latest) await recordReply(latest, agent, "samples", `Replied. Sent "${preset.name}".`);
  else if (
    agent.relationshipStatus === "cold" ||
    agent.relationshipStatus === "declined" ||
    agent.relationshipStatus === "ignored"
  )
    await setAgentRelationshipStatus(agent.id, "warm");
  await db.update(agents).set({ lastContactedAt: now }).where(eq(agents.id, agent.id));
  const [sent] = await db
    .insert(messageSends)
    .values({
      listingId: latest?.listingId ?? null,
      agentId: agent.id,
      presetId: preset.id,
      variantId: variant.id,
      type: preset.type,
      channel: "sms",
      sentAt: now,
      body: ctx.messages.join("\n\n"),
      recipientName: name,
      partPicks: ctx.partPicks,
    })
    .returning({ id: messageSends.id });
  const interactionId = await startPendingInteraction({
    agentId: agent.id,
    listingId: latest?.listingId ?? null,
    channel: "text",
    messageSendId: sent?.id ?? null,
  });
  if (confirmed && interactionId) await resolvePendingInteraction(interactionId, "sent", `Sent "${preset.name}".`);

  revalidateAll();
  return { text: firstText, second, messages: ctx.messages, phone: agent.phone! };
}
