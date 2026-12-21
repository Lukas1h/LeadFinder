import type { MessageChannel, PresetType, ReplyCandidate, ReplyStep } from "@/db/schema";

/**
 * Shared shapes for the auto-reply pipeline (docs/AGENT-GUIDE.md "Auto
 * replies"). Kept free of DB/Next imports so scripts/auto-reply.test.mts can
 * exercise the matching/rendering/decision logic with in-memory facts.
 */

/** One message in the exchange Gemini reads. Oldest → newest. */
export interface ExchangeMessage {
  direction: "in" | "out";
  body: string | null;
  sentAt: Date;
}

/** Everything a reply_rules condition can test, resolved by lib/autoReply/trigger.ts. */
export interface ReplyFacts {
  /** The fixed intent list (lib/autoReply/intents.ts). */
  intent: string;
  /** The line's market key, or null for an unattached line. */
  market: string | null;
  lineId: string;
  /** The template and variant of the cold text being answered. */
  coldPresetId: string | null;
  coldVariantId: string | null;
  bigBrokerage: boolean;
  hasActiveListing: boolean;
  newAgent: boolean;
  hasPortfolioLink: boolean;
  hasEmail: boolean;
  messageHasEmail: boolean;
  /** 0 = Sunday, in the line's time zone. */
  weekday: number;
  /** Minute of day (0-1439) in the line's time zone. */
  localMinute: number;
  /** How long after the cold text this reply came, or null when unknown. */
  replyMinutes: number | null;
}

/** A rule's candidate before rendering, tagged with the rule that offered it. */
export interface MatchedCandidate extends ReplyCandidate {
  ruleId: string;
}

/**
 * One file frozen into a rendered step: its bytes exactly as the preset held
 * them at render time, so a later edit or deletion of that preset/attachment
 * cannot change what a scheduled run sends. `dataBase64` is null only for an
 * attachment that had no bytes stored (its name/content type still go along).
 */
export interface FrozenAttachment {
  filename: string;
  contentType: string | null;
  dataBase64: string | null;
}

/**
 * The preset facts a send needs, snapshotted when the candidate is rendered
 * (2026-12-09). Runs stored before this carry none of it; dispatch falls back
 * to resolving the preset by id for those.
 */
export interface FrozenStepMeta {
  /** The preset's display name at render time (for recording and messages). */
  presetName?: string;
  /** The preset's channel at render time; a send never re-reads it. */
  channel?: MessageChannel;
  /** The preset's type at render time (message_sends needs it). */
  presetType?: PresetType;
  /** Who the rendered text greeted, if anything. */
  recipientName?: string | null;
  /** The market-filtered files the send attaches, bytes included. */
  attachments?: FrozenAttachment[];
  /** Email only: the photos this variant shows in the body, bytes included. */
  inlinePhotos?: FrozenAttachment[];
  /**
   * Email only: the exact subject/body to send, which can still carry the
   * PORTFOLIO_LINK_PLACEHOLDER sentinel (subject/body above are the display
   * form that says "your portfolio link" instead).
   */
  frozenSubject?: string;
  frozenBody?: string;
  /** Which {{> part}} versions the rendered text/email used (null when none). */
  partPicks?: Record<string, string> | null;
}

/** A step that survived rendering; this is exactly what a live run would send. */
export type RenderedReplyStep =
  | ({
      type: "text";
      presetId: string;
      variantId: string | null;
      /** `parts.join("\n\n")`, kept for display and for runs stored before parts existed. */
      text: string;
      /** The rendered, link-split messages; each one is sent as its own text. */
      parts?: string[];
    } & FrozenStepMeta)
  | ({
      type: "email";
      presetId: string;
      variantId: string;
      subject: string;
      body: string;
      to: string;
    } & FrozenStepMeta)
  | { type: "set_status"; relationshipStatus: string }
  | { type: "wait"; minutes: number };

/** One fully rendered candidate, as stored on reply_runs.candidates. */
export interface RenderedCandidate {
  label: string;
  ruleId: string;
  steps: RenderedReplyStep[];
}

/** What one step's renderer is allowed to hand back. */
export type RenderStepResult =
  | { ok: true; step: RenderedReplyStep }
  | { ok: false; error: string };

/** The renderer injected into renderCandidates; the DB implementation lives in renderDb.ts. */
export type RenderStep = (step: Exclude<ReplyStep, { type: "wait" }>) => Promise<RenderStepResult>;
