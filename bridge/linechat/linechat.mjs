#!/usr/bin/env node
// LeadFinder linechat daemon.
// Polls the linechat HTTP API for texts from Lukas, answers in the line's
// persona via the built-in harness agent, and queues reply texts back through
// the API.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runAgent, buildSystemPrompt } from "./harness.mjs";

const HOME = os.homedir();
const BASE_DIR = path.join(HOME, ".leadfinder-linechat");
const STATE_PATH = path.join(BASE_DIR, "state.json");
const LOG_PATH = path.join(BASE_DIR, "linechat.log");
const PID_PATH = path.join(BASE_DIR, "linechat.pid");
const DEFAULT_CONFIG_PATH = path.join(BASE_DIR, "config.json");

const TZ = "America/Los_Angeles";
const DEBOUNCE_MS = 4_000;
const RUN_TIMEOUT_MS = 300_000;
const MAX_RUNS = 3;
/** Texts per reply: chat answers stay short; the 916 assistant may report back in a few. */
const MAX_TEXTS = 4;
const MAX_CHAT_TEXTS = 2;
const MAX_TEXT_LEN = 600;
const HANDLED_LIMIT = 500;
const API_TIMEOUT_MS = 30_000;
const TICK_MS = 250;

const INSTRUCTION =
  "Reply as yourself. Put ONLY the texts you send between <texts> and </texts>, one text per line. Usually 1 line, 2 at most (3 only when delivering something they asked for). No markdown.";

const DEFAULT_CONFIG = {
  url: "https://gallery.lukashahn.art",
  tokenFile: "~/.leadfinder-linechat/token",
  goKeyFile: "~/.leadfinder-linechat/gokey",
  roDbUrlFile: "~/.leadfinder-linechat/ro-url",
  neonModule: process.cwd(),
  agentsRoot: "~/.leadfinder-linechat/agents",
  model: "deepseek-v4.1-flash",
  pollMs: 3_000,
  personas: {},
};

// ---------- logging ----------

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, line + "\n");
  } catch {
    // logging must never take the daemon down
  }
}

function errText(err) {
  return err && err.message ? err.message : String(err);
}

// ---------- args / config ----------

function expandTilde(p) {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return HOME;
  if (p.startsWith("~/")) return path.join(HOME, p.slice(2));
  return p;
}

