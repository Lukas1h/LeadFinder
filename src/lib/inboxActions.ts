import { and, desc, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import {
  imessageLines,
  imessageMessages,
  imessageOutbox,
  messageSends,
  type MessageChannel,
} from "@/db/schema";
import {
  getSendDetail,
  portfolioLinkTexts,
  sendQuickActionEmail,
  type QuickAction,
} from "@/app/messaging/replyActions";
import { portfolioLinkForAgent } from "@/lib/portfolioLinkEmail";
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

/**
 * Queues one of a thread's quick actions, exactly as the message dialog does:
 *
 * - **email:** sends it now through sendQuickActionEmail (real email; only
 *   ever called from Lukas's confirm UI).
 * - **text:** writes a manual outbox row with the rendered text, the preset's
 *   attachment names for the send's market, and after_send so the result route
 *   can record it once the bridge confirms (recordQuickActionText).
 * - **Portfolio link:** sends the agent's newest existing page in the
 *   template's two texts (or fails: "No portfolio link for …, make one
 *   first") and queues after_send portfolio_link.
 *
 * Throws InboxError for anything the caller can fix (wrong preset, no phone).
 */
export async function sendThreadQuickAction(
  lineId: string,
  handle: string,
  presetId: string,
  opts: { email?: string | null; variantId?: string | null; text?: string | null } = {}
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

  const action = detail.quickActions.find((candidate) => candidate.presetId === presetId);
  if (!action) throw new InboxError("That isn't one of this message's quick actions", 400);
  if (action.error) throw new InboxError(action.error, 400);

  if (action.channel === "email") {
    const result = await sendQuickActionEmail(sendId, presetId, opts.email ?? undefined, {
      variantId: opts.variantId ?? undefined,
    });
    if (result.error) throw new InboxError(result.error, 400);
    return { kind: "email", outboxId: null, note: result.note ?? null };
  }

  // A text has to go to a phone; an email-only conversation has nowhere to send it.
  if (normalized.includes("@")) {
    throw new InboxError("This conversation is an email address, so a text can't be sent to it", 400);
  }

  if (action.name === PORTFOLIO_PRESET_NAME) {
    // Their newest existing page (never made here), then the two texts the
    // builder's "Text it" sends.
    const link = await portfolioLinkForAgent(detail.agent.id);
    if ("error" in link) throw new InboxError(link.error, 400);
    const texts = await portfolioLinkTexts(detail.agent.id, link.url);
    if (texts.error) throw new InboxError(texts.error, 400);
    const parts = [texts.first, texts.second]
      // portfolioLinkTexts fills both through the engine; this is just trimming.
      .map((part) => part?.trim())
      .filter((part): part is string => !!part);
    if (parts.length === 0) throw new InboxError("The Portfolio link template has no text", 400);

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
        status: "pending",
        afterSend: { type: "portfolio_link", agentId: detail.agent.id, url: link.url },
      })
      .returning({ id: imessageOutbox.id });
    return { kind: "portfolio_link", outboxId: row.id };
  }

  // The auto-reply dispatcher passes the candidate it picked, including the
  // exact variant, so what Gemini chose is what goes out; a manual quick action
  // passes neither and keeps the previewed text.
  const text = (opts.text ?? action.text).trim();
  if (!text) throw new InboxError(`"${action.name}" has no text to send`, 400);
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
      parts: [text],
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
