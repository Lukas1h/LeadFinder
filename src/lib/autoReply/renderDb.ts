import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
  AGENT_RELATIONSHIP_STATUSES,
  messagePresetVariants,
  messagePresets,
  type MessageChannel,
  type ReplyStep,
} from "@/db/schema";
import { getMarkets } from "@/lib/marketsData";
import { variantsForMarket } from "@/lib/markets";
import { pickNextVariant, rotationSendCounts } from "@/lib/variantRotation";
import {
  PORTFOLIO_LINK_MARKER,
  tryRenderMessageBody,
  tryRenderSubject,
  checkRenderedText,
} from "@/lib/messageTemplate";
import { portfolioLinkForAgent } from "@/lib/portfolioLinkEmail";
import { recentWorkLine } from "@/lib/recentWork";
import { EMAIL_RE } from "@/lib/normalize";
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

/** The one text quick action that sends its second message (the portfolio builder's two texts). */
const PORTFOLIO_PRESET_NAME = "Portfolio link";

interface PresetRow {
  id: string;
  name: string;
  channel: MessageChannel;
  secondMessage: string | null;
}

interface VariantRow {
  id: string;
  presetId: string;
  label: string;
  subject: string | null;
  body: string;
  market: string | null;
}

/**
 * The DB-backed step renderer: resolves a rule's preset/variant, renders it
 * with the same engine (and the same variant rotation) the quick actions use,
 * fills {{portfolioLink}} with the agent's newest existing page, and drops a
 * step that can't be said exactly. An email also needs an address.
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
  const linkForAgent = async (): Promise<{ ok: true; url: string } | { ok: false; error: string }> => {
    if (portfolioLink === undefined) {
      const link = await portfolioLinkForAgent(context.agentId);
      portfolioLink = "url" in link ? link.url : null;
      if ("error" in link) return { ok: false, error: link.error };
    }
    if (portfolioLink == null) return { ok: false, error: "No portfolio link for this agent." };
    return { ok: true, url: portfolioLink };
  };

  async function loadPreset(presetId: string): Promise<PresetRow | null> {
    if (!presets.has(presetId)) {
      const [row] = await db
        .select({
          id: messagePresets.id,
          name: messagePresets.name,
          channel: messagePresets.channel,
          secondMessage: messagePresets.secondMessage,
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
      market: messagePresetVariants.market,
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
    if (preset.channel !== step.type) {
      return { ok: false, error: `"${preset.name}" is a ${preset.channel}, not a ${step.type}.` };
    }

    const variant = await loadVariant(preset.id, step.variantId ?? null);
    if (!variant) return { ok: false, error: `"${preset.name}" has no enabled variant for this market.` };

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

    const sendsSecondMessage = preset.name === PORTFOLIO_PRESET_NAME && !!preset.secondMessage?.trim();
    const usesPortfolioLink =
      variant.body.includes(PORTFOLIO_LINK_MARKER) ||
      (sendsSecondMessage && !!preset.secondMessage?.includes(PORTFOLIO_LINK_MARKER));
    if (usesPortfolioLink) {
      const link = await linkForAgent();
      if (!link.ok) return { ok: false, error: link.error };
      extras.portfolioLink = link.url;
    }

    const rendered = tryRenderMessageBody(
      variant.body,
      context.agentName,
      context.address,
      context.city,
      null,
      null,
      extras
    );
    if ("error" in rendered) return { ok: false, error: rendered.error };
    const leak = checkRenderedText(rendered.text, "Text");
    if (leak) return { ok: false, error: leak };

    if (step.type === "email") {
      const to = (context.readEmail?.trim() || context.agentEmail?.trim() || "").toLowerCase();
      if (!EMAIL_RE.test(to)) return { ok: false, error: "No email address for this agent." };
      const subject = tryRenderSubject(variant.subject ?? "", context.agentName, extras);
      if ("error" in subject) return { ok: false, error: subject.error };
      if (!subject.text.trim()) return { ok: false, error: `"${preset.name}" has no subject line.` };
      const emailLeak = checkRenderedText(rendered.text, "Email body");
      if (emailLeak) return { ok: false, error: emailLeak };
      return {
        ok: true,
        step: {
          type: "email",
          presetId: preset.id,
          variantId: variant.id,
          subject: subject.text,
          body: rendered.text,
          to,
        },
      };
    }

    // The portfolio quick action sends the template's second message right
    // after the first text; every other text quick action sends one message,
    // so only that one gets both in the pick prompt.
    let text = rendered.text;
    if (sendsSecondMessage && preset.secondMessage?.trim()) {
      const second = tryRenderMessageBody(
        preset.secondMessage,
        context.agentName,
        context.address,
        context.city,
        null,
        null,
        extras
      );
      if ("error" in second) return { ok: false, error: second.error };
      const secondLeak = checkRenderedText(second.text, "Second text");
      if (secondLeak) return { ok: false, error: secondLeak };
      text = `${text}\n\n${second.text}`;
    }

    const stepResult: RenderedReplyStep = {
      type: "text",
      presetId: preset.id,
      variantId: variant.id,
      text,
    };
    return { ok: true, step: stepResult };
  }

  return renderCandidates(matched, renderStep);
}
