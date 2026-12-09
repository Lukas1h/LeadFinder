import type { ExchangeMessage, RenderedCandidate } from "./types";
import { AUTO_REPLY_MODEL, formatExchange, parseJsonObject, type GeminiJsonCall, type ReadContext } from "./read";

/**
 * Step 6 of the reply pipeline: one Gemini call reads the exchange plus every
 * surviving candidate and returns only an index (or null). The AI never
 * supplies or edits text.
 */

export interface PickResult {
  /** Index into the rendered candidates, or null when none fits. */
  choice: number | null;
  /** False when Gemini thinks none of them reads like a natural human reply. */
  natural: boolean;
  reason: string;
}

export interface PickDeps {
  /** Tests inject this; production leaves it unset and callGemini is loaded lazily. */
  call?: GeminiJsonCall;
}

export function candidateText(candidate: RenderedCandidate): string {
  return candidate.steps
    .map((step) => {
      switch (step.type) {
        case "text":
          return step.text;
        case "email":
          return `[email to ${step.to}]\nSubject: ${step.subject}\n\n${step.body}`;
        case "set_status":
          return `[sets the agent's relationship status to ${step.relationshipStatus}]`;
        case "wait":
          return `[waits ${step.minutes} ${step.minutes === 1 ? "minute" : "minutes"}]`;
      }
    })
    .join("\n\n");
}

export function buildPickPrompt(
  exchange: ExchangeMessage[],
  candidates: RenderedCandidate[],
  context: ReadContext = {}
): string {
  const options = candidates
    .map((candidate, index) => `--- Candidate ${index}: ${candidate.label} ---\n${candidateText(candidate)}`)
    .join("\n\n");

  return `You are choosing whether Lukas, a real estate photographer, should send an automatic reply to an agent's first reply to his cold text. You do NOT write or edit text. You only choose one of the already-written candidates, or none.

${formatExchange(exchange, context)}

Candidates (each is a complete reply, in order):
${options}

Pick the candidate that reads as the most natural, human next message from Lukas in this conversation. Consider the agent's intent and what they asked for, the whole exchange, and whether the candidate says anything untrue or awkward. The candidates are the only allowed text; never combine, rewrite or invent a message.

Return ONLY JSON:
{
  "choice": the zero-based index of the best candidate, or null if none genuinely fits,
  "natural": true only if the chosen candidate would read like something Lukas would actually send,
  "reason": one short sentence explaining the choice
}`;
}

/** Validates the model's JSON; an out-of-range index is treated as no choice. */
export function parsePickResponse(text: string | null, count: number): PickResult | null {
  const parsed = parseJsonObject(text);
  if (!parsed) return null;

  let choice: number | null = null;
  if (parsed.choice !== null && parsed.choice !== undefined) {
    const raw = typeof parsed.choice === "string" ? Number(parsed.choice) : parsed.choice;
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < count) choice = raw;
  }
  return {
    choice,
    natural: parsed.natural === true,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 500) : "",
  };
}

export async function pickCandidate(
  exchange: ExchangeMessage[],
  candidates: RenderedCandidate[],
  context: ReadContext = {},
  deps: PickDeps = {}
): Promise<PickResult | null> {
  if (candidates.length === 0) return null;

  const call = deps.call;
  if (!call && process.env.USE_MOCK_GEMINI === "true") {
    return { choice: 0, natural: true, reason: "Mock pick." };
  }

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
      parts: [{ text: buildPickPrompt(exchange, candidates, context) }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
      },
      logLabel: "autoReply.pick",
    });
    return parsePickResponse(response, candidates.length);
  } catch (err) {
    console.error("autoReply.pick: request failed", err);
    return null;
  }
}
