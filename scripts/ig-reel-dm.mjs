#!/usr/bin/env node
/**
 * Instagram reel DMs from a bridge iPhone, driven through phonehub's WDA proxy.
 *
 * Runs on any machine on the tailnet + LAN (thinkcenter): it talks to
 * `<hub>/p/<phoneId>/wda/*` (bridge/hub/lib/http.mjs) and reuses the hub's
 * WdaClient (bridge/hub/lib/pairing.mjs). Instagram must already be logged in
 * on the phone — this script never touches credentials.
 *
 * 1. Put a video in the phone's Photos library (once per reel):
 *      node scripts/ig-reel-dm.mjs import-video --file ~/reel.mp4
 *    Serves the file from this machine's LAN IP as an attachment download,
 *    opens it in Safari on the phone, then Downloads → Quick Look → Share →
 *    Save Video, and checks Photos for a new video. (No SSH/USB access to the
 *    iMac is needed. The phone and this machine must share the LAN.)
 *
 * 2. Send a DM sequence, steps in argv order (--text "…" and --video):
 *      node scripts/ig-reel-dm.mjs send --to someuser \
 *        --text "Hey happy holidays! Thanks for the follow" \
 *        --video \
 *        --text "Edited a short reel for your listing! …"
 *    --video attaches the newest item in Instagram's gallery picker (Recents);
 *    add --video-duration 0:25 to refuse anything else (the picker label's
 *    duration, which can be 1 s under the Photos thumbnail's).
 *    Verifies the logged-in account (--account, default hahn__media) on the
 *    DM inbox header and the thread (an element labelled with --to) before
 *    typing, types at human speed, reads the field back before each send
 *    (retypes once on a mismatch, else aborts), waits --gap s (default 5,
 *    plus jitter) between steps, and checks each message landed in the
 *    thread before the next. A failed video attach stops the run before any
 *    later step. --dry-run types and reads back the first text, clears it and
 *    sends nothing.
 *
 * Common: --hub (env PHONEHUB_URL, default http://100.113.63.78:8790),
 * --phone (default iphone-11), --shots <dir> (default /tmp/ig-reel-dm).
 * Exit: 0 all landed, 2 stopped before sending anything, 3 stopped partway.
 *
 * Real agents are real people: only run `send` for a recipient Lukas has
 * approved in this session (see CLAUDE.md). Log sends afterwards with
 * scripts/log-instagram-dm.mjs.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { WdaClient } from "../bridge/hub/lib/pairing.mjs";

const IG_BUNDLE = "com.burbn.instagram";
const PHOTOS_BUNDLE = "com.apple.mobileslideshow";

// ---------- args ----------

function parseArgs(argv) {
  const opts = { steps: [], gap: 5, dryRun: false };
  const [cmd, ...rest] = argv;
  opts.cmd = cmd;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--text") opts.steps.push({ kind: "text", text: next() });
    else if (a === "--video") opts.steps.push({ kind: "video" });
    else if (a === "--video-duration") opts.videoDuration = next();
    else if (a === "--to") opts.to = next().replace(/^@/, "");
    else if (a === "--account") opts.account = next().replace(/^@/, "");
    else if (a === "--hub") opts.hub = next();
    else if (a === "--phone") opts.phone = next();
    else if (a === "--gap") opts.gap = Number(next());
    else if (a === "--file") opts.file = next();
    else if (a === "--lan-ip") opts.lanIp = next();
    else if (a === "--shots") opts.shots = next();
    else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`unknown argument ${a}`);
  }
  opts.hub = (opts.hub || process.env.PHONEHUB_URL || "http://100.113.63.78:8790").replace(/\/$/, "");
  opts.phone ||= "iphone-11";
  opts.account ||= "hahn__media";
  opts.shots ||= "/tmp/ig-reel-dm";
  return opts;
}

// ---------- helpers ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Human-ish pause: base ms plus up to 60% jitter. */
const pause = (ms) => sleep(ms + Math.random() * ms * 0.6);
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${msg}`);

/** Predicate-string literal: double quotes and backslashes escaped. */
const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

class Phone extends WdaClient {
  constructor(opts) {
    super({}, 0);
    this.base = `${opts.hub}/p/${encodeURIComponent(opts.phone)}/wda`;
    this.shots = opts.shots;
    fs.mkdirSync(this.shots, { recursive: true });
  }

  async tryFind(using, value) {
    try {
      return await this.find(using, value);
    } catch {
      return null;
    }
  }

  async waitFor(using, value, timeoutMs = 15_000, everyMs = 1000) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const id = await this.tryFind(using, value);
      if (id) return id;
      if (Date.now() > until) return null;
      await sleep(everyMs);
    }
  }

  async count(predicate) {
    try {
      return (await this.findAll("predicate string", predicate)).length;
    } catch {
      return 0;
    }
  }

  /** Coordinate tap on an element's centre (menus and sheets ignore element clicks). */
  async tapCenter(id) {
    const r = await this.rect(id);
    if (!r) throw new Error("element has no rect");
    await this.tap(r.x + r.width / 2, r.y + r.height / 2);
  }

  async openUrl(url) {
    if (!/^https?:\/\//.test(url)) throw new Error(`refusing non-http URL ${url} (custom schemes wedge WDA)`);
    await this.req("POST", `/session/${this.sid}/url`, { url });
  }

  async launch(bundleId) {
    await this.req("POST", `/session/${this.sid}/wda/apps/launch`, { bundleId });
  }

  async screenshot(name) {
    const json = await this.req("GET", "/screenshot");
    const file = path.join(this.shots, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(String(json?.value ?? ""), "base64"));
    return file;
  }

  /** Type in word-boundary chunks so no single WDA call nears its timeout. */
  async typeInto(id, text, frequency = 12) {
    const chunks = text.match(/.{1,40}(\s|$)|.{1,40}/g) || [text];
    for (const chunk of chunks) {
      await this.req("POST", `/session/${this.sid}/element/${encodeURIComponent(id)}/value`, {
        text: chunk,
        value: [...chunk],
        frequency,
      });
      await pause(250);
    }
  }

  async clear(id) {
    await this.req("POST", `/session/${this.sid}/element/${encodeURIComponent(id)}/clear`, {});
  }
}

async function checkHub(opts) {
  const res = await fetch(`${opts.hub}/api/state`, { signal: AbortSignal.timeout(10_000) });
  const state = await res.json();
  const p = state.phones?.find((x) => x.id === opts.phone);
  if (!p) throw new Error(`phone ${opts.phone} is not on the hub`);
  if (p.paused) throw new Error(`${opts.phone} is paused on the hub`);
  if (p.wda?.state !== "ready") throw new Error(`${opts.phone} WDA is ${p.wda?.state} (${p.wda?.lastError ?? "no error"})`);
  if (p.pairing?.state === "pairing" || p.screenshot?.state === "capturing") {
    throw new Error(`${opts.phone} is busy (pairing or a thread screenshot is running)`);
  }
  log(`hub ok: ${p.label} WDA ready, line ${p.assignment?.marketLabel ?? "none"}`);
}

// ---------- import-video ----------

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && /^(192\.168|10)\./.test(a.address)) return a.address;
    }
  }
  return null;
}

async function importVideo(opts) {
  if (!opts.file || !fs.existsSync(opts.file)) throw new Error("--file <video> is required and must exist");
  const size = fs.statSync(opts.file).size;
  const name = path.basename(opts.file).replace(/[^\w.-]/g, "-");
  const ip = opts.lanIp || lanIp();
  if (!ip) throw new Error("no LAN IPv4 address found; pass --lan-ip");

  let served = false;
  const server = http.createServer((req, res) => {
    if (req.url !== `/${name}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": size,
      "Content-Disposition": `attachment; filename="${name}"`,
    });
    if (req.method === "HEAD") return res.end();
    const stream = fs.createReadStream(opts.file);
    stream.pipe(res);
    res.on("finish", () => {
      served = true;
    });
  });
  await new Promise((r) => server.listen(0, ip, r));
  const url = `http://${ip}:${server.address().port}/${name}`;
  log(`serving ${name} (${(size / 1e6).toFixed(1)} MB) at ${url}`);

  const phone = new Phone(opts);
  try {
    await checkHub(opts);
    await phone.openSession(null);
    await phone.openUrl(url);
    const dl = await phone.waitFor("predicate string", `type == "XCUIElementTypeButton" AND label == "Download"`, 30_000);
    if (!dl) throw new Error("Safari did not offer Download");
    await pause(800);
    await phone.click(dl);
    log("download started");
    for (let i = 0; i < 180 && !served; i++) await sleep(1000);
    if (!served) throw new Error("the phone never finished downloading the file");
    await pause(2500);

    const settings = await phone.waitFor("accessibility id", "Page Settings", 10_000);
    if (!settings) throw new Error("Safari Page Settings button not found");
    await phone.tapCenter(settings);
    await pause(1200);
    const downloads = await phone.waitFor("predicate string", `type == "XCUIElementTypeButton" AND label == "Downloads"`, 8_000);
    if (!downloads) throw new Error("Downloads not in the Page Settings menu");
    await phone.tapCenter(downloads);
    await pause(1500);
    const stem = name.replace(/\.[^.]+$/, "");
    const cell = await phone.waitFor("predicate string", `type == "XCUIElementTypeCell" AND label BEGINSWITH ${q(stem + ",")}`, 8_000);
    if (!cell) throw new Error(`download ${stem} not in Safari's Downloads list`);
    log(`downloaded: ${await phone.attribute(cell, "label")}`);
    await phone.tapCenter(cell);
    await pause(2500);
    const share = await phone.waitFor("predicate string", `type == "XCUIElementTypeButton" AND label == "Share"`, 10_000);
    if (!share) throw new Error("Quick Look Share button not found");
    await phone.tapCenter(share);
    await pause(2000);
    const save = await phone.waitFor("predicate string", `type == "XCUIElementTypeCell" AND label == "Save Video"`, 10_000);
    if (!save) throw new Error("share sheet has no Save Video");
    await phone.tapCenter(save);
    await pause(3000);
    if (await phone.alertText()) await phone.acceptAlert(); // first save may ask for Photos access
    const done = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND label == "Done"`);
    if (done) await phone.tapCenter(done);
    await pause(1500);

    await phone.launch(PHOTOS_BUNDLE);
    await pause(3000);
    if (await phone.alertText()) await phone.req("POST", `/session/${phone.sid}/alert/dismiss`, {});
    const vid = await phone.waitFor("predicate string", `type == "XCUIElementTypeImage" AND label BEGINSWITH "Video,"`, 10_000);
    const shot = await phone.screenshot("import-photos");
    if (!vid) throw new Error(`no video visible in Photos (screenshot ${shot}; first-run screens may need a tap)`);
    log(`in Photos: ${await phone.attribute(vid, "label")} (screenshot ${shot})`);
  } finally {
    server.close();
    await phone.cleanup();
  }
}

// ---------- send ----------

async function verifyAccount(phone, opts) {
  // Never open instagram:// URLs: iOS asks "Open in Instagram?" and WDA's
  // /url blocks on that alert until WDA wedges (seen 2026-12-27). Tap the
  // tab bar's DM tab instead; the inbox header is the logged-in username.
  // Instagram resumes where it was left (often inside a thread, no tab bar):
  // back out up to 3 screens until the tab bar shows.
  let tab = null;
  for (let i = 0; i < 4 && !tab; i++) {
    tab = await phone.waitFor(
      "predicate string",
      `type == "XCUIElementTypeButton" AND rect.y > 750 AND (name CONTAINS[c] "direct" OR label CONTAINS[c] "direct" OR label CONTAINS[c] "message" OR name CONTAINS[c] "inbox")`,
      i === 0 ? 6_000 : 3_000,
    );
    if (tab || i === 3) break;
    const back = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND label == "Back"`);
    if (!back) break;
    await phone.click(back);
    await pause(1500);
  }
  if (!tab) throw new Error("Instagram's DM tab button not found");
  await phone.tapCenter(tab);
  await pause(3000);
  const header = await phone.waitFor(
    "predicate string",
    `label == ${q(opts.account)} OR label BEGINSWITH ${q(opts.account + ",")} OR label BEGINSWITH ${q(opts.account + " ")}`,
    10_000,
  );
  if (!header) {
    const shot = await phone.screenshot("account-check");
    throw new Error(`could not see @${opts.account} as the logged-in account (screenshot ${shot})`);
  }
  log(`logged in as @${opts.account}`);
}

