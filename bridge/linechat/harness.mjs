// Minimal built-in agent harness for linechat.
// Calls the OpenCode Go API (OpenAI-compatible) directly with a small set of
// local tools, so the daemon runs without the `opencode` binary.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const API_URL = "https://opencode.ai/zen/go/v1/chat/completions";
const TZ = "America/Los_Angeles";
const REQUEST_TIMEOUT_MS = 90_000;
const REQUEST_RETRY_DELAY_MS = 3_000;
const MAX_ROUNDS = 16;
const MAX_TOKENS = 1500;
const BASH_TIMEOUT_MS = 90_000;
const BASH_OUTPUT_MAX = 6_000;
const READ_MAX = 20_000;
const SQL_MAX = 8_000;

function expandTilde(p, home = process.env.HOME || "") {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

function formatNow() {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return fmt.format(new Date());
}

export function buildSystemPrompt(persona, config) {
  const agentsRoot = expandTilde(config.agentsRoot);
  const personaDir = path.join(agentsRoot, persona);
  const personaText = fs.readFileSync(path.join(personaDir, "PERSONA.md"), "utf8").trim();
  const notesPath = path.join(personaDir, "NOTES.md");
  let notesText = "";
  if (fs.existsSync(notesPath)) {
    notesText =
      "Your notes (yours to edit with write_file):\n" +
      fs.readFileSync(notesPath, "utf8");
  }
  const parts = [personaText];
  const queriesPath = path.join(personaDir, "QUERIES.md");
  if (fs.existsSync(queriesPath)) parts.push(fs.readFileSync(queriesPath, "utf8").trim());
  if (notesText) parts.push(notesText);
  parts.push(`Today is ${formatNow()}.`);
  return parts.join("\n\n");
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run a shell command in your persona directory. Returns exit code, stdout, and stderr.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The bash command to run." },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file (relative to your persona directory, or absolute).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path to read." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Write a text file inside your persona directory (relative paths are resolved there). Creates directories as needed.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path to write." },
          content: { type: "string", description: "Full file contents." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_text",
      description:
        "Send one text from the line you are chatting on to a person. Only people chat mode is enabled for can be texted (your human and the enabled friends). For anyone else the result comes back needs_confirmation and NOTHING is sent: ask your human first, and only call again with enable_chat_mode=true after they say yes. Agents can never be texted this way.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Recipient phone number." },
          text: { type: "string", description: "The text to send (one text, in character)." },
          enable_chat_mode: {
            type: "boolean",
            description:
              "Set true ONLY after your human confirmed enabling chat mode with this person. Default false.",
          },
        },
        required: ["to", "text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "sql",
      description:
        "Run a read-only SQL query against the Postgres database. Returns rows as JSON.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "SQL query to execute (read-only)." },
        },
        required: ["query"],
      },
    },
  },
];

function truncateMiddle(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const marker = `\n...[truncated ${s.length - max} chars]...\n`;
  if (marker.length >= max) return s.slice(0, max);
  const keep = max - marker.length;
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return s.slice(0, head) + marker + s.slice(s.length - tail);
}

