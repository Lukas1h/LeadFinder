// Minimal OpenCode Go (OpenAI chat format) client with injected fetch.
// No tools, max_tokens 400, reasoning_effort low; one retry after 20s.

import { randomUUID } from "node:crypto";

export const GO_API_URL = "https://opencode.ai/zen/go/v1/chat/completions";
export const DEFAULT_MODEL = "deepseek-v4.1-flash";
export const MAX_TOKENS = 1000;
export const RETRY_DELAY_MS = 20_000;
export const REQUEST_TIMEOUT_MS = 90_000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clip(s, max = 200) {
  const flat = String(s ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) : flat;
}

export function makeSessionId() {
  return randomUUID();
}

async function requestOnce({
  apiKey,
  model,
  messages,
  fetchImpl,
  timeoutMs,
  sessionId,
}) {
  const body = {
    model: model || DEFAULT_MODEL,
    messages,
    max_tokens: MAX_TOKENS,
    reasoning_effort: "low",
  };
  const opts = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "x-opencode-session": sessionId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  };
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    opts.signal = AbortSignal.timeout(timeoutMs || REQUEST_TIMEOUT_MS);
  }
  const res = await fetchImpl(GO_API_URL, opts);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${clip(text, 300)}`);
  }
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`invalid JSON response: ${clip(text, 200)}`);
  }
  const message =
    data && Array.isArray(data.choices) && data.choices[0] && data.choices[0].message;
  if (!message || typeof message !== "object") {
    throw new Error("response missing choices[0].message");
  }
  if (typeof message.content !== "string") {
    throw new Error("response message content is not a string");
  }
  return message.content;
}

/**
 * Call the model. Injects fetch/sleep for tests. Returns raw content string.
 * Retries once after retryDelayMs (20 s) on any API error, then throws.
 */
export async function callModel({
  apiKey,
  model = DEFAULT_MODEL,
  messages,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  retryDelayMs = RETRY_DELAY_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  log = () => {},
} = {}) {
  if (!apiKey) throw new Error("missing go API key");
  if (!Array.isArray(messages)) throw new Error("messages must be an array");
  if (typeof fetchImpl !== "function") throw new Error("fetch implementation is required");

  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await sleep(retryDelayMs);
    }
    const sessionId = makeSessionId();
    try {
      return await requestOnce({
        apiKey,
        model,
        messages,
        fetchImpl,
        timeoutMs,
        sessionId,
      });
    } catch (err) {
      lastError = err;
      const msg = clip(err && err.message ? err.message : String(err), 200);
      if (attempt === 0) {
        log(`llm: API error (${msg}); retrying once in ${Math.round(retryDelayMs / 1000)}s`);
      } else {
        log(`llm: API error (${msg}); giving up on this item`);
      }
    }
  }
  throw lastError || new Error("llm request failed");
}