async function openThread(phone, opts) {
  await pause(1500);
  await phone.openUrl(`https://ig.me/m/${opts.to}`);
  await pause(4000);
  const thread = await phone.waitFor("accessibility id", "direct-thread-view", 15_000);
  if (!thread) {
    const shot = await phone.screenshot("thread-open");
    throw new Error(`DM thread did not open (screenshot ${shot})`);
  }
  const who = await phone.waitFor(
    "predicate string",
    `label BEGINSWITH ${q(opts.to + ".")} OR label BEGINSWITH ${q(opts.to + " ")} OR label == ${q(opts.to)} OR label CONTAINS ${q("@" + opts.to)}`,
    5_000,
  );
  if (!who) {
    const shot = await phone.screenshot("thread-open");
    throw new Error(`thread open but nothing on screen names ${opts.to} (screenshot ${shot})`);
  }
  log(`thread with ${opts.to} open`);
}

const composerQuery = ["class chain", "**/XCUIElementTypeTextView"];
const sentQuery = (opts, text) => `label BEGINSWITH ${q(`${opts.account} ${text.slice(0, 60)}`)}`;

async function sendText(phone, opts, text) {
  const field = await phone.waitFor(...composerQuery, 8_000);
  if (!field) throw new Error("message field not found");
  await phone.click(field);
  await pause(900);
  let typed = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    await phone.typeInto(field, text, attempt === 1 ? 12 : 6);
    await pause(800);
    typed = String((await phone.attribute(field, "value")) ?? "");
    if (typed === text) break;
    log(`read-back mismatch (attempt ${attempt}): ${JSON.stringify(typed)}`);
    await phone.clear(field);
    await pause(800);
  }
  if (typed !== text) throw new Error("text field never matched the message; nothing sent");
  log(`field reads back exactly (${text.length} chars)`);
  if (opts.dryRun) {
    await phone.clear(field);
    log("dry run: cleared the field, not sending");
    return;
  }
  const before = await phone.count(sentQuery(opts, text));
  const send = await phone.waitFor("predicate string", `type == "XCUIElementTypeButton" AND (label == "Send" OR name == "send-button")`, 5_000);
  if (!send) throw new Error("Send button not found");
  await pause(600);
  await phone.click(send);
  for (let i = 0; i < 15; i++) {
    await sleep(1000);
    if ((await phone.count(sentQuery(opts, text))) > before) {
      log(`landed: ${JSON.stringify(text.slice(0, 50))}${text.length > 50 ? "…" : ""}`);
      return;
    }
  }
  throw new Error("sent, but the message did not show up in the thread within 15 s");
}