function truncateHead(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n...[truncated ${s.length - max} chars]`;
}

function runBash(command, cwd, signal) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("/bin/bash", ["-lc", command], {
        cwd,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve(`error starting bash: ${e && e.message ? e.message : String(e)}`);
      return;
    }
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timedOut = false;
    let killTimer = null;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finish = (text) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(text);
    };
    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1000);
      if (typeof killTimer.unref === "function") killTimer.unref();
    };
    const onAbort = () => {
      killChild();
      finish("error: aborted");
    };

    timer = setTimeout(() => {
      timedOut = true;
      killChild();
      // If the child somehow does not exit, resolve shortly after.
      setTimeout(() => {
        const combined = formatBashResult(null, stdout, stderr, true);
        finish(combined);
      }, 2000).unref?.();
    }, BASH_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.length > 500_000) stdout = stdout.slice(-500_000);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 500_000) stderr = stderr.slice(-500_000);
    });
    child.on("error", (err) => {
      finish(`error spawning bash: ${err && err.message ? err.message : String(err)}`);
    });
    child.on("close", (code, sig) => {
      finish(formatBashResult({ code, sig }, stdout, stderr, timedOut));
    });
  });
}

function formatBashResult(status, stdout, stderr, timedOut) {
  const bits = [];
  if (timedOut) bits.push("exit code: timeout");
  else if (status && status.code !== null && status.code !== undefined)
    bits.push(`exit code: ${status.code}`);
  else bits.push(`exit code: signal ${status && status.sig}`);
  let out = bits.join("\n");
  if (stdout) out += `\nstdout:\n${stdout}`;
  if (stderr) out += `\nstderr:\n${stderr}`;
  return truncateMiddle(out, BASH_OUTPUT_MAX);
}

const neonCache = new Map();

async function loadNeon(config) {
  const moduleRoot = path.resolve(expandTilde(config.neonModule || process.cwd()));
  const key = moduleRoot;
  if (neonCache.has(key)) return neonCache.get(key);
  const req = createRequire(path.join(moduleRoot, "package.json"));
  const resolved = req.resolve("@neondatabase/serverless");
  const p = import(pathToFileURL(resolved).href).then((mod) => {
    const m = mod && mod.neon ? mod : mod && mod.default ? mod.default : mod;
    if (!m || typeof m.neon !== "function") {
      throw new Error("neon export not found in @neondatabase/serverless");
    }
    return m.neon;
  });
  neonCache.set(key, p);
  try {
    return await p;
  } catch (e) {
    neonCache.delete(key);
    throw e;
  }
}

async function runSql(query, config) {
  try {
    const urlPath = expandTilde(config.roDbUrlFile);
    const url = fs.readFileSync(urlPath, "utf8").trim();
    if (!url) return "error: roDbUrlFile is empty";
    const neon = await loadNeon(config);
    const result = await neon(url).query(query);
    const rows = result && Array.isArray(result.rows) ? result.rows : result;
    let json;
    try {
      json = JSON.stringify(rows, (k, v) => (typeof v === "bigint" ? v.toString() : v));
    } catch (e) {
      json = String(rows);
    }
    return truncateHead(json ?? "null", SQL_MAX);
  } catch (e) {
    return `error: ${e && e.message ? e.message : String(e)}`;
  }
}

/** Call the linechat send-text endpoint as this thread's persona. Never throws. */
async function callSendText(config, thread, args) {
  if (!thread?.lineId) return "error: no line context for send_text in this conversation";
  const to = typeof args?.to === "string" ? args.to : "";
  const text = typeof args?.text === "string" ? args.text.trim() : "";
  if (!to || !text) return "error: send_text needs to and text";
  try {
    const tokenPath = expandTilde(config.tokenFile, process.env.HOME || "");
    const token = fs.readFileSync(tokenPath, "utf8").trim();
    const base = String(config.url || "").replace(/\/+$/, "");
    const res = await fetch(`${base}/api/linechat/v1/send-text`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        lineId: thread.lineId,
        to,
        text: text.slice(0, 700),
        enableChatMode: args?.enable_chat_mode === true,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return `error: ${data?.error || `HTTP ${res.status}`}`;
    }
    return JSON.stringify(data).slice(0, 1000);
  } catch (e) {
    return `error: send_text failed (${e && e.message ? e.message : String(e)})`;
  }
}

async function executeTool(name, args, ctx) {
  const { personaDir, config, signal, thread } = ctx;
  switch (name) {
    case "bash": {
      const command = typeof args.command === "string" ? args.command : "";
      if (!command) return "error: command is required";
      return await runBash(command, personaDir, signal);
    }
    case "read_file": {
      const p = typeof args.path === "string" ? args.path : "";
      if (!p) return "error: path is required";
      const full = path.isAbsolute(p) ? p : path.resolve(personaDir, p);
      try {
        const text = fs.readFileSync(full, "utf8");
        return truncateHead(text, READ_MAX);
      } catch (e) {
        return `error reading ${p}: ${e && e.message ? e.message : String(e)}`;
      }
    }
    case "write_file": {
      const p = typeof args.path === "string" ? args.path : "";
      if (!p) return "error: path is required";
      const base = path.resolve(personaDir);
      const full = path.isAbsolute(p)
        ? path.resolve(p)
        : path.resolve(base, p);
      const rel = path.relative(base, full);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
        return `error: refusing to write outside persona directory: ${p}`;
      }
      const content = typeof args.content === "string" ? args.content : String(args.content ?? "");
      try {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
        return `wrote ${content.length} char(s) to ${rel}`;
      } catch (e) {
        return `error writing ${p}: ${e && e.message ? e.message : String(e)}`;
      }
    }
    case "sql": {
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) return "error: query is required";
      return await runSql(query, config);
    }
    case "send_text": {
      return await callSendText(config, thread, args || {});
    }
    default:
      return `error: unknown tool ${name}`;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function requestOnce({ apiKey, sessionId, body, signal, log }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error("aborted");
    }
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "x-opencode-session": sessionId,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { res, text, data };
  } catch (e) {
    if (timedOut) {
      const err = new Error(`request timed out after ${REQUEST_TIMEOUT_MS}ms`);
      err.retryable = true;
      throw err;
    }
    if (signal && signal.aborted) throw new Error("aborted");
    if (e && (e.name === "TypeError" || e.name === "FetchError")) {
      e.retryable = true;
    }
    // Treat generic network errors as retryable.
    if (e && !e.retryable) e.retryable = true;
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

async function chatCompletion({ apiKey, sessionId, body, signal, log }) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(REQUEST_RETRY_DELAY_MS, signal);
    try {
      const { res, text, data } = await requestOnce({
        apiKey,
        sessionId,
        body,
        signal,
        log,
      });
      if (!res.ok) {
        const err = new Error(
          `HTTP ${res.status}: ${String(text || "").slice(0, 500)}`
        );
        if (res.status === 429 || res.status >= 500) {
          err.retryable = true;
          lastErr = err;
          if (attempt === 0) {
            if (log) log(`harness: HTTP ${res.status}; retrying once in 3s`);
            continue;
          }
        }
        throw err;
      }
      if (!data || typeof data !== "object") {
        throw new Error(`invalid JSON response from API: ${String(text).slice(0, 200)}`);
      }
      const message =
        data.choices &&
        Array.isArray(data.choices) &&
        data.choices[0] &&
        data.choices[0].message;
      if (!message || typeof message !== "object") {
        throw new Error(`API response missing choices[0].message: ${String(text).slice(0, 300)}`);
      }
      return message;
    } catch (e) {
      lastErr = e;
      if (signal && signal.aborted) throw e;
      if (e && e.retryable && attempt === 0) {
        if (log) log(`harness: network error (${e.message}); retrying once in 3s`);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error("request failed");
}

function easternDay() {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(new Date());
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export async function runAgent({
  persona,
  messages,
  config,
  log,
  sessionId,
  signal,
  thread = null,
}) {
  const logFn = typeof log === "function" ? log : () => {};
  const cfg = config || {};
  const home = process.env.HOME || "";
  const agentsRoot = expandTilde(cfg.agentsRoot, home);
  const personaDir = path.join(agentsRoot, persona);
  const goKeyPath = expandTilde(cfg.goKeyFile, home);
  const apiKey = fs.readFileSync(goKeyPath, "utf8").trim();
  if (!apiKey) throw new Error("go key file is empty");
  const sid = sessionId || `linechat-${persona}-${easternDay()}`;
  const model = cfg.model || "deepseek-v4.1-flash";

  const toolCtx = { personaDir, config: cfg, signal, thread };

  const workingMessages = (Array.isArray(messages) ? messages : []).map((m) =>
    Object.assign({}, m)
  );

  let lastContent = "";

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const useTools = Array.isArray(cfg.toolPersonas) && cfg.toolPersonas.includes(persona);
    const body = useTools
      ? { model, messages: workingMessages, tools: TOOLS, tool_choice: "auto", max_tokens: MAX_TOKENS }
      : { model, messages: workingMessages, max_tokens: MAX_TOKENS };
    const message = await chatCompletion({
      apiKey,
      sessionId: sid,
      body,
      signal,
      log: logFn,
    });
    const content = typeof message.content === "string" ? message.content : "";
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    lastContent = content;

    if (toolCalls.length === 0) {
      return content;
    }

    const assistantMsg = {
      role: "assistant",
      content: message.content ?? "",
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.function && tc.function.name,
          arguments: tc.function && tc.function.arguments,
        },
      })),
    };
    workingMessages.push(assistantMsg);

    for (const tc of toolCalls) {
      const fnName = (tc.function && tc.function.name) || "";
      const rawArgs = tc.function && tc.function.arguments;
      let args = {};
      let parseErr = null;
      try {
        if (typeof rawArgs === "string" && rawArgs.trim()) {
          args = JSON.parse(rawArgs);
        } else if (rawArgs && typeof rawArgs === "object") {
          args = rawArgs;
        }
      } catch (e) {
        parseErr = e;
        args = {};
      }
      const argsForLog =
        typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
      logFn(`harness tool ${fnName}: ${String(argsForLog).slice(0, 120)}`);

      let resultText;
      if (parseErr) {
        resultText = `error: invalid JSON arguments: ${parseErr.message}`;
      } else {
        try {
          resultText = await executeTool(fnName, args || {}, toolCtx);
        } catch (e) {
          resultText = `error: ${e && e.message ? e.message : String(e)}`;
        }
      }
      workingMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: String(resultText ?? ""),
      });
    }
  }

  // Round limit reached with tool calls still requested: one final call
  // without tools so the model must answer in text.
  const finalBody = {
    model,
    messages: [
      ...workingMessages,
      {
        role: "user",
        content:
          "(No more tools. Answer Lukas now with what you have — if you didn't find it, say so casually. Put the texts between <texts> and </texts>.)",
      },
    ],
    max_tokens: MAX_TOKENS,
  };
  const finalMessage = await chatCompletion({
    apiKey,
    sessionId: sid,
    body: finalBody,
    signal,
    log: logFn,
  });
  lastContent = typeof finalMessage.content === "string" ? finalMessage.content : "";
  return lastContent;
}

export default { runAgent, buildSystemPrompt };
