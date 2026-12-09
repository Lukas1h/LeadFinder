import { PORTFOLIO_LINK_PLACEHOLDER } from "@/lib/messageTemplate";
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
  /**
   * One short phrase for what the agent wants, in their own terms ("samples",
   * "price for Tuesday", "stop texting"). Optional: older model replies and
   * stored runs don't carry it.
   */
  agentWants?: string;
}

export interface PickDeps {
  /** Tests inject this; production leaves it unset and callGemini is loaded lazily. */
  call?: GeminiJsonCall;
}

/**
 * A text step's messages for the prompt: each part of a multi-message template
 * on its own line prefixed "> ", so Gemini judges every text the agent would
 * receive. Runs stored before parts existed only have the joined `text`.
 */
function textStepLines(step: { text: string } & { parts?: unknown }): string {
  const raw = Array.isArray(step.parts)
    ? step.parts.filter((part): part is string => typeof part === "string" && !!part.trim())
    : [];
  const messages = raw.length > 0 ? raw : [step.text];
  return messages
    .map((message) =>
      message
        .split(PORTFOLIO_LINK_PLACEHOLDER)
        .join("[portfolio link]")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")
    )
    .join("\n");
}

export function candidateText(candidate: RenderedCandidate): string {
  return candidate.steps
    .map((step) => {
      switch (step.type) {
        case "text":
          return textStepLines(step);
        case "email":
          return `[email to ${step.to}]\nSubject: ${step.subject.split(PORTFOLIO_LINK_PLACEHOLDER).join("[portfolio link]")}\n\n${step.body.split(PORTFOLIO_LINK_PLACEHOLDER).join("[portfolio link]")}`;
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

  return `You are deciding whether Lukas, a real estate photographer, should send an automatic reply to an agent's reply to his cold text. You do NOT write or edit text. You only choose one of the already-written candidates, or none.

${formatExchange(exchange, context)}

Candidates (each is a complete reply; its steps run in the order shown):
${options}

How to choose:
1. Read the agent's LAST message first, then the whole exchange. The reply must directly answer what the agent just said or asked — including anything they changed ("actually…", "on second thought…", a different date, a different address).
2. Sounding natural and human is the top requirement: it must read like something Lukas would actually type to this agent, in this conversation. Reject a candidate that is robotic, stilted, repetitive (it repeats something Lukas already sent), presumptuous, or that claims or assumes anything not in the exchange — a price, a booking, a visit, who they are, that they agreed to something they didn't.
3. When the agent asked for samples, examples, a portfolio link or pricing — or said "sure", "yes, send it", "send some over" — only a candidate that actually sends them qualifies (a text with the samples/portfolio link, an email with them, or a promise immediately followed by a step that sends them). A vague "I'll get something over" alone does not answer them.
4. Each "> " line of a text step is a separate text message the agent receives, in order (a link goes as its own text). Do not treat the lines as one paragraph, and never combine, reorder, rewrite or invent messages: the chosen candidate is the only allowed text.
5. If the agent raised a factual point or question — where they live, coverage area, company or team, pricing detail, anything answerable — a candidate that ignores it and just closes the conversation or declines does NOT answer them and does not qualify: return choice null so Lukas answers by hand. (Example: "I live in Oregon" met with a generic "thanks anyway" is a wrong automatic text, even if it sounds polite.)
6. If no candidate clearly fits, return choice null. When in doubt, abort: Lukas will answer by hand. A wrong automatic text is far worse than a late reply.

Return ONLY JSON:
{
  "choice": the zero-based index of the candidate to send, or null when none clearly fits,
  "natural": true only if the chosen candidate would read like a natural, human message from Lukas in this exact exchange (false when choice is null),
  "agent_wants": one short phrase for what the agent wants or asked for, in their own terms (e.g. "samples", "price for Tuesday", "a call", "stop texting"),
  "reason": one short sentence explaining the choice, or why none fits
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
  const result: PickResult = {
    choice,
    natural: parsed.natural === true,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 500) : "",
  };
  // Backward compatible: only present when the model returned it.
  if (typeof parsed.agent_wants === "string" && parsed.agent_wants.trim()) {
    result.agentWants = parsed.agent_wants.trim().slice(0, 120);
  }
  return result;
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
