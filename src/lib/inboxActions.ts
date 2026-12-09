import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
  imessageLines,
  imessageMessages,
  imessageOutbox,
  messagePresets,
  messagePresetVariants,
  messageSends,
  type MessageChannel,
} from "@/db/schema";
import { attachmentsForMarket, attachmentMetaSql, withContentTypes } from "@/lib/attachments";
import {
  getSendDetail,
  portfolioLinkTexts,
  sendQuickActionEmail,
  type QuickAction,
  type SendDetail,
} from "@/app/messaging/replyActions";
import { agentMarkets } from "@/lib/agentMarket";
import { ensurePortfolioLinkForAgent } from "@/app/portfolio-links/actions";
import { getMarkets } from "@/lib/marketsData";
import { PORTFOLIO_LINK_MARKER, PORTFOLIO_LINK_PLACEHOLDER, checkRenderedText, tryRenderMessageBody } from "@/lib/messageTemplate";
import { recentWorkLine } from "@/lib/recentWork";
import { partDelaysMs, splitLinkMessages } from "@/lib/template/messages";
import { findAgentForHandle, InboxError, normalizeHandle } from "@/lib/imessageInbox";

/**
 * The reply tools behind an inbox thread: which quick actions the latest text
 * offers, and queueing one of them through the line's bridge.
 *
 * Reading (threadReplyTools) is safe and happens on every thread load. Sending
 * (sendThreadQuickAction) is called from a confirm button, and from the live
 * auto-reply dispatcher (lib/autoReply/dispatch.ts) after the market's mode
 * allowed it: an email goes out for real, and a text becomes a manual
 * imessage_outbox row the bridge picks up.
 */

/** The "Portfolio link" SMS template: its quick action sends the agent's existing link in two texts. */
const PORTFOLIO_PRESET_NAME = "Portfolio link";

/** One quick action as the inbox shows it. No bytes: attachments are names only. */
export interface ThreadQuickAction {
  presetId: string;
  name: string;
  channel: MessageChannel;
  /** The body as it reads for this agent and listing. */
  text: string;
  subject: string | null;
  /** Filenames of the preset's files for this send's market (never the bytes). */
  attachments: string[];
  /** An email with {{portfolioLink}}: it sends the agent's newest existing link, or fails if they have none. */
  usesPortfolioLink: boolean;
  /** The "Portfolio link" text: send it through the portfolio builder path. */
  isPortfolioLink: boolean;
  /** Set when the template can't render; the UI shows text as the error and this action can't send. */
  error?: string;
}

export interface ThreadReplyTools {
  /** The agent's latest message_sends row, whose template supplies the quick actions. */
  sendId: string | null;
  quickActions: ThreadQuickAction[];
}

/**
 * Every rendered message of a quick action, links split into their own text.
 * The current shape carries `messages` (the full rendered list); an older one
 * carries only `text` + `secondMessage`, and the oldest only `text`, so the
 * extra messages are rendered from the variant when nothing carries them.
 */
async function actionMessages(detail: SendDetail, action: QuickAction): Promise<string[]> {
  const carrier = action as QuickAction & { messages?: unknown; secondMessage?: unknown };
  const previewed = Array.isArray(carrier.messages)
    ? carrier.messages.filter((message): message is string => typeof message === "string")
    : [];
  let list: string[];
  if (previewed.length > 0) {
    list = splitLinkMessages(previewed);
  } else {
    const second =
      typeof carrier.secondMessage === "string" && carrier.secondMessage.trim()
        ? carrier.secondMessage.split("\n\n")
        : await quickActionMoreMessages(detail, action);
    list = splitLinkMessages([action.text, ...second]);
  }
  // A preview rendered before the agent had a page carries the placeholder
  // sentinel: create the page on this send and swap the real URL in, so the
  // sentinel never goes out.
  if (detail.agent && list.some((message) => message.includes(PORTFOLIO_LINK_PLACEHOLDER))) {
    const link = await ensurePortfolioLinkForAgent(detail.agent.id);
    if ("error" in link) throw new InboxError(link.error, 400);
    list = list.map((message) => message.split(PORTFOLIO_LINK_PLACEHOLDER).join(link.url));
  }
  return list;
}

function toThreadQuickAction(action: QuickAction): ThreadQuickAction {
  return {
    presetId: action.presetId,
    name: action.name,
    channel: action.channel,
    text: action.text,
    subject: action.subject,
    attachments: action.attachments.map((attachment) => attachment.filename),
    usesPortfolioLink: action.usesPortfolioLink,
    isPortfolioLink: action.name === PORTFOLIO_PRESET_NAME,
    error: action.error,
  };
}

