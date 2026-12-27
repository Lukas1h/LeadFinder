#!/usr/bin/env node
// Line chat v2 (2026-12-26). The texting lines chat with four friends and with
// each other so the numbers look like ordinary people. Every model call sees
// only one thread (this line <-> this number, last 12 texts); no tools.
//
//   node linechat.mjs [--config ~/.leadfinder-linechat/config.json] [--dry-run] [--once-opener]
//
// See README.md and docs/AGENT-GUIDE.md ("Line chat v2").

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApi } from "./lib/api.mjs";
import { callModel, DEFAULT_MODEL } from "./lib/llm.mjs";
import { buildMessages, cleanOutput, INTRO_TEXT, markIntroduced, planOpener } from "./lib/prompt.mjs";
import {
  flagPayload,
  friendsNeedingFlag,
  getQuietEntry,
  isQuiet,
  markFlagged,
  recordInbound,
  recordOpener,
} from "./lib/quiet.mjs";
import { advancePlan, getOrCreateDayPlan, localDay } from "./lib/schedule.mjs";
import {
  chooseTopicKind,
  factAbout,
  GOOGLE_NEWS_RSS_URL,
  markWeatherUsed,
  newsMaterial,
  newsStoryContext,
  OPEN_METEO_URL,
  pickNewsStory,
  recentThreadContext,
  rememberOpener,
  rememberThreadContext,
  summarizeWeather,
  TOPIC_KINDS,
  usedFactAbouts,
} from "./lib/topics.mjs";

const HOME = os.homedir();
const BASE_DIR = path.join(HOME, ".leadfinder-linechat");
const PID_PATH = path.join(BASE_DIR, "linechat.pid");
/** Skip an opener when its thread had a text this recently (it's already going). */
const ACTIVE_THREAD_MS = 45 * 60_000;
/** A line-to-line conversation is over after this long, whatever its count. */
const LINE_CHAT_TTL_MS = 3 * 60 * 60_000;
const PLAN_CHECK_MS = 20_000;

// ---------- args, log, config ----------

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`usage: node linechat.mjs [--config <path>] [--dry-run] [--once-opener]
  --config       config JSON (default ~/.leadfinder-linechat/config.json)
  --dry-run      do everything except send texts / post flags (logs them)
  --once-opener  send one friend opener now (all rules but the time slot) and exit
  --force        with --once-opener: bypass active-thread/quiet checks for this send
  --to <phone>   with --force: send to this configured friend instead of rotating
  --topic <kind> with --force: force opener topic (weather, news or fact)
  --once-line-chat N  start N line-to-line chats now (different pairs), then keep running for replies`);
  process.exit(0);
}
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const DRY_RUN = args.includes("--dry-run");
const ONCE_OPENER = args.includes("--once-opener");
const FORCE = args.includes("--force");
const TO = argValue("--to");
const TOPIC = argValue("--topic");
const ONCE_LINE_CHATS = Number(argValue("--once-line-chat") ?? 0);

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}
/** Message bodies never go to the log beyond 40 chars. */
const peek = (text) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return JSON.stringify(flat.length > 40 ? `${flat.slice(0, 39)}…` : flat);
};
const expand = (p) => (typeof p === "string" && p.startsWith("~") ? path.join(HOME, p.slice(1)) : p);
const rand = (min, max) => min + Math.random() * (max - min);

function loadConfig(configPath) {
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const need = ["url", "tokenFile", "goKeyFile", "lines", "names", "contacts", "lukas"];
  for (const key of need) if (raw[key] == null) throw new Error(`config.${key} is required`);
  return {
    url: raw.url,
    token: fs.readFileSync(expand(raw.tokenFile), "utf8").trim(),
    goKey: fs.readFileSync(expand(raw.goKeyFile), "utf8").trim(),
    model: raw.model || DEFAULT_MODEL,
    pollMs: Number(raw.pollMs) || 3000,
    lines: raw.lines,
    names: raw.names,
    contacts: raw.contacts,
    lukas: raw.lukas,
    openersPerDay: Number(raw.openersPerDay ?? 10),
    lineChatsPerDay: Number(raw.lineChatsPerDay ?? 3),
    lineChatMaxTexts: Number(raw.lineChatMaxTexts ?? 6),
    openerStart: raw.openerStart || "09:30",
    openerEnd: raw.openerEnd || "21:00",
    stateFile: expand(raw.stateFile || path.join(BASE_DIR, "state-v2.json")),
  };
}