function parseArgs(argv) {
  const args = {
    once: false,
    dryRun: false,
    test: undefined,
    line: undefined,
    agent: undefined,
    configPath: DEFAULT_CONFIG_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case "--config":
        args.configPath = expandTilde(need());
        break;
      case "--once":
        args.once = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--test":
        args.test = need();
        break;
      case "--line":
        args.line = need();
        break;
      case "--handle":
        args.handle = need();
        break;
      case "--agent":
        args.agent = need();
        break;
      default:
        throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

function loadConfig(configPath) {
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw);
  const cfg = { ...DEFAULT_CONFIG, ...parsed };
  cfg.url = String(cfg.url || DEFAULT_CONFIG.url).replace(/\/+$/, "");
  cfg.tokenFile = expandTilde(cfg.tokenFile);
  cfg.goKeyFile = expandTilde(cfg.goKeyFile);
  cfg.roDbUrlFile = expandTilde(cfg.roDbUrlFile);
  cfg.neonModule = expandTilde(cfg.neonModule);
  cfg.agentsRoot = expandTilde(cfg.agentsRoot);
  cfg.pollMs =
    Number.isFinite(Number(cfg.pollMs)) && Number(cfg.pollMs) > 0
      ? Number(cfg.pollMs)
      : DEFAULT_CONFIG.pollMs;
  cfg.model = cfg.model || DEFAULT_CONFIG.model;
  cfg.lines = Array.isArray(cfg.lines) ? cfg.lines.map(String) : [];
  cfg.toolRoutes = Array.isArray(cfg.toolRoutes) ? cfg.toolRoutes : [];
  cfg.toolPersonas = ["assistant"];
  return cfg;
}

/**
 * Which prompt folder answers a conversation: "assistant" (tools) for a
 * line/contact pair in config.toolRoutes, "chat" (no tools) for any other
 * contact on a configured line, null for a line not in config.lines.
 */
function personaFor(cfg, linePhone, handle) {
  if (!cfg.lines.includes(linePhone)) return null;
  const tool = cfg.toolRoutes.some((r) => r && r.line === linePhone && r.handle === handle);
  return tool ? "assistant" : "chat";
}

function readToken(cfg) {
  const tokenPath = expandTilde(cfg.tokenFile);
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  if (!token) throw new Error("token file is empty");
  return token;
}

// ---------- HTTP API ----------

async function apiRequest(cfg, method, urlPath, body) {
  const token = readToken(cfg);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  const opts = {
    method,
    headers,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(cfg.url + urlPath, opts);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(
      `HTTP ${res.status} ${method} ${urlPath}: ${String(text || "").slice(0, 500)}`
    );
  }
  if (!data || typeof data !== "object") {
    throw new Error(`invalid JSON response from ${method} ${urlPath}`);
  }
  if (data.error) {
    throw new Error(`${method} ${urlPath} error: ${String(data.error).slice(0, 500)}`);
  }
  return data;
}

async function getInbox(cfg, since) {
  return apiRequest(
    cfg,
    "GET",
    `/api/linechat/v1/inbox?since=${encodeURIComponent(since)}`
  );
}

async function postSend(cfg, lineId, to, texts, delaysMs) {
  const data = await apiRequest(cfg, "POST", "/api/linechat/v1/send", {
    lineId,
    to,
    texts,
    delaysMs,
  });
  if (data.ok !== true) {
    throw new Error(`send failed: ${JSON.stringify(data).slice(0, 300)}`);
  }
  return data;
}

// ---------- pid lock ----------

let pidHeld = false;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === "EPERM");
  }
}

function acquirePidLock() {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(PID_PATH, "wx", 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      pidHeld = true;
      return true;
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      let other = NaN;
      try {
        const raw = fs.readFileSync(PID_PATH, "utf8").trim();
        other = parseInt(raw, 10);
      } catch (re) {
        if (re && re.code === "ENOENT") continue;
        throw re;
      }
      if (isPidAlive(other)) {
        log(`another instance is alive (pid ${other}); exiting`);
        return false;
      }
      try {
        fs.unlinkSync(PID_PATH);
      } catch (ue) {
        if (!ue || ue.code !== "ENOENT") throw ue;
      }
    }
  }
  return false;
}