// A sent video's bubble is a button labelled "<account> You sent a video".
const videoBubbles = (opts) => `type == "XCUIElementTypeButton" AND label BEGINSWITH ${q(`${opts.account} You sent a video`)}`;
// The picker keeps its Send button in the tree (hidden) with nothing selected;
// only the tray's "Selected video" means a video is actually selected.
const selectedVideo = `label == "Selected video"`;
const pickerSheet = `name == "ig-partial-modal-sheet-view-controller-content"`;
const sendVideoButton = `type == "XCUIElementTypeButton" AND (name == "reels-gallery-selection-next" OR label == "Send video")`;

async function sendVideo(phone, opts) {
  const before = await phone.count(videoBubbles(opts));
  const forwardsBefore = await phone.count(`label == "Forward"`);
  // A picker left open by an earlier stopped run is reused, not toggled.
  if (!(await phone.count(pickerSheet))) {
    const gallery = await phone.waitFor("predicate string", `name == "composer-gallery-button" OR label == "gallery"`, 8_000);
    if (!gallery) throw new Error("gallery button not found");
    await phone.tapCenter(gallery);
    await pause(2500);
  }
  const cell = await phone.waitFor("predicate string", `type == "XCUIElementTypeCell" AND label BEGINSWITH "Video thumbnail"`, 10_000);
  if (!cell) throw new Error("no video in the gallery picker");
  const label = String(await phone.attribute(cell, "label"));
  log(`picker: ${label}`);
  if (opts.videoDuration && !label.includes(`duration: ${opts.videoDuration}`)) {
    throw new Error(`newest video is not ${opts.videoDuration} long`);
  }
  // Tapping an already-selected thumbnail would deselect it.
  if (!(await phone.count(selectedVideo))) {
    await phone.tapCenter(cell);
    await pause(1500);
  }
  if (!(await phone.waitFor("predicate string", selectedVideo, 8_000))) throw new Error("video did not get selected");
  const send = await phone.waitFor("predicate string", sendVideoButton, 8_000);
  if (!send) throw new Error("Send video button did not appear after selecting");
  await pause(800);
  await phone.tapCenter(send);
  log("video send tapped; waiting for it to land");
  for (let i = 0; i < 90; i++) {
    await sleep(2000);
    const sheet = await phone.count(pickerSheet);
    // The bubble shows at once with an upload spinner; its Forward button
    // only appears once the upload is done.
    if (!sheet && (await phone.count(videoBubbles(opts))) > before && (await phone.count(`label == "Forward"`)) > forwardsBefore) {
      log("video landed");
      return;
    }
  }
  throw new Error("video did not show up in the thread within 3 min");
}

