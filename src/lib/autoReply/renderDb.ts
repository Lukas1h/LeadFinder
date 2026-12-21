import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
  AGENT_RELATIONSHIP_STATUSES,
  messagePresetVariants,
  messagePresets,
  type MessageChannel,
  type PresetAttachment,
  type PresetType,
  type ReplyStep,
  type VariantInlinePhotos,
} from "@/db/schema";
import { attachmentsForMarket, contentTypeFor } from "@/lib/attachments";
import { splitEmailFiles } from "@/lib/emailPhotos";
import { getMarkets } from "@/lib/marketsData";
import { variantsForMarket } from "@/lib/markets";
import { pickNextVariant, rotationSendCounts } from "@/lib/variantRotation";
import {
  PORTFOLIO_LINK_MARKER,
  PORTFOLIO_LINK_PLACEHOLDER,
  tryRenderMessageBody,
  tryRenderSubject,
  checkRenderedText,
} from "@/lib/messageTemplate";
import { portfolioLinkForAgent } from "@/lib/portfolioLinkEmail";
import { recentWorkLine } from "@/lib/recentWork";
import { EMAIL_RE } from "@/lib/normalize";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import { expandPartsForSeed, partPicksOrNull, partSeed } from "@/lib/template/parts";
import { renderCandidates, type RenderCandidatesResult } from "./render";
import type { MatchedCandidate, RenderStepResult, RenderedReplyStep } from "./types";

/** Everything the template engine needs for this conversation's agent/listing. */
export interface RenderContext {
  agentId: string;
  agentName: string | null;
  agentEmail: string | null;
  agentBrokerage: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  /** The line's market, which decides prices and market-specific variant wording. */
  marketKey: string | null;
  /** The address the agent gave in their reply, when one was read. */
  readEmail: string | null;
}

interface PresetRow {
  id: string;
  name: string;
  type: PresetType;
  channel: MessageChannel;
  /** Full attachments, bytes included: each rendered step freezes its files. */
  attachments: PresetAttachment[];
}

interface VariantRow {
  id: string;
  presetId: string;
  label: string;
  subject: string | null;
  body: string;
  moreMessages: string[];
  market: string | null;
  inlinePhotos: VariantInlinePhotos | null;
}

/** One preset attachment frozen for a send: bytes plus the name/type it goes out with. */
function freezeAttachment(attachment: PresetAttachment) {
  return {
    filename: attachment.filename,
    contentType: attachment.contentType || contentTypeFor(attachment.filename),
    dataBase64: attachment.content ? attachment.content : null,
  };
}

/**
 * The DB-backed step renderer: resolves a rule's preset/variant, renders it
 * with the same engine (and the same variant rotation) the quick actions use,
 * fills {{portfolioLink}} with the agent's newest existing page, and drops a
 * step that can't be said exactly. An email also needs an address.
 *
 * Each surviving step also freezes what the send needs (preset name, channel,
 * type, recipient name, and the market-filtered attachment bytes): a later
 * edit, rename or delete of the preset/variant must not change or break a run
 * that is already scheduled.
 */