/**
 * The agent a (line, handle) thread belongs to. The handle lookup is the same
 * one ingest uses; a number/address that has since been edited on the agent
 * still resolves through the agent stored on its messages.
 */
async function agentIdForThread(lineId: string, handle: string): Promise<string | null> {
  const found = await findAgentForHandle(handle);
  if (found) return found.id;

  const [stored] = await db
    .select({ agentId: imessageMessages.agentId })
    .from(imessageMessages)
    .where(
      and(
        eq(imessageMessages.lineId, lineId),
        eq(imessageMessages.handle, handle),
        isNotNull(imessageMessages.agentId)
      )
    )
    .orderBy(desc(imessageMessages.sentAt), desc(imessageMessages.id))
    .limit(1);
  return stored?.agentId ?? null;
}

async function latestSendIdForAgent(agentId: string): Promise<string | null> {
  const [send] = await db
    .select({ id: messageSends.id })
    .from(messageSends)
    .where(eq(messageSends.agentId, agentId))
    .orderBy(desc(messageSends.sentAt), desc(messageSends.id))
    .limit(1);
  return send?.id ?? null;
}

/**
 * The thread's reply tools: the latest send's quick actions, exactly the ones
 * the message dialog shows (via getSendDetail). The old intent suggestion card
 * is gone; the auto-reply pipeline (lib/autoReply/) reads first replies now.
 */
export async function threadReplyTools(lineId: string, handle: string): Promise<ThreadReplyTools> {
  const normalized = normalizeHandle(handle);
  if (!normalized) throw new InboxError("handle is required");

  const agentId = await agentIdForThread(lineId, normalized);
  if (!agentId) return { sendId: null, quickActions: [] };

  const sendId = await latestSendIdForAgent(agentId);
  const detail = sendId ? await getSendDetail(sendId) : null;
  const quickActions = detail?.quickActions.map(toThreadQuickAction) ?? [];
  return { sendId, quickActions };
}

export interface ThreadQuickActionSend {
  kind: "email" | "text" | "portfolio_link";
  /** The manual outbox row a text/link was queued as; null for an email (it went out immediately). */
  outboxId: string | null;
  /** An email's extra note (e.g. the address is on another agent's record). */
  note?: string | null;
}

/** The bridge's job shape: 1–20 texts, none blank, none over 2000 characters. */
const MAX_TEXT_PARTS = 20;
const MAX_TEXT_PART_CHARS = 2000;

function jobParts(messages: readonly string[], templateName: string): string[] {
  const parts = messages.map((message) => message.trim()).filter((message) => message.length > 0);
  if (parts.length === 0) throw new InboxError(`"${templateName}" has no text to send`, 400);
  if (parts.length > MAX_TEXT_PARTS) {
    throw new InboxError(`"${templateName}" has more than ${MAX_TEXT_PARTS} messages`, 400);
  }
  if (parts.some((part) => part.length > MAX_TEXT_PART_CHARS)) {
    throw new InboxError(`a message in "${templateName}" is longer than ${MAX_TEXT_PART_CHARS} characters`, 400);
  }
  return parts;
}

/** A multi-text job gets its typing pauses; a single text keeps the bridge's own pause. */
function delaysFor(parts: string[]): number[] | null {
  return parts.length > 1 ? partDelaysMs(parts) : null;
}

/**
 * The template's messages *after* the previewed body, rendered for this send
 * exactly as getSendDetail rendered the body (same greeting name, market,
 * recent-work line). Since 2026-12-09 a text variant can carry extra messages
 * (`moreMessages`), each sent as its own text. A variant that can't render
 * refuses the whole send, same as every other send path.
 */