const cfg = loadConfig(expand(argValue("--config") || path.join(BASE_DIR, "config.json")));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if ((FORCE || args.includes("--to") || args.includes("--topic")) && !ONCE_OPENER) {
  fail("--force, --to and --topic are only valid with --once-opener");
}
if (args.includes("--to") && (!TO || TO.startsWith("--"))) fail("--to requires a phone number");
if (args.includes("--topic") && (!TOPIC || TOPIC.startsWith("--"))) {
  fail(`--topic requires one of: ${TOPIC_KINDS.join(", ")}`);
}
if (TOPIC != null && !TOPIC_KINDS.includes(TOPIC)) {
  fail(`--topic must be one of: ${TOPIC_KINDS.join(", ")}`);
}
if (TO != null && !cfg.contacts.includes(TO)) {
  fail(`--to ${TO} is not a configured friend (${cfg.contacts.join(", ")})`);
}
const api = createApi({ url: cfg.url, token: cfg.token });

// ---------- pid lock ----------

let pidHeld = false;
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (!(e && e.code === "EPERM")) return false;
  }
  // A stale pid after a reboot can belong to another process: only a running
  // linechat.mjs counts.
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).includes("linechat.mjs");
  } catch {
    return false;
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
        other = parseInt(fs.readFileSync(PID_PATH, "utf8").trim(), 10);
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
process.on("exit", () => {
  if (!pidHeld) return;
  try {
    if (fs.readFileSync(PID_PATH, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch {
    // ignore
  }
});

// ---------- state ----------

let state = {
  since: null,
  plan: null,
  introduced: {},
  quiet: {},
  openers: [],
  usedHeadlines: [],
  weatherUsed: {},
  lastKind: null,
  friendTurn: 0,
  pairTurn: 0,
  lastTexted: {},
  lineChats: {},
  threadContexts: {},
  handled: [],
};
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(cfg.stateFile, "utf8")) };
} catch {
  // first run
}
const handled = new Set(state.handled);

function saveState() {
  state.handled = [...handled].slice(-300);
  const tmp = `${cfg.stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, cfg.stateFile);
}

// ---------- lines ----------

/** phone -> lineId, from the inbox reply (only the lines in config). */
const lineIdByPhone = new Map();
const phoneByLineId = new Map();
function learnLines(lines) {
  for (const line of lines ?? []) {
    if (!cfg.lines.includes(line.phone)) continue;
    lineIdByPhone.set(line.phone, line.id);
    phoneByLineId.set(line.id, line.phone);
  }
}
const nameOf = (linePhone) => cfg.names[linePhone] || "Mike";
const pairKey = (a, b) => [a, b].sort().join("|");

// ---------- sending ----------

async function send(linePhone, to, text, why) {
  const lineId = lineIdByPhone.get(linePhone);
  if (!lineId) throw new Error(`no lineId for ${linePhone}`);
  if (DRY_RUN) {
    log(`dry-run: would send ${why} ${linePhone} -> ${to}: ${peek(text)}`);
  } else {
    await api.postSend(lineId, to, text);
    log(`sent ${why} ${linePhone} -> ${to}: ${peek(text)}`);
  }
  state.lastTexted[`${linePhone}|${to}`] = new Date().toISOString();
  saveState();
}

async function threadOf(linePhone, handle) {
  const lineId = lineIdByPhone.get(linePhone);
  const data = await api.getThread(lineId, handle);
  return Array.isArray(data?.messages) ? data.messages : [];
}

async function model(linePhone, thread, mode, material = "", factsUsed = [], openerContext = []) {
  const messages = buildMessages({
    name: nameOf(linePhone),
    thread,
    mode,
    material,
    factsUsed,
    openerContext,
  });
  const raw = await callModel({ apiKey: cfg.goKey, model: cfg.model, messages, log });
  return cleanOutput(raw);
}

// ---------- replies ----------

/** key "linePhone|handle" -> timer; restarted while the other side keeps typing. */
const replyTimers = new Map();

function scheduleReply(linePhone, handle, delayMs) {
  const key = `${linePhone}|${handle}`;
  clearTimeout(replyTimers.get(key));
  replyTimers.set(
    key,
    setTimeout(() => {
      replyTimers.delete(key);
      reply(linePhone, handle).catch((err) => log(`reply ${key} failed: ${err?.message ?? err}`));
    }, delayMs),
  );
}

async function reply(linePhone, handle) {
  const isLine = cfg.lines.includes(handle);
  let conv = null;
  if (isLine) {
    conv = state.lineChats[pairKey(linePhone, handle)];
    if (!conv || conv.texts >= cfg.lineChatMaxTexts) return;
  }
  const thread = await threadOf(linePhone, handle);
  const contextKey = isLine ? `pair:${pairKey(linePhone, handle)}` : `${linePhone}|${handle}`;
  const openerContext = recentThreadContext(state.threadContexts, contextKey);
  const text = await model(linePhone, thread, "reply", "", [], openerContext);
  if (!text || text === "[skip]") {
    log(`reply ${linePhone} -> ${handle}: skipped (conversation ended)`);
    if (conv) conv.texts = cfg.lineChatMaxTexts;
    saveState();
    return;
  }
  if (conv) conv.texts += 1;
  await send(linePhone, handle, text, isLine ? "line-reply" : "reply");
}

function onInbound(msg) {
  if (handled.has(msg.id)) return;
  handled.add(msg.id);
  const linePhone = phoneByLineId.get(msg.lineId);
  if (!linePhone) return;

  if (cfg.contacts.includes(msg.handle)) {
    recordInbound(state, msg.handle, msg.receivedAt ?? new Date().toISOString(), msg.lineId);
    scheduleReply(linePhone, msg.handle, rand(15_000, 60_000));
    return;
  }
  if (cfg.lines.includes(msg.handle)) {
    const conv = state.lineChats[pairKey(linePhone, msg.handle)];
    const live = conv && Date.now() - Date.parse(conv.startedAt) < LINE_CHAT_TTL_MS;
    if (live && conv.texts < cfg.lineChatMaxTexts) scheduleReply(linePhone, msg.handle, rand(60_000, 300_000));
  }
}

async function pollInbox() {
  const since = state.since ?? new Date().toISOString();
  const data = await api.getInbox(since);
  learnLines(data.lines);
  for (const msg of data.messages ?? []) onInbound(msg);
  state.since = data.now ?? since;
  saveState();
}

// ---------- openers ----------

async function fetchText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Pick today's topic for a target ("friend:+1…" or "pair:…") and the model instruction for it. */
async function pickTopic(targetKey, { forcedKind = null } = {}) {
  const day = localDay();
  let kind = chooseTopicKind({
    lastKind: state.lastKind,
    targetKey,
    day,
    weatherUsed: state.weatherUsed,
    forcedKind,
  });
  if (kind === "weather") {
    try {
      const summary = summarizeWeather(JSON.parse(await fetchText(OPEN_METEO_URL)));
      return {
        kind,
        about: summary,
        context: summary,
        material: `the weather in Roseburg, Oregon right now (${summary})`,
        day,
      };
    } catch (err) {
      log(`weather fetch failed (${err?.message ?? err}); using a fact`);
      kind = "fact";
    }
  }
  if (kind === "news") {
    try {
      const story = await pickNewsStory(
        await fetchText(GOOGLE_NEWS_RSS_URL),
        state.usedHeadlines,
        { fetchImpl: fetch, log }
      );
      if (story) {
        return {
          kind,
          about: story.title,
          context: newsStoryContext(story),
          material: newsMaterial(story),
          day,
        };
      }
      log("no unused friendly Roseburg news story with details; using a fact");
    } catch (err) {
      log(`news fetch failed (${err?.message ?? err}); using a fact`);
    }
    kind = "fact";
  }
  return {
    kind: "fact",
    about: null,
    context: "",
    material: "a fun, true, not-too-well-known fact (pick one yourself)",
    day,
  };
}

function rememberTopic(topic, targetKey, text, threadKey) {
  const about = topic.about ?? factAbout(text);
  state.openers = rememberOpener(state.openers, { at: new Date().toISOString(), kind: topic.kind, about });
  state.lastKind = topic.kind;
  if (topic.kind === "news") {
    state.usedHeadlines = [
      ...(Array.isArray(state.usedHeadlines) ? state.usedHeadlines : []),
      topic.about,
    ]
      .filter(Boolean)
      .slice(-300);
  }
  if (topic.kind === "weather") markWeatherUsed(state.weatherUsed, targetKey, topic.day);
  if (threadKey) {
    state.threadContexts = rememberThreadContext(state.threadContexts, threadKey, {
      at: new Date().toISOString(),
      kind: topic.kind,
      text,
      context: topic.context ?? "",
    });
  }
}

async function lastActivityMs(linePhone, handle) {
  const thread = await threadOf(linePhone, handle);
  const last = thread[thread.length - 1];
  return { thread, lastMs: last ? Date.parse(last.sentAt) : 0 };
}

async function friendOpener({ force = false, to = null, topicKind = null } = {}) {
  if (to != null && !cfg.contacts.includes(to)) return log(`opener: ${to} is not a friend; skipped`);
  const candidates = to != null ? [to] : cfg.contacts;
  const knownLines = cfg.lines.filter((p) => lineIdByPhone.has(p));
  if (knownLines.length === 0) return log("opener: no lines known yet; skipped");
  const lineCanText = (linePhone, friend) => force || !isQuiet(state, friend, lineIdByPhone.get(linePhone));
  const friends = force
    ? candidates.slice()
    : candidates.filter((f) => knownLines.some((p) => lineCanText(p, f)));
  if (friends.length === 0) {
    log(to != null ? `opener: ${to} is quiet on every line; skipped` : "opener: every friend is quiet on every line; skipped");
    return;
  }
  // Alternate between friends.
  const ordered = cfg.contacts.map((_, i) => cfg.contacts[(state.friendTurn + i) % cfg.contacts.length]);
  const friend = to != null ? to : ordered.find((f) => friends.includes(f));
  state.friendTurn = (cfg.contacts.indexOf(friend) + 1) % cfg.contacts.length;

  // The eligible line that texted this friend least recently.
  const linePhone = knownLines
    .filter((p) => lineCanText(p, friend))
    .sort((a, b) => (Date.parse(state.lastTexted[`${a}|${friend}`] ?? 0) || 0) - (Date.parse(state.lastTexted[`${b}|${friend}`] ?? 0) || 0))[0];
  if (!linePhone) return log(`opener: ${friend} is quiet on every line; skipped`);

  const { thread, lastMs } = await lastActivityMs(linePhone, friend);
  if (!force && Date.now() - lastMs < ACTIVE_THREAD_MS) return log(`opener: ${linePhone} -> ${friend} is active; skipped`);

  const normalPlan = planOpener({ linePhone, friend, lukas: cfg.lukas, introduced: state.introduced });
  const plan = force && topicKind ? { action: "model" } : normalPlan;
  const forcedIntroSkip = force && topicKind && normalPlan.action === "intro";
  let text;
  if (plan.action === "intro") {
    text = INTRO_TEXT;
  } else {
    const targetKey = `friend:${friend}`;
    const topic = await pickTopic(targetKey, { forcedKind: topicKind });
    text = await model(linePhone, thread, "opener", topic.material, topic.kind === "fact" ? usedFactAbouts(state.openers) : []);
    if (!text || text === "[skip]") return log("opener: model returned nothing; skipped");
    rememberTopic(topic, targetKey, text, `${linePhone}|${friend}`);
  }
  await send(linePhone, friend, text, plan.action === "intro" ? "intro" : "opener");
  if (plan.action === "intro" || forcedIntroSkip) markIntroduced(state.introduced, linePhone, friend);
  if (!force) recordOpener(state, friend, new Date().toISOString(), lineIdByPhone.get(linePhone));
  saveState();
}

async function lineChatOpener() {
  const lines = cfg.lines.filter((p) => lineIdByPhone.has(p));
  const pairs = [];
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) pairs.push([lines[i], lines[j]]);
  if (pairs.length === 0) return;
  const pair = pairs[state.pairTurn % pairs.length];
  state.pairTurn += 1;
  const [from, to] = Math.random() < 0.5 ? pair : [pair[1], pair[0]];

  const { thread, lastMs } = await lastActivityMs(from, to);
  if (Date.now() - lastMs < ACTIVE_THREAD_MS) return log(`line chat: ${from} -> ${to} is active; skipped`);

  const targetKey = `pair:${pairKey(from, to)}`;
  const topic = await pickTopic(targetKey);
  const text = await model(from, thread, "opener", topic.material, topic.kind === "fact" ? usedFactAbouts(state.openers) : []);
  if (!text || text === "[skip]") return log("line chat: model returned nothing; skipped");
  rememberTopic(topic, targetKey, text, `pair:${pairKey(from, to)}`);
  state.lineChats[pairKey(from, to)] = { startedAt: new Date().toISOString(), texts: 1 };
  await send(from, to, text, "line-opener");
}

async function postFlags() {
  for (const { friend, lineId } of friendsNeedingFlag(state)) {
    const payload = flagPayload(state, friend, lineId);
    try {
      if (DRY_RUN) log(`dry-run: would flag ${friend} on line ${payload.lineId} (no reply after ${payload.sentSinceReply})`);
      else {
        await api.postFlag(payload);
        log(`flagged ${friend} on line ${payload.lineId}: no reply after ${payload.sentSinceReply} texts`);
      }
      markFlagged(state, friend, lineId);
    } catch (err) {
      log(`flag ${friend} on line ${lineId} failed: ${err?.message ?? err}`);
      getQuietEntry(state, friend, lineId).lastFlagRetryAt = Date.now() + 5 * 60_000;
    }
    saveState();
  }
}

async function checkPlan() {
  const day = localDay();
  const { plan, created } = getOrCreateDayPlan(state.plan, {
    day,
    openersPerDay: cfg.openersPerDay,
    lineChatsPerDay: cfg.lineChatsPerDay,
    openerStart: cfg.openerStart,
    openerEnd: cfg.openerEnd,
  });
  if (created) {
    // Slots already past when the plan is made (late start) are dropped, never bunched.
    const fresh = advancePlan(plan, Date.now(), 0).plan;
    state.plan = fresh;
    log(`plan for ${day}: ${fresh.friendSlots.length} friend openers, ${fresh.lineChatSlots.length} line chats left today`);
    saveState();
  }
  const { plan: next, due, dropped } = advancePlan(state.plan);
  state.plan = next;
  if (dropped.friendSlots.length || dropped.lineChatSlots.length) log("plan: dropped missed slots");
  saveState();
  for (const _ of due.friendSlots) await friendOpener().catch((err) => log(`opener failed: ${err?.message ?? err}`));
  for (const _ of due.lineChatSlots) await lineChatOpener().catch((err) => log(`line chat failed: ${err?.message ?? err}`));
  await postFlags();
}

// ---------- main ----------

if (!acquirePidLock()) process.exit(0);
log(`linechat v2 starting (${cfg.lines.length} lines, ${cfg.contacts.length} friends${DRY_RUN ? ", dry-run" : ""})`);

if (ONCE_OPENER) {
  const data = await api.getInbox(new Date().toISOString());
  learnLines(data.lines);
  await friendOpener({ force: FORCE, to: TO ?? null, topicKind: TOPIC ?? null });
  await postFlags();
  process.exit(0);
}

if (ONCE_LINE_CHATS > 0) {
  const data = await api.getInbox(new Date().toISOString());
  learnLines(data.lines);
  for (let i = 0; i < ONCE_LINE_CHATS; i++) {
    await lineChatOpener().catch((err) => log(`line chat failed: ${err?.message ?? err}`));
  }
}

let polling = false;
setInterval(async () => {
  if (polling) return;
  polling = true;
  try {
    await pollInbox();
  } catch (err) {
    log(`inbox: ${err?.message ?? err}`);
  } finally {
    polling = false;
  }
}, cfg.pollMs);

let planning = false;
setInterval(async () => {
  if (planning || lineIdByPhone.size === 0) return;
  planning = true;
  try {
    await checkPlan();
  } catch (err) {
    log(`plan: ${err?.message ?? err}`);
  } finally {
    planning = false;
  }
}, PLAN_CHECK_MS);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    saveState();
    process.exit(0);
  });
}