async function send(opts) {
  if (!opts.to) throw new Error("--to <username> is required");
  if (!opts.steps.length) throw new Error("add at least one --text or --video step");
  const phone = new Phone(opts);
  const landed = [];
  try {
    await checkHub(opts);
    await phone.openSession(null);
    await phone.launch(IG_BUNDLE);
    await pause(3000);
    await verifyAccount(phone, opts);
    await openThread(phone, opts);
    await phone.screenshot("before");
    const steps = opts.dryRun ? opts.steps.filter((s) => s.kind === "text").slice(0, 1) : opts.steps;
    for (const [i, step] of steps.entries()) {
      if (i > 0) await pause(opts.gap * 1000);
      if (step.kind === "text") await sendText(phone, opts, step.text);
      else await sendVideo(phone, opts);
      landed.push(step.kind === "text" ? step.text : "[video]");
    }
    await pause(2000);
    log(`done (screenshot ${await phone.screenshot("after")})`);
    return 0;
  } catch (err) {
    const shot = await phone.screenshot("stopped").catch(() => null);
    console.error(`STOPPED: ${err.message}${shot ? ` (screenshot ${shot})` : ""}`);
    if (process.env.DEBUG) console.error(err.stack);
    console.error(`landed before stopping: ${landed.length ? landed.map((s) => JSON.stringify(s.slice(0, 40))).join(", ") : "nothing"}`);
    return landed.length ? 3 : 2;
  } finally {
    try {
      await phone.req("DELETE", `/session/${encodeURIComponent(phone.sid)}`);
    } catch {
      // WDA expires sessions on its own
    }
  }
}

// ---------- main ----------

const opts = parseArgs(process.argv.slice(2));
if (opts.cmd === "import-video") {
  importVideo(opts).then(
    () => process.exit(0),
    (err) => {
      console.error(`STOPPED: ${err.message}`);
      process.exit(2);
    },
  );
} else if (opts.cmd === "send") {
  send(opts).then((code) => process.exit(code));
} else {
  console.error("usage: ig-reel-dm.mjs import-video --file <mp4> | send --to <user> (--text <t> | --video)... [--dry-run]");
  process.exit(1);
}