function releasePid() {
  if (!pidHeld) return;
  pidHeld = false;
  try {
    const cur = fs.readFileSync(PID_PATH, "utf8").trim();
    if (cur === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch {
    // ignore
  }
}

process.on("exit", releasePid);

// ---------- state ----------

let state = { cursor: null, sessions: {}, handled: [] };
let handledSet = new Set();
let ignoreNextPoll = false;

function loadOrInitState() {
  fs.mkdirSync(BASE_DIR, { recursive: true });
  if (!fs.existsSync(STATE_PATH)) {
    state = {
      cursor: new Date().toISOString(),
      sessions: {},
      handled: [],
    };
    handledSet = new Set();
    ignoreNextPoll = true;
    saveState();
    log("initialized state on first run; ignoring old backlog");
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    state = {
      cursor:
        typeof parsed.cursor === "string" && parsed.cursor
          ? parsed.cursor
          : new Date().toISOString(),
      sessions:
        parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)
          ? { ...parsed.sessions }
          : {},
      handled: Array.isArray(parsed.handled)
        ? parsed.handled.map(String).slice(-HANDLED_LIMIT)
        : [],
    };
    handledSet = new Set(state.handled);
  } catch (e) {
    log(`state read failed (${errText(e)}); starting fresh state`);
    state = {
      cursor: new Date().toISOString(),
      sessions: {},
      handled: [],
    };
    handledSet = new Set();
    ignoreNextPoll = true;
    saveState();
  }
}

function saveState() {
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    const tmp = `${STATE_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
    fs.renameSync(tmp, STATE_PATH);
  } catch (e) {
    log(`state save failed: ${errText(e)}`);
  }
}

function addHandled(id) {
  if (!id) return false;
  const key = String(id);
  if (handledSet.has(key)) return false;
  handledSet.add(key);
  state.handled.push(key);
  while (state.handled.length > HANDLED_LIMIT) {
    const old = state.handled.shift();
    if (old !== undefined) handledSet.delete(old);
  }
  return true;
}

// ---------- prompt / parsing / formatting ----------

const shortTimeFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const dayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function localDay(ms = Date.now()) {
  const parts = dayFmt.formatToParts(new Date(ms));
  const get = (t) => (parts.find((p) => p.type === t) || {}).value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function formatShortTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return shortTimeFmt.format(d).toLowerCase().replace(/\s+/g, "");
}

function timeKey(v) {
  if (!v) return "";
  const t = Date.parse(v);
  return Number.isNaN(t) ? String(v) : String(t);
}

function messageSig(body, time) {
  return `${String(body ?? "")}\u0000${timeKey(time)}`;
}

function buildChatMessages(cfg, persona, threadEntries, newMessages) {
  const entries = Array.isArray(threadEntries) ? threadEntries.slice() : [];
  entries.sort((a, b) => {
    const ta = Date.parse(a && a.sentAt);
    const tb = Date.parse(b && b.sentAt);
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
    return 0;
  });

  // If the API thread already includes the new inbound messages, don't repeat
  // them in the history portion; they belong in the final user turn.
  const batchSigs = new Map();
  for (const m of newMessages) {
    const key = messageSig(m.body, m.sentAt ?? m.receivedAt);
    batchSigs.set(key, (batchSigs.get(key) || 0) + 1);
  }
  const filtered = [];
  for (const e of entries) {
    if (e && e.direction === "in") {
      const key = messageSig(e.body, e.sentAt);
      const count = batchSigs.get(key) || 0;
      if (count > 0) {
        batchSigs.set(key, count - 1);
        continue;
      }
    }
    filtered.push(e);
  }

  const system = buildSystemPrompt(persona, cfg);
  const messages = [{ role: "system", content: system }];

  const pushTurn = (role, text) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role && role !== "system") {
      last.content = `${last.content}\n${text}`;
    } else {
      messages.push({ role, content: text });
    }
  };

  for (const e of filtered.slice(-30)) {
    if (!e) continue;
    const role = e.direction === "out" ? "assistant" : "user";
    pushTurn(role, String(e.body ?? ""));
  }

  const newBody = newMessages
    .map((m) => String(m && m.body != null ? m.body : ""))
    .join("\n");
  pushTurn("user", `${newBody}\n${INSTRUCTION}`);
  return messages;
}

function stripMarkupLine(line) {
  let s = String(line ?? "");
  s = s.replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "");
  s = s.replace(/[\u2014\u2013]/g, ", ");
  let t = s.trim();
  // leading blockquote / bullet markers (possibly repeated or combined)
  t = t.replace(/^(?:(?:>\s*)|(?:[-*]\s+))+/, "").trim();
  return t;
}

function cleanCandidate(raw) {
  const s = String(raw ?? "").replace(/\r\n?/g, "\n");
  const parts = s
    .split("\n")
    .map(stripMarkupLine)
    .filter((x) => x.length > 0);
  let out = parts.join(" ").trim();
  if (out.length > MAX_TEXT_LEN) out = out.slice(0, MAX_TEXT_LEN).trimEnd();
  return out;
}

function parseReply(finalText, maxTexts = MAX_TEXTS) {
  // DeepSeek sometimes prints its tool-call markup (<｜DSML｜ …>) as text when
  // tools are off; never text that to Lukas.
  const raw = String(finalText ?? "").replace(/<[^<>]*｜[^<>]*>[^<]*/g, "");
  const open = raw.lastIndexOf("<texts>");
  const close = raw.lastIndexOf("</texts>");
  let chunks;
  if (open !== -1 && close !== -1 && close > open) {
    chunks = raw.slice(open + 7, close).split(/\r?\n/);
  } else {
    chunks = raw.split(/\r?\n[ \t]*\r?\n/);
  }
  const out = [];
  for (const chunk of chunks) {
    const cleaned = cleanCandidate(chunk);
    if (!cleaned) continue;
    out.push(cleaned);
    if (out.length >= maxTexts) break;
  }
  return out;
}

function computeDelays(texts) {
  return texts.map((t, i) => {
    if (i === 0) return 0;
    const base = 800 + 30 * String(t).length + Math.random() * 1200;
    return Math.max(0, Math.min(8000, Math.round(base)));
  });
}

// ---------- harness ----------

function sessionIdFor(persona, day, handle = "") {
  return `linechat-${persona}-${String(handle).replace(/\D/g, "").slice(-4)}-${day}`;
}

async function runHarness(cfg, persona, messages, signal, handle = "") {
  return await runAgent({
    persona,
    messages,
    config: cfg,
    log,
    sessionId: sessionIdFor(persona, localDay(), handle),
    signal,
  });
}

// ---------- daemon loop state ----------

const lineStates = new Map(); // lineId -> state
const threadCache = new Map(); // lineId -> thread entries

let activeRuns = 0;
let onceMode = false;
let onceResolve = null;
let stopping = false;
let tickTimer = null;
let pollTimer = null;

function getOrCreateLineState(line, persona, handle) {
  const lineId = line.id;
  const key = `${lineId}|${handle}`;
  let st = lineStates.get(key);
  if (!st) {
    st = {
      key,
      lineId,
      handle,
      line,
      persona,
      pending: [],
      lastNewAt: 0,
      phase: "idle",
    };
    lineStates.set(key, st);
  } else {
    st.line = line;
    st.persona = persona;
  }
  return st;
}

function enqueueMessage(line, persona, msg) {
  const st = getOrCreateLineState(line, persona, msg.handle);
  st.pending.push(msg);
  st.lastNewAt = Date.now();
  if (st.phase === "idle") {
    st.phase = "debounce";
  }
  log(
    `[${line.id}] new message ${msg.id} from ${line.phone || line.label || ""}; pending=${st.pending.length} phase=${st.phase}`
  );
}

function randomInt(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

async function pollAndEnqueue(cfg) {
  const data = await getInbox(cfg, state.cursor);

  // On the first run (no state), don't answer whatever the first response
  // contains; move the cursor to the API's server "now" instead.
  if (ignoreNextPoll) {
    ignoreNextPoll = false;
    const backlog = Array.isArray(data.messages) ? data.messages : [];
    for (const msg of backlog) {
      if (msg && msg.id !== undefined && msg.id !== null) addHandled(String(msg.id));
    }
    const nextCursor =
      typeof data.now === "string" && data.now ? data.now : new Date().toISOString();
    state.cursor = nextCursor;
    saveState();
    log(
      `first poll: cursor set to ${nextCursor}; ignored ${backlog.length} backlog message(s)`
    );
    return 0;
  }

  const linesById = new Map();
  for (const line of Array.isArray(data.lines) ? data.lines : []) {
    if (line && line.id) linesById.set(line.id, line);
  }
  if (data.threads && typeof data.threads === "object") {
    for (const [key, entries] of Object.entries(data.threads)) {
      if (Array.isArray(entries)) threadCache.set(key, entries);
    }
  }

  let changed = false;
  const messages = Array.isArray(data.messages) ? data.messages : [];
  let enqueuedCount = 0;
  for (const msg of messages) {
    if (!msg || msg.id === undefined || msg.id === null) continue;
    const id = String(msg.id);
    if (handledSet.has(id)) continue;
    const line = linesById.get(msg.lineId);
    if (!line) {
      log(`skipping message ${id}: unknown line ${msg.lineId}`);
      addHandled(id);
      changed = true;
      continue;
    }
    const persona = personaFor(cfg, line.phone, msg.handle);
    if (!persona) {
      log(
        `skipping message ${id}: no persona for line ${line.label || line.id} (${line.phone || "?"})`
      );
      addHandled(id);
      changed = true;
      continue;
    }
    enqueueMessage(line, persona, msg);
    addHandled(id);
    enqueuedCount++;
    changed = true;
  }

  const nextCursor =
    typeof data.now === "string" && data.now ? data.now : new Date().toISOString();
  if (state.cursor !== nextCursor) {
    state.cursor = nextCursor;
    changed = true;
  }
  if (changed) saveState();
  return enqueuedCount;
}

async function pollSafe(cfg) {
  try {
    await pollAndEnqueue(cfg);
    return true;
  } catch (e) {
    log(`poll error: ${errText(e)}`);
    return false;
  }
}

function hasWork() {
  if (activeRuns > 0) return true;
  for (const st of lineStates.values()) {
    if (st.phase !== "idle" || st.pending.length > 0) return true;
  }
  return false;
}

function maybeFinishOnce() {
  if (!onceMode || stopping || !onceResolve) return;
  if (!hasWork()) {
    const resolve = onceResolve;
    onceResolve = null;
    resolve();
  }
}

async function generateForLine(cfg, args, st, agent, batch, threadSnapshot) {
  const lineId = st.lineId;
  let finalText;
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), RUN_TIMEOUT_MS);
  if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
  try {
    const messages = buildChatMessages(cfg, agent, threadSnapshot, batch);
    finalText = await runHarness(cfg, agent, messages, controller.signal, st.handle);
  } catch (e) {
    log(
      `[${lineId}] agent failed (${errText(e)}); messages handled, sending nothing`
    );
    for (const m of batch) addHandled(m.id);
    saveState();
    return;
  } finally {
    clearTimeout(timeoutTimer);
  }

  const texts = parseReply(finalText, agent === "assistant" ? MAX_TEXTS : MAX_CHAT_TEXTS);
  if (!texts.length) {
    log(`[${lineId}] no reply texts parsed; sending nothing`);
    return;
  }
  const delaysMs = computeDelays(texts);

  if (args.dryRun) {
    log(`[${lineId}] DRY RUN would send ${texts.length} text(s)`);
    for (let i = 0; i < texts.length; i++) {
      log(
        `[${lineId}] DRY RUN text ${i + 1}/${texts.length} (delay ${delaysMs[i]}ms): ${texts[i]}`
      );
    }
    return;
  }

  try {
    const result = await postSend(cfg, lineId, st.handle, texts, delaysMs);
    log(
      `[${lineId}] sent ${texts.length} text(s); queued=${JSON.stringify(result.queued ?? [])}`
    );
    const arr = threadCache.get(st.key) || [];
    const nowIso = new Date().toISOString();
    for (const t of texts) arr.push({ direction: "out", body: t, sentAt: nowIso });
    threadCache.set(st.key, arr);
  } catch (e) {
    log(`[${lineId}] send failed: ${errText(e)}`);
  }
}

function tick(cfg, args) {
  if (stopping) return;
  const now = Date.now();

  for (const st of lineStates.values()) {
    if (st.phase !== "debounce") continue;
    if (st.pending.length === 0) {
      st.phase = "idle";
      continue;
    }
    if (now - st.lastNewAt < DEBOUNCE_MS) continue;
    if (activeRuns >= MAX_RUNS) continue;

    const batch = st.pending.splice(0);
    const agent = args.agent || st.persona;
    const threadSnapshot = (threadCache.get(st.key) || []).slice();
    st.phase = "generating";
    activeRuns++;
    log(
      `[${st.lineId}] generating with agent ${agent} for ${batch.length} message(s)`
    );

    generateForLine(cfg, args, st, agent, batch, threadSnapshot)
      .catch((e) => {
        log(`[${st.lineId}] generation error: ${errText(e)}`);
        for (const m of batch) addHandled(m.id);
        saveState();
      })
      .finally(() => {
        activeRuns = Math.max(0, activeRuns - 1);
        if (st.pending.length > 0) {
          st.phase = "debounce";
        } else {
          st.phase = "idle";
        }
        maybeFinishOnce();
      });
  }

  maybeFinishOnce();
}

// ---------- test mode ----------

async function runTestMode(cfg, args) {
  const line = args.line;
  const persona = line ? personaFor(cfg, line, args.handle || "+15414303372") : undefined;
  const agent = args.agent || persona;
  if (!agent) {
    log(`test: no persona for ${line || "(no line)"} and no --agent provided`);
    process.exitCode = 1;
    return;
  }
  log(
    `test mode: line=${line || "(none)"} agent=${agent} model=${cfg.model}`
  );
  const messages = buildChatMessages(cfg, agent, [], [
    { body: args.test, sentAt: new Date().toISOString() },
  ]);
  let finalText;
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), RUN_TIMEOUT_MS);
  if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
  try {
    finalText = await runHarness(cfg, agent, messages, controller.signal);
  } catch (e) {
    log(`test: agent failed (${errText(e)})`);
    process.exitCode = 1;
    return;
  } finally {
    clearTimeout(timeoutTimer);
  }
  const texts = parseReply(finalText, agent === "assistant" ? MAX_TEXTS : MAX_CHAT_TEXTS);
  if (!texts.length) {
    log(`test: no texts parsed from reply (raw length ${(finalText || "").length})`);
    process.exitCode = 1;
    return;
  }
  log(`test: parsed ${texts.length} text(s)`);
  for (const t of texts) console.log(t);
}

// ---------- main ----------

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(errText(e));
    process.exit(1);
    return;
  }

  fs.mkdirSync(BASE_DIR, { recursive: true });

  if (args.test !== undefined) {
    const cfg = loadConfig(args.configPath);
    await runTestMode(cfg, args);
    return;
  }

  if (!acquirePidLock()) {
    process.exit(0);
    return;
  }

  let cfg;
  try {
    cfg = loadConfig(args.configPath);
  } catch (e) {
    log(`config error: ${errText(e)}`);
    releasePid();
    process.exitCode = 1;
    return;
  }

  const handleSignal = (sig) => {
    if (stopping) return;
    stopping = true;
    log(`received ${sig}; shutting down`);
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    releasePid();
    process.exit(0);
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  loadOrInitState();

  if (args.once) {
    onceMode = true;
    log(`linechat --once start (dryRun=${args.dryRun})`);
    tickTimer = setInterval(() => tick(cfg, args), TICK_MS);
    const ok = await pollSafe(cfg);
    if (!ok) process.exitCode = 1;
    tick(cfg, args);
    await new Promise((resolve) => {
      onceResolve = resolve;
      maybeFinishOnce();
    });
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    log("linechat --once done");
    return;
  }

  log(
    `linechat daemon start pollMs=${cfg.pollMs} dryRun=${args.dryRun} url=${cfg.url}`
  );
  tickTimer = setInterval(() => tick(cfg, args), TICK_MS);

  const pollLoop = async () => {
    if (stopping) return;
    await pollSafe(cfg);
    if (stopping) return;
    pollTimer = setTimeout(pollLoop, cfg.pollMs);
  };
  await pollLoop();
  // Keep the event loop alive; SIGINT/SIGTERM exit explicitly.
  await new Promise(() => {});
}

main().catch((e) => {
  log(`fatal error: ${errText(e)}`);
  releasePid();
  process.exit(1);
});