async function quickActionMoreMessages(detail: SendDetail, action: QuickAction): Promise<string[]> {
  // sendThreadQuickAction refuses an action with no agent before reaching here.
  const agent = detail.agent;
  if (!agent) return [];
  const [variant] = await db
    .select({ label: messagePresetVariants.label, moreMessages: messagePresetVariants.moreMessages })
    .from(messagePresetVariants)
    .where(
      and(
        eq(messagePresetVariants.id, action.variantId),
        eq(messagePresetVariants.presetId, action.presetId),
        eq(messagePresetVariants.enabled, true)
      )
    );
  if (!variant || variant.moreMessages.length === 0) return [];

  const mk = await getMarkets();
  const market = detail.listing
    ? mk.marketFor(detail.listing)
    : (await agentMarkets([agent.id])).get(agent.id) ?? null;
  const name = detail.recipientName;
  const address = detail.listing?.address ?? null;
  const city = detail.listing?.city ?? agent.homeCity;
  const extras = {
    markets: mk,
    marketKey: market,
    listingState: detail.listing?.state ?? null,
    variant: variant.label,
    channel: "sms" as const,
    recentWork: await recentWorkLine(city, mk),
    portfolioLink: null as string | null,
  };
  // A link in an extra message: the agent's page, created on this send when
  // they don't have one yet.
  if (variant.moreMessages.some((template) => template.includes(PORTFOLIO_LINK_MARKER))) {
    const link = await ensurePortfolioLinkForAgent(agent.id);
    if ("error" in link) throw new InboxError(link.error, 400);
    extras.portfolioLink = link.url;
  }

  const messages: string[] = [];
  for (const template of variant.moreMessages) {
    if (!template.trim()) continue;
    const rendered = tryRenderMessageBody(template, name, address, city, null, null, extras);
    if ("error" in rendered) throw new InboxError(rendered.error, 400);
    const leak = checkRenderedText(rendered.text, "Text");
    if (leak) throw new InboxError(leak, 400);
    messages.push(rendered.text);
  }
  return messages;
}

/** The Portfolio link helper's rendered messages: the new `messages` list, or the old first/second pair. */
function renderedPortfolioMessages(value: unknown): string[] {
  const texts = value as { messages?: unknown; first?: unknown; second?: unknown };
  const messages = Array.isArray(texts.messages)
    ? texts.messages.filter((message): message is string => typeof message === "string")
    : [];
  if (messages.length > 0) return messages;
  const second = typeof texts.second === "string" ? texts.second.split("\n\n") : [];
  return [typeof texts.first === "string" ? texts.first : "", ...second];
}

/**
 * Queues one of a thread's quick actions, exactly as the message dialog does:
 *
 * - **email:** sends it now through sendQuickActionEmail (real email; only
 *   ever called from Lukas's confirm UI).
 * - **text:** writes a manual outbox row with every rendered message of the
 *   template (links split, typing pauses stored), the preset's attachment
 *   names for the send's market, and after_send so the result route can record
 *   it once the bridge confirms (recordQuickActionText). `opts.parts` is the
 *   exact pre-rendered list from an auto-reply candidate; `opts.text` is an
 *   older run's one stored text.
 * - **Portfolio link:** sends the agent's newest existing page in the
 *   template's messages (the link is its own text), or fails: "No portfolio
 *   link for …, make one first". Queues after_send portfolio_link.
 *
 * `opts.replyRunId` is stored on the outbox row when the text is a step of an
 * auto-reply run, so an interrupted job can cancel the rest of the run.
 *
 * Throws InboxError for anything the caller can fix (wrong preset, no phone).
 */
