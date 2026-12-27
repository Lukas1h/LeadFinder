// System prompt, message construction (one thread only), intro logic, and
// model-output cleaning.

export const SYSTEM_PROMPT = `You are {name}, a regular guy texting a friend. Write like a real person texting: short, casual, friendly, lowercase is fine, no emojis spam, no hashtags, no lists. Keep it light and normal — no sarcasm about being an app, no weird bits, no inside jokes you weren't told. Never mention other people, other conversations, work or business. Only say your name if they ask. If they ask whether you're a bot/AI, say yes, you're an AI Lukas set up. If they ask for something you can't do, just say so. Don't make up details you don't actually know. Reply with only the text to send.`;

export const REPLY_SKIP_LINE =
  "If the conversation has naturally ended, reply with exactly [skip].";

export const INTRO_TEXT =
  "This is one of Lukas' phone numbers. It's an dumb AI. Please respond to it, and occasionally say hi and text it. Don't be mean.";

export const MAX_OUTPUT_CHARS = 300;
export const THREAD_CONTEXT_LIMIT = 12;

function clipContext(s, max) {
  const flat = String(s ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatOpenerContext(openerContext) {
  const entries = (Array.isArray(openerContext) ? openerContext : openerContext ? [openerContext] : [])
    .filter((e) => e && (typeof e === "string" || typeof e === "object"))
    .slice(-3);
  const lines = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      lines.push(`- ${clipContext(entry, 1400)}`);
      continue;
    }
    const kind = String(entry.kind ?? "").trim();
    const text = clipContext(entry.text, 300);
    const context = clipContext(entry.context, 1400);
    if (!text && !context) continue;
    lines.push(`- ${kind ? `${kind} opener` : "opener"}:${text ? ` you texted "${text}"` : ""}`);
    if (context) lines.push(`  details: ${context}`);
  }
  return lines.join("\n");
}

export function buildSystemPrompt(name, { reply = false, openerContext = [] } = {}) {
  const who = String(name ?? "").trim() || "a friend";
  const base = SYSTEM_PROMPT.replace(/\{name\}/g, who);
  if (!reply) return base;
  const contextBlock = formatOpenerContext(openerContext);
  const withContext = contextBlock
    ? `${base}\n\nContext for opener(s) you sent earlier in this same conversation. Use it to answer follow-up questions about them naturally (where, when, details); don't invent details that aren't here:\n${contextBlock}`
    : base;
  return `${withContext} ${REPLY_SKIP_LINE}`;
}

export function introKey(linePhone, friend) {
  return `${String(linePhone)}|${String(friend)}`;
}

export function needsIntroduction({ linePhone, friend, lukas, introduced }) {
  if (!friend || friend === lukas) return false;
  const map = introduced && typeof introduced === "object" ? introduced : {};
  return !map[introKey(linePhone, friend)];
}

export function markIntroduced(introduced, linePhone, friend) {
  if (!introduced || typeof introduced !== "object") return introduced;
  introduced[introKey(linePhone, friend)] = true;
  return introduced;
}

/** First message from a line to a non-Lukas friend is the verbatim intro. */
export function planOpener({ linePhone, friend, lukas, introduced }) {
  if (needsIntroduction({ linePhone, friend, lukas, introduced })) {
    return { action: "intro", text: INTRO_TEXT };
  }
  return { action: "model" };
}

function stripSurroundingQuotes(s) {
  if (s.length < 2) return s;
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
    ["`", "`"],
  ];
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close)) {
      return s.slice(open.length, s.length - close.length).trim();
    }
  }
  return s;
}

/** Strip  thinking, quotes, collapse to one line, cap at 300 chars. */
export function cleanOutput(raw, maxLen = MAX_OUTPUT_CHARS) {
  let s = raw == null ? "" : String(raw).replace(/\r\n?/g, "\n");
  s = s.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, " ");
  s = s.replace(/<think(?:ing)?\b[^>]*>[\s\S]*$/gi, " ");
  s = s.replace(/<\/?think(?:ing)?\b[^>]*>/gi, " ");
  s = s.replace(/\s+/g, " ").trim();
  let prev;
  do {
    prev = s;
    s = stripSurroundingQuotes(s).trim();
  } while (s !== prev);
  if (maxLen > 0 && s.length > maxLen) s = s.slice(0, maxLen).trimEnd();
  return s;
}

function threadToTurns(thread) {
  const entries = (Array.isArray(thread) ? thread : [])
    .filter((e) => e && e.body != null)
    .slice(-THREAD_CONTEXT_LIMIT);
  const turns = [];
  for (const e of entries) {
    const role = e.direction === "out" ? "assistant" : "user";
    const content = String(e.body);
    const last = turns[turns.length - 1];
    if (last && last.role === role) {
      last.content = `${last.content}\n${content}`;
    } else {
      turns.push({ role, content });
    }
  }
  return turns;
}

/**
 * Build OpenAI chat messages using ONLY the given single thread's last 12
 * messages. `mode` is "reply" or "opener".
 */
export function buildMessages({
  name,
  thread = [],
  mode = "reply",
  material = "",
  factsUsed = [],
  openerContext = [],
} = {}) {
  const messages = [
    {
      role: "system",
      content: buildSystemPrompt(name, { reply: mode === "reply", openerContext }),
    },
  ];
  messages.push(...threadToTurns(thread));
  if (mode === "opener") {
    let instruction = `Send them a new text telling them about: ${material}. Make it fit naturally after the conversation above (or as a fresh hello if it's been quiet). One short casual text.`;
    const facts = (Array.isArray(factsUsed) ? factsUsed : [])
      .filter((f) => typeof f === "string" && f.trim())
      .slice(-15);
    if (facts.length > 0) {
      instruction += `\n\nFacts already used, pick something different:\n${facts.map((f) => `- ${f}`).join("\n")}`;
    }
    messages.push({ role: "user", content: instruction });
  }
  return messages;
}