export async function renderMatchedCandidates(
  matched: MatchedCandidate[],
  context: RenderContext
): Promise<RenderCandidatesResult> {
  const mk = await getMarkets();
  const market = context.marketKey;
  const recentWork = await recentWorkLine(context.city, mk);
  const rotation = await rotationSendCounts();
  const presets = new Map<string, PresetRow | null>();
  let portfolioLink: string | null | undefined;
  // No page yet is not a failed render: the placeholder sentinel stands in,
  // dispatch creates the page on send and swaps it for the real URL.
  // `placeholder` marks that case so stored display text can say so in words.
  let linkPlaceholder = false;
  const linkForAgent = async (): Promise<{ ok: true; url: string }> => {
    if (portfolioLink === undefined) {
      const link = await portfolioLinkForAgent(context.agentId);
      if ("url" in link) {
        portfolioLink = link.url;
      } else {
        portfolioLink = PORTFOLIO_LINK_PLACEHOLDER;
        linkPlaceholder = true;
      }
    }
    return { ok: true, url: portfolioLink ?? PORTFOLIO_LINK_PLACEHOLDER };
  };

  async function loadPreset(presetId: string): Promise<PresetRow | null> {
    if (!presets.has(presetId)) {
      const [row] = await db
        .select({
          id: messagePresets.id,
          name: messagePresets.name,
          type: messagePresets.type,
          channel: messagePresets.channel,
          attachments: messagePresets.attachments,
        })
        .from(messagePresets)
        .where(and(eq(messagePresets.id, presetId), eq(messagePresets.enabled, true), isNull(messagePresets.archivedAt)));
      presets.set(presetId, row ?? null);
    }
    return presets.get(presetId) ?? null;
  }

  async function loadVariant(presetId: string, variantId: string | null): Promise<VariantRow | null> {
    const columns = {
      id: messagePresetVariants.id,
      presetId: messagePresetVariants.presetId,
      label: messagePresetVariants.label,
      subject: messagePresetVariants.subject,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      market: messagePresetVariants.market,
      inlinePhotos: messagePresetVariants.inlinePhotos,
    };
    if (variantId) {
      const [row] = await db
        .select(columns)
        .from(messagePresetVariants)
        .where(
          and(
            eq(messagePresetVariants.id, variantId),
            eq(messagePresetVariants.presetId, presetId),
            eq(messagePresetVariants.enabled, true),
            isNull(messagePresetVariants.archivedAt)
          )
        );
      return row ?? null;
    }
    const rows = await db
      .select(columns)
      .from(messagePresetVariants)
      .where(
        and(
          eq(messagePresetVariants.presetId, presetId),
          eq(messagePresetVariants.enabled, true),
          isNull(messagePresetVariants.archivedAt)
        )
      );
    const group = variantsForMarket(rows, market);
    return pickNextVariant(group, rotation, (variant) => variant.id) ?? null;
  }

  async function renderStep(step: Exclude<ReplyStep, { type: "wait" }>): Promise<RenderStepResult> {
    if (step.type === "set_status") {
      if (!(AGENT_RELATIONSHIP_STATUSES as readonly string[]).includes(step.relationshipStatus)) {
        return { ok: false, error: `Unknown relationship status "${step.relationshipStatus}".` };
      }
      return { ok: true, step: { type: "set_status", relationshipStatus: step.relationshipStatus } };
    }

    const preset = await loadPreset(step.presetId);
    if (!preset) return { ok: false, error: "That template is gone or switched off." };
    // A text step uses an "sms" template, an email step an "email" one.
    if (preset.channel !== (step.type === "text" ? "sms" : "email")) {
      return { ok: false, error: `"${preset.name}" is a ${preset.channel}, not a ${step.type}.` };
    }

    const variant = await loadVariant(preset.id, step.variantId ?? null);
    if (!variant) return { ok: false, error: `"${preset.name}" has no enabled variant for this market.` };

    // Freeze the files this send would attach now, at render time: a later
    // edit/rename/delete of the preset or its variant must not change what a
    // scheduled run sends. A text gets the market-filtered list; an email also
    // splits out the variant's inline photos, exactly like emailFilesFor.
    const textFiles =
      step.type === "text" ? attachmentsForMarket(preset.attachments, variant.market) : [];
    const emailFiles =
      step.type === "email"
        ? splitEmailFiles(attachmentsForMarket(preset.attachments, variant.market), variant.inlinePhotos)
        : { attachments: [], inlinePhotos: [] };

    const extras = {
      markets: mk,
      marketKey: market,
      listingState: context.state,
      variant: variant.label,
      channel: preset.channel,
      office: context.agentBrokerage,
      recentWork,
      portfolioLink: null as string | null,
    };

    // A text variant is every one of its messages: body, then moreMessages.
    // An email keeps just the body (the extra messages are texts).
    const messages = variantMessages(variant);
    if (messages.length === 0) return { ok: false, error: `"${preset.name}" has no text.` };
    const seed = partSeed({ agentId: context.agentId, phone: context.agentEmail, presetId: preset.id });
    const expanded =
      step.type === "email"
        ? await expandPartsForSeed([variant.subject ?? "", variant.body], seed)
        : await expandPartsForSeed(messages, seed);
    if (!expanded.ok) return { ok: false, error: expanded.errors.join("; ") };
    const expandedSubject = step.type === "email" ? expanded.texts[0] : null;
    const expandedMessages = step.type === "email" ? [expanded.texts[1]] : expanded.texts;
    const partPicks = partPicksOrNull(expanded.picks);
    if (
      [...(expandedSubject != null ? [expandedSubject] : []), ...expandedMessages].some((message) =>
        message.includes(PORTFOLIO_LINK_MARKER)
      )
    ) {
      const link = await linkForAgent();
      extras.portfolioLink = link.url;
    }

    if (step.type === "email") {
      const rendered = tryRenderMessageBody(
        expandedMessages[0],
        context.agentName,
        context.address,
        context.city,
        null,
        null,
        extras
      );
      if ("error" in rendered) return { ok: false, error: rendered.error };
      const to = (context.readEmail?.trim() || context.agentEmail?.trim() || "").toLowerCase();
      if (!EMAIL_RE.test(to)) return { ok: false, error: "No email address for this agent." };
      const subject = tryRenderSubject(expandedSubject ?? "", context.agentName, extras);
      if ("error" in subject) return { ok: false, error: subject.error };
      if (!subject.text.trim()) return { ok: false, error: `"${preset.name}" has no subject line.` };
      const emailLeak = checkRenderedText(rendered.text, "Email body");
      if (emailLeak) return { ok: false, error: emailLeak };
      // Display only: a placeholder marker reads as words in the card/pick
      // prompt; frozenSubject/frozenBody keep the sentinel and the send swaps
      // in the created page's URL.
      const display = (value: string) =>
        linkPlaceholder ? value.split(PORTFOLIO_LINK_PLACEHOLDER).join("your portfolio link") : value;
      return {
        ok: true,
        step: {
          type: "email",
          presetId: preset.id,
          variantId: variant.id,
          presetName: preset.name,
          channel: "email",
          presetType: preset.type,
          recipientName: context.agentName,
          attachments: emailFiles.attachments.map(freezeAttachment),
          inlinePhotos: emailFiles.inlinePhotos.map(freezeAttachment),
          subject: display(subject.text),
          body: display(rendered.text),
          // The send uses these: they keep the placeholder sentinel so
          // dispatch/frozen send can create the page and swap the real URL in.
          frozenSubject: subject.text,
          frozenBody: rendered.text,
          to,
          partPicks,
        },
      };
    }

    // Render each message on its own: one that can't be said exactly drops the
    // whole candidate rather than sending half the template.
    const rendered: string[] = [];
    for (const message of expandedMessages) {
      const result = tryRenderMessageBody(
        message,
        context.agentName,
        context.address,
        context.city,
        null,
        null,
        extras
      );
      if ("error" in result) return { ok: false, error: result.error };
      const leak = checkRenderedText(result.text, rendered.length === 0 ? "Text" : "More text");
      if (leak) return { ok: false, error: leak };
      rendered.push(result.text);
    }

    // Every link goes out as its own text; `text` stays the joined display
    // form older stored runs carry, and `parts` is what dispatch sends. The
    // placeholder sentinel stays in `parts` for dispatch to swap for the
    // created page's URL; display text says "your portfolio link" instead.
    const parts = splitLinkMessages(rendered);
    if (parts.length === 0) return { ok: false, error: `"${preset.name}" has no text.` };
    const stepResult: RenderedReplyStep = {
      type: "text",
      presetId: preset.id,
      variantId: variant.id,
      presetName: preset.name,
      channel: "sms",
      presetType: preset.type,
      recipientName: context.agentName,
      attachments: textFiles.map(freezeAttachment),
      text: linkPlaceholder
        ? parts.join("\n\n").split(PORTFOLIO_LINK_PLACEHOLDER).join("your portfolio link")
        : parts.join("\n\n"),
      parts,
      partPicks,
    };
    return { ok: true, step: stepResult };
  }

  return renderCandidates(matched, renderStep);
}
