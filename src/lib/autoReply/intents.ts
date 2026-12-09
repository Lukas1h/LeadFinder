/**
 * The fixed intent vocabulary for a first reply to a cold text. Gemini may
 * only pick from this list; the pipeline never lets it write message text.
 * See docs/AGENT-GUIDE.md "Auto replies".
 */

export const REPLY_INTENTS = [
  "send_examples",
  "has_photographer_send_examples",
  "has_photographer_no",
  "office_handles_it",
  "gave_email",
  "asks_price",
  "asks_scheduling",
  "wants_call",
  "not_interested",
  "stop",
  "hostile",
  "wrong_number",
  "question_other",
  "other",
] as const;

export type ReplyIntent = (typeof REPLY_INTENTS)[number];

export interface ReplyRead {
  intent: ReplyIntent;
  /** 0-1; the pipeline flags anything under 0.7 rather than answering. */
  confidence: number;
  /** They asked not to be contacted again ("STOP", "remove me"). */
  stop: boolean;
  /** Abusive, threatening or otherwise a hard stop. */
  hostile: boolean;
  /** An address they gave, or null. */
  email: string | null;
  contactName: string | null;
  contactPhone: string | null;
}

export function isReplyIntent(value: unknown): value is ReplyIntent {
  return typeof value === "string" && (REPLY_INTENTS as readonly string[]).includes(value);
}

/**
 * Never answer these. A plain "not interested" without a stop flag is still
 * read by the rules (it may get a polite close), but an explicit stop, a
 * hostile message, or `not_interested` with `stop: true` is a do-not-contact.
 */
export function shouldDoNotContact(read: Pick<ReplyRead, "intent" | "stop" | "hostile">): boolean {
  return read.stop || read.hostile || read.intent === "stop" || read.intent === "hostile";
}

/** Gemini's read wasn't sure enough to answer on its own. */
export const MIN_READ_CONFIDENCE = 0.7;

export function isLowConfidence(read: Pick<ReplyRead, "confidence">, min = MIN_READ_CONFIDENCE): boolean {
  return !Number.isFinite(read.confidence) || read.confidence < min;
}
