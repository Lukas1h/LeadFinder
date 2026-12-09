import { REPLY_INTENTS, isReplyIntent, type ReplyIntent, type ReplyRead } from "./intents";
import type { ExchangeMessage } from "./types";

/**
 * Step 2 of the reply pipeline: one Gemini call reads the agent's whole first
 * reply burst. It returns facts only (intent, confidence, stop/hostile, an
 * address they gave) and is never allowed to write message text.
 *
 * The model matches src/lib/draftMessage.ts (Gemini 3.5 Flash, the repo's
 * newest flash), and USE_MOCK_GEMINI is honoured the same way: a mock read is
 * deliberately low-confidence, so a dev/test environment flags the run rather
 * than replying from a mock.
 */

export const AUTO_REPLY_MODEL = "gemini-3.5-flash";

export interface ReadContext {
  agentName?: string | null;
  brokerage?: string | null;
  address?: string | null;
  city?: string | null;
  marketLabel?: string | null;
  linePhone?: string | null;
}

export interface GeminiJsonCall {
  (input: {
    model: string;
    apiKey: string;
    parts: { text: string }[];
    generationConfig: Record<string, unknown>;
    logLabel: string;
  }): Promise<string | null>;
}

export interface ReadDeps {
  /** Tests inject this; production leaves it unset and callGemini is loaded lazily. */
  call?: GeminiJsonCall;
}

const SUBJECT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function formatExchange(exchange: ExchangeMessage[], context: ReadContext = {}): string {
  const who = context.agentName?.trim() || "The agent";
  const header = [
    context.agentName ? `Agent: ${context.agentName}` : null,
    context.brokerage ? `Brokerage: ${context.brokerage}` : null,
    context.address ? `Listing: ${context.address}${context.city ? `, ${context.city}` : ""}` : null,
    context.marketLabel ? `Market: ${context.marketLabel}` : null,
  ]
    .filter((line): line is string => !!line)
    .join("\n");

  const rows = exchange.map((message) => {
    const body = message.body?.replace(/\s+/g, " ").trim() || "(attachment or empty)";
    const day = SUBJECT_DAYS[message.sentAt.getUTCDay()];
    const time = message.sentAt.toISOString().slice(11, 16);
    const speaker = message.direction === "in" ? who : "Lukas";
    return `[${day} ${time} UTC] ${speaker}: ${body}`;
  });

  return [header, "Exchange (oldest first):", ...rows].filter(Boolean).join("\n");
}

export function buildReadPrompt(exchange: ExchangeMessage[], context: ReadContext = {}): string {
  return `You are reading a real estate agent's reply to a cold text from Lukas, a real estate photographer. Extract what the reply means. Do NOT write a reply, a draft, or any message text.

${formatExchange(exchange, context)}

Read the whole exchange, and weigh the agent's LAST message most: it can change what earlier ones said ("actually, don't bother", "Tuesday works instead"). Only read the agent's own messages as their intent — Lukas's texts are context for what they are answering.

Return ONLY a JSON object with exactly these fields:
{
  "intent": one of ${REPLY_INTENTS.map((intent) => `"${intent}"`).join(", ")},
  "confidence": a number from 0 to 1 (how sure you are of the intent),
  "stop": true only if they asked not to be contacted again ("stop", "remove me", "unsubscribe", "don't text me again"),
  "hostile": true if the message is abusive, threatening, or clearly hostile,
  "email": the email address they gave, lowercase, or null,
  "contactName": a different name they gave for themselves, or null,
  "contactPhone": a phone number they gave (digits as written), or null
}

Intent guide:
- send_examples: they want samples, pricing, a portfolio link, or simply said yes / go ahead / "sure, send it". A bare "sure", "yes", "ok", "send it" is send_examples, not other.
- has_photographer_send_examples: they already have a photographer but still want to see examples or pricing.
- has_photographer_no: they already have a photographer and want nothing from Lukas.
- office_handles_it: their office, brokerage or marketing team handles photography.
- gave_email: the main point is an email address they provided.
- asks_price: they ask what it costs / for a pricing sheet, even if they also gave an email.
- asks_scheduling: they ask about a date, time, or booking a shoot.
- wants_call: they ask Lukas to call them.
- not_interested: a no / not right now / no need / "I'm all set", without an explicit stop. A statement about where they live, where they are based, or which area they cover is NOT a decline — it raises a coverage point Lukas can answer ("I live in Oregon" to a Sacramento pitch), so it is question_other unless they also clearly decline.
- stop: an explicit stop or do-not-contact request.
- hostile: abusive or threatening (also set hostile true).
- wrong_number: they say this is the wrong number or not their phone.
- question_other: any other question or factual point (who are you, where did you get my number, do you shoot video…, where are you based, do you cover this area, I live in…, we have teams in…, what company are you with…).
- other: anything else, including a bare acknowledgement that fits nothing above.

Rules:
- "Doesn't have a photographer" is NOT has_photographer_no.
- A polite decline without "stop" is not_interested, not stop. Never set stop on a maybe, a price objection or a "not right now".
- If they both decline and say stop, set intent stop and stop true.
- "Who is this?" / "Where did you get my number?" is question_other with a lower confidence if it could also be a complaint.
- A location/coverage statement ("I live in Oregon", "we're in Bend", "wrong city") is question_other, never not_interested — unless the same message also clearly declines ("…so no thanks"), in which case use the decline intent.
- Never invent an email or phone number: copy only one actually written in their message.
- If the intent is genuinely ambiguous, choose the closest one and lower the confidence; do not guess a stop, a booking or an email.`;
}

/** Strip a code fence and find the JSON object in the response. */
export function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    return parsed != null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const EMAIL = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}/i;

function textOrNull(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** Validates Gemini's JSON into the fixed read shape; unknown intents become "other". */
export function parseReadResponse(text: string | null): ReplyRead | null {
  const parsed = parseJsonObject(text);
  if (!parsed) return null;

  const confidence = Number(parsed.confidence);
  const emailRaw = textOrNull(parsed.email, 320);
  const email = emailRaw?.match(EMAIL)?.[0]?.toLowerCase() ?? null;
  return {
    intent: (isReplyIntent(parsed.intent) ? parsed.intent : "other") as ReplyIntent,
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    stop: parsed.stop === true,
    hostile: parsed.hostile === true,
    email,
    contactName: textOrNull(parsed.contactName),
    contactPhone: textOrNull(parsed.contactPhone, 40),
  };
}

/** The mock read is intentionally uncertain: a mock run flags instead of sending. */
function mockRead(): ReplyRead {
  return {
    intent: "other",
    confidence: 0.5,
    stop: false,
    hostile: false,
    email: null,
    contactName: null,
    contactPhone: null,
  };
}

export async function readReply(
  exchange: ExchangeMessage[],
  context: ReadContext = {},
  deps: ReadDeps = {}
): Promise<ReplyRead | null> {
  const call = deps.call;
  if (!call && process.env.USE_MOCK_GEMINI === "true") return mockRead();

  try {
    let invoke = call;
    if (!invoke) {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) return null;
      const { callGemini } = await import("@/lib/gemini");
      invoke = (input) => callGemini(input);
    }
    const apiKey = process.env.GEMINI_API_KEY ?? "test-key";
    const response = await invoke({
      model: AUTO_REPLY_MODEL,
      apiKey,
      parts: [{ text: buildReadPrompt(exchange, context) }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
      logLabel: "autoReply.read",
    });
    return parseReadResponse(response);
  } catch (err) {
    console.error("autoReply.read: request failed", err);
    return null;
  }
}