export async function sendThreadQuickAction(
  lineId: string,
  handle: string,
  presetId: string,
  opts: {
    email?: string | null;
    variantId?: string | null;
    text?: string | null;
    parts?: string[] | null;
    replyRunId?: string | null;
  } = {}
): Promise<ThreadQuickActionSend> {
  const normalized = normalizeHandle(handle);
  if (!normalized) throw new InboxError("handle is required");

  const [line] = await db.select({ id: imessageLines.id }).from(imessageLines).where(eq(imessageLines.id, lineId));
  if (!line) throw new InboxError("line not found", 404);

  const agentId = await agentIdForThread(lineId, normalized);
  if (!agentId) throw new InboxError("No agent is linked to this conversation", 404);

  const sendId = await latestSendIdForAgent(agentId);
  if (!sendId) throw new InboxError("No message has been sent to this agent yet", 400);

  const detail = await getSendDetail(sendId);
  if (!detail) throw new InboxError("That message is gone", 404);
  if (!detail.agent) throw new InboxError("This message has no agent attached", 400);

  let action = detail.quickActions.find((candidate) => candidate.presetId === presetId);
  if (!action && (opts.parts != null || opts.replyRunId != null)) {
    // The auto-reply dispatcher sends reply templates that were never
    // configured as quick actions of the original send, with the exact
    // rendered candidate in hand. Build the action from the preset itself
    // (the dispatcher always pins the variant it rendered).
    const [preset] = await db
      .select({ id: messagePresets.id, name: messagePresets.name, channel: messagePresets.channel, attachments: attachmentMetaSql })
      .from(messagePresets)
      .where(and(eq(messagePresets.id, presetId), eq(messagePresets.enabled, true), isNull(messagePresets.archivedAt)));
    if (!preset || !opts.variantId) throw new InboxError("That isn't one of this message's quick actions", 400);
    const [variant] = await db
      .select({ market: messagePresetVariants.market, inlinePhotos: messagePresetVariants.inlinePhotos })
      .from(messagePresetVariants)
      .where(eq(messagePresetVariants.id, opts.variantId));
    action = {
      presetId: preset.id,
      name: preset.name,
      channel: preset.channel,
      variantId: opts.variantId,
      text: "",
      subject: null,
      attachments: attachmentsForMarket(withContentTypes(preset.attachments), variant?.market),
      builderHref: null,
      usesPortfolioLink: false,
    };
  }
  if (!action) throw new InboxError("That isn't one of this message's quick actions", 400);
  if (action.error) throw new InboxError(action.error, 400);

  if (action.channel === "email") {
    const result = await sendQuickActionEmail(sendId, presetId, opts.email ?? undefined, {
      variantId: opts.variantId ?? undefined,
      fromAutoReply: opts.replyRunId != null,
    });
    if (result.error) throw new InboxError(result.error, 400);
    return { kind: "email", outboxId: null, note: result.note ?? null };
  }

  // A text has to go to a phone; an email-only conversation has nowhere to send it.
  if (normalized.includes("@")) {
    throw new InboxError("This conversation is an email address, so a text can't be sent to it", 400);
  }

  // A pre-rendered list from the auto-reply dispatcher goes out exactly as
  // picked; only a manual action falls through to the Portfolio builder path.
  if (opts.parts == null && action.name === PORTFOLIO_PRESET_NAME) {
    // Their page, created on this send when they don't have one yet, then
    // every message the builder's "Text it" sends.
    const link = await ensurePortfolioLinkForAgent(detail.agent.id);
    if ("error" in link) throw new InboxError(link.error, 400);
    const texts = (await portfolioLinkTexts(detail.agent.id, link.url)) as {
      error?: string;
      messages?: unknown;
      first?: string;
      second?: string;
    };
    if (texts.error) throw new InboxError(texts.error, 400);
    // portfolioLinkTexts fills the template through the engine; splitting puts
    // the {{portfolioLink}} link in a text of its own.
    const parts = jobParts(splitLinkMessages(renderedPortfolioMessages(texts)), action.name);

    const [row] = await db
      .insert(imessageOutbox)
      .values({
        lineId,
        kind: "manual",
        agentId: detail.agent.id,
        listingId: detail.listing?.id ?? null,
        presetId: action.presetId,
        recipientPhone: normalized,
        parts,
        partDelaysMs: delaysFor(parts),
        replyRunId: opts.replyRunId ?? null,
        status: "pending",
        afterSend: { type: "portfolio_link", agentId: detail.agent.id, url: link.url },
      })
      .returning({ id: imessageOutbox.id });
    return { kind: "portfolio_link", outboxId: row.id };
  }

  // The auto-reply dispatcher passes the candidate it picked, including the
  // exact variant and its full message list, so what Gemini chose is what goes
  // out; a manual quick action passes none of those and keeps the template's
  // rendered messages.
  const parts = jobParts(
    opts.parts != null
      ? splitLinkMessages(opts.parts)
      : opts.text
        ? // An older stored run carries one display text: the messages joined
          // with a blank line, so split them back apart.
          splitLinkMessages(opts.text.split("\n\n"))
        : await actionMessages(detail, action),
    action.name
  );
  const variantId = opts.variantId ?? action.variantId;

  // Names and content types only — the bridge fetches each file one at a time
  // from /api/bridge/v1/attachment. These are already the send's market files
  // (getSendDetail filters through attachmentsForMarket).
  const attachments = action.attachments.map((attachment) => ({
    presetId: action.presetId,
    name: attachment.filename,
    contentType: attachment.contentType || null,
  }));

  const [row] = await db
    .insert(imessageOutbox)
    .values({
      lineId,
      kind: "manual",
      agentId: detail.agent.id,
      listingId: detail.listing?.id ?? null,
      presetId: action.presetId,
      variantId,
      recipientPhone: normalized,
      parts,
      partDelaysMs: delaysFor(parts),
      replyRunId: opts.replyRunId ?? null,
      status: "pending",
      attachments: attachments.length > 0 ? attachments : null,
      afterSend: {
        type: "quick_action_text",
        sendId,
        presetId: action.presetId,
        variantId,
      },
    })
    .returning({ id: imessageOutbox.id });
  return { kind: "text", outboxId: row.id };
}
