#!/usr/bin/env node
/**
 * Instagram reel DMs from a bridge iPhone, driven through phonehub's WDA proxy.
 *
 * Runs on any machine on the tailnet + LAN (thinkcenter): it talks to
 * `<hub>/p/<phoneId>/wda/*` (bridge/hub/lib/http.mjs) and reuses the hub's
 * WdaClient (bridge/hub/lib/pairing.mjs). Instagram must already be logged in
 * on the phone — this script never touches credentials.
 *
 * One reel DM, end to end (import → send → clean Photos):
 *   node scripts/ig-reel-dm.mjs send --to someuser \
 *     --import ~/reel.mp4 --delete-after \
 *     --text "Hey happy holidays! Thanks for the follow" \
 *     --video \
 *     --text "Edited a short reel for your listing! …"
 *
 * --import <mp4>: Photos must hold no videos first (else it stops, nothing
 *   sent), so the reel is the picker's only candidate. The file is served from
 *   this machine's LAN IP as an attachment; Safari on the phone downloads it,
 *   then Downloads → Quick Look → Share → Save Video. The Photos label of the
 *   new video is recorded. (Also standalone: `import-video --file <mp4>`.)
 * --video: attaches the newest gallery item (with --import, the picker must
 *   show exactly one video). After selecting, the picker is screenshotted to
 *   <shots>/NN-video-selected.png and the send aborts unless the tray shows
 *   exactly one selected video with a visible Send; after it lands the thread
 *   goes to NN-video-sent.png. --video-duration 0:25 refuses anything else
 *   (picker durations can be 1 s under the Photos thumbnail's).
 * --delete-after (needs --import): after every step landed, deletes exactly
 *   the imported video from Photos (by its recorded label) and screenshots
 *   the library. Standalone: `delete-video --label "Video, …"`.
 *
 * Send checks the logged-in account (--account, default hahn__media) on the
 * DM inbox header and that the thread names --to, types at human speed
 * (12 keys/s), reads the field back before each send (retypes once, else
 * aborts), waits --gap s (default 5, plus jitter) between steps, and checks
 * each step landed before the next; a failed video stops before later steps.
 * --dry-run types and reads back the first text, clears it, sends nothing.
 * Never opens instagram:// URLs: iOS asks "Open in Instagram?" and WDA's /url
 * blocks on that alert until WDA wedges (fix: hub POST
 * /api/phones/<id>/restart-wda).
 *
 * Common: --hub (env PHONEHUB_URL, default http://100.113.63.78:8790),
 * --phone (default iphone-11), --shots <dir> (default /tmp/ig-reel-dm).
 * Prints a per-phase timing table. Exit: 0 all landed, 2 stopped before
 * sending anything, 3 stopped partway (re-run only the remaining steps).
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
  const opts = { steps: [], gap: 5, dryRun: false, deleteAfter: false };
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
    else if (a === "--file" || a === "--import") opts.file = next();
    else if (a === "--label") opts.label = next();
    else if (a === "--delete-after") opts.deleteAfter = true;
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
/** Human pace in Instagram: base ms plus up to 60% jitter. */
const pause = (ms) => sleep(ms + Math.random() * ms * 0.6);
const t0 = Date.now();
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
const log = (msg) => console.log(`[${secs(Date.now() - t0).padStart(7)}] ${msg}`);

const phases = [];
async function phase(name, fn) {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    phases.push([name, Date.now() - start]);
  }
}
function printTimings() {
  if (!phases.length) return;
  console.log("timing:");
  for (const [name, ms] of phases) console.log(`  ${name.padEnd(26)} ${secs(ms).padStart(7)}`);
  console.log(`  ${"total".padEnd(26)} ${secs(Date.now() - t0).padStart(7)}`);
}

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

  async waitFor(using, value, timeoutMs = 15_000, everyMs = 400) {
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

  async labels(predicate) {
    const out = [];
    for (const id of await this.findAll("predicate string", predicate).catch(() => [])) {
      out.push(String(await this.attribute(id, "label")));
    }
    return out;
  }

  /** Coordinate tap on an element's centre (menus and sheets ignore element clicks). */
  async tapCenter(id) {
    const r = await this.rect(id);
    if (!r) throw new Error("element has no rect");
    await this.tap(r.x + r.width / 2, r.y + r.height / 2);
  }

  /** Wait for an element, then tap its centre; throws `what` when it never shows. */
  async tapWhen(predicate, what, timeoutMs = 10_000) {
    const id = await this.waitFor("predicate string", predicate, timeoutMs);
    if (!id) throw new Error(what);
    await this.tapCenter(id);
    return id;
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
      await pause(150);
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

// ---------- Photos ----------

const photosVideos = `type == "XCUIElementTypeImage" AND label BEGINSWITH "Video,"`;

/** Photos on Library → All Photos, wherever it was left (viewer, album…). */
async function openPhotosLibrary(phone) {
  await phone.launch(PHOTOS_BUNDLE);
  await sleep(1200);
  if (await phone.alertText()) await phone.req("POST", `/session/${phone.sid}/alert/dismiss`, {});
  for (let i = 0; i < 4; i++) {
    const all = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND label == "All Photos" AND visible == 1`);
    if (all) {
      await phone.tapCenter(all);
      await sleep(700);
      return;
    }
    // Inside a viewer or album (even an emptied one): the top-left back button.
    const back = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND visible == 1 AND rect.y < 120 AND rect.x < 60`);
    if (back) {
      await phone.tapCenter(back);
      await sleep(900);
      continue;
    }
    // The Library root of an empty library has no All Photos switcher.
    if (await phone.count(`type == "XCUIElementTypeStaticText" AND label == "No Photos or Videos" AND visible == 1`)) return;
    const tab = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND label == "Library" AND visible == 1 AND rect.y > 700`);
    if (!tab) break;
    await phone.tapCenter(tab);
    await sleep(900);
  }
  throw new Error("could not get Photos to Library → All Photos");
}

async function photosVideoLabels(phone) {
  await openPhotosLibrary(phone);
  return phone.labels(photosVideos);
}

/** Delete exactly the Photos item with this label (to Recently Deleted). */
async function deletePhotosVideo(phone, opts, label) {
  await openPhotosLibrary(phone);
  const before = await phone.count(`${photosVideos} AND label == ${q(label)}`);
  if (before !== 1) throw new Error(`expected exactly 1 Photos item labelled ${JSON.stringify(label)}, found ${before}`);
  await phone.tapWhen(`${photosVideos} AND label == ${q(label)}`, "video not found in Photos");
  await sleep(1200);
  await phone.tapWhen(`type == "XCUIElementTypeButton" AND label == "Delete" AND visible == 1`, "Photos viewer has no Delete button");
  await sleep(800);
  await phone.tapWhen(`type == "XCUIElementTypeButton" AND label == "Delete Video"`, "no Delete Video confirmation");
  await sleep(1500);
  await openPhotosLibrary(phone);
  const left = await phone.labels(photosVideos);
  const shot = await phone.screenshot("photos-after-delete");
  if (left.includes(label)) throw new Error(`video still in Photos after delete (screenshot ${shot})`);
  log(`deleted from Photos: ${label}; videos left: ${left.length} (screenshot ${shot})`);
  return left;
}

// ---------- import ----------

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && /^(192\.168|10)\./.test(a.address)) return a.address;
    }
  }
  return null;
}

/** Serve the file on the LAN; `served` flips once one full GET finished. */
async function serveFile(file, name, ip) {
  const size = fs.statSync(file).size;
  const state = { served: false, size };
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
    fs.createReadStream(file).pipe(res);
    res.on("finish", () => {
      state.served = true;
    });
  });
  await new Promise((r) => server.listen(0, ip, r));
  state.url = `http://${ip}:${server.address().port}/${name}`;
  state.close = () => server.close();
  return state;
}

/**
 * Import a video into Photos; returns its Photos label. With `requireEmpty`,
 * stops before downloading if Photos already holds any video.
 */
async function importVideo(phone, opts, { requireEmpty }) {
  if (!opts.file || !fs.existsSync(opts.file)) throw new Error("--import/--file <video> is required and must exist");
  // Unique per reel ("7351-perera-cir-reel-silent") so Safari's Downloads list
  // never confuses two reels that share a file name.
  const abs = path.resolve(opts.file);
  const name = `${path.basename(path.dirname(abs))}-${path.basename(abs)}`.replace(/[^\w.-]/g, "-");
  const stem = name.replace(/\.[^.]+$/, "");
  const ip = opts.lanIp || lanIp();
  if (!ip) throw new Error("no LAN IPv4 address found; pass --lan-ip");

  const existing = await phase("photos: check library", () => photosVideoLabels(phone));
  if (requireEmpty && existing.length) {
    throw new Error(`Photos already has ${existing.length} video(s), refusing to import: ${existing.join(" | ")}`);
  }

  const server = await serveFile(abs, name, ip);
  log(`serving ${name} (${(server.size / 1e6).toFixed(1)} MB) at ${server.url}`);
  try {
    await phase("import: safari download", async () => {
      await phone.openUrl(server.url);
      await phone.tapWhen(`type == "XCUIElementTypeButton" AND label == "Download"`, "Safari did not offer Download", 30_000);
      log("download started");
      for (let i = 0; i < 600 && !server.served; i++) await sleep(300);
      if (!server.served) throw new Error("the phone never finished downloading the file");
      await sleep(1200);
    });
    await phase("import: save to photos", async () => {
      await phone.tapWhen(`type == "XCUIElementTypeButton" AND label == "Page Settings"`, "Safari Page Settings button not found");
      await sleep(700);
      await phone.tapWhen(`type == "XCUIElementTypeButton" AND label == "Downloads"`, "Downloads not in the Page Settings menu");
      await sleep(900);
      const cell = await phone.tapWhen(
        `type == "XCUIElementTypeCell" AND label BEGINSWITH ${q(stem + ",")}`,
        `download ${stem} not in Safari's Downloads list`,
      );
      log(`downloaded: ${stem}`);
      void cell;
      await sleep(1200);
      await phone.tapWhen(`type == "XCUIElementTypeButton" AND label == "Share"`, "Quick Look Share button not found");
      await sleep(1000);
      await phone.tapWhen(`type == "XCUIElementTypeCell" AND label == "Save Video"`, "share sheet has no Save Video");
      await sleep(1500);
      if (await phone.alertText()) await phone.acceptAlert(); // first save may ask for Photos access
      const done = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND label == "Done"`);
      if (done) await phone.tapCenter(done);
    });
  } finally {
    server.close();
  }

  return phase("photos: confirm import", async () => {
    let added = [];
    for (let i = 0; i < 10 && !added.length; i++) {
      const now = await photosVideoLabels(phone);
      added = now.filter((l) => !existing.includes(l));
      if (!added.length) await sleep(800);
    }
    const shot = await phone.screenshot("import-photos");
    if (added.length !== 1) throw new Error(`expected 1 new video in Photos, found ${added.length} (screenshot ${shot})`);
    log(`in Photos: ${added[0]} (screenshot ${shot})`);
    return added[0];
  });
}

// ---------- send ----------

const dmTab = `type == "XCUIElementTypeButton" AND rect.y > 750 AND (name CONTAINS[c] "direct" OR label CONTAINS[c] "direct" OR label CONTAINS[c] "message" OR name CONTAINS[c] "inbox")`;

async function verifyAccount(phone, opts) {
  // Instagram resumes where it was left (often inside a thread, no tab bar):
  // back out up to 3 screens until the tab bar shows.
  let tab = null;
  for (let i = 0; i < 4 && !tab; i++) {
    tab = await phone.waitFor("predicate string", dmTab, i === 0 ? 5_000 : 2_000, 300);
    if (tab || i === 3) break;
    const back = await phone.tryFind("predicate string", `type == "XCUIElementTypeButton" AND label == "Back"`);
    if (!back) break;
    await phone.click(back);
    await pause(500);
  }
  if (!tab) throw new Error("Instagram's DM tab button not found");
  await pause(400);
  await phone.tapCenter(tab);
  const header = await phone.waitFor(
    "predicate string",
    `label == ${q(opts.account)} OR label BEGINSWITH ${q(opts.account + ",")} OR label BEGINSWITH ${q(opts.account + " ")}`,
    10_000,
    300,
  );
  if (!header) {
    const shot = await phone.screenshot("account-check");
    throw new Error(`could not see @${opts.account} as the logged-in account (screenshot ${shot})`);
  }
  log(`logged in as @${opts.account}`);
}

async function openThread(phone, opts) {
  await pause(500);
  await phone.openUrl(`https://ig.me/m/${opts.to}`);
  const thread = await phone.waitFor("accessibility id", "direct-thread-view", 15_000, 300);
  if (!thread) {
    const shot = await phone.screenshot("thread-open");
    throw new Error(`DM thread did not open (screenshot ${shot})`);
  }
  const who = await phone.waitFor(
    "predicate string",
    `label BEGINSWITH ${q(opts.to + ".")} OR label BEGINSWITH ${q(opts.to + " ")} OR label == ${q(opts.to)} OR label CONTAINS ${q("@" + opts.to)}`,
    6_000,
    300,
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
  const field = await phone.waitFor(...composerQuery, 8_000, 300);
  if (!field) throw new Error("message field not found");
  await phone.click(field);
  await pause(500);
  let typed = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    await phone.typeInto(field, text, attempt === 1 ? 12 : 6);
    await sleep(300);
    typed = String((await phone.attribute(field, "value")) ?? "");
    if (typed === text) break;
    log(`read-back mismatch (attempt ${attempt}): ${JSON.stringify(typed)}`);
    await phone.clear(field);
    await pause(500);
  }
  if (typed !== text) throw new Error("text field never matched the message; nothing sent");
  log(`field reads back exactly (${text.length} chars)`);
  if (opts.dryRun) {
    await phone.clear(field);
    log("dry run: cleared the field, not sending");
    return;
  }
  const before = await phone.count(sentQuery(opts, text));
  const send = await phone.waitFor("predicate string", `type == "XCUIElementTypeButton" AND (label == "Send" OR name == "send-button")`, 5_000, 300);
  if (!send) throw new Error("Send button not found");
  await pause(400);
  await phone.click(send);
  for (let i = 0; i < 30; i++) {
    await sleep(500);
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
const selectedVideo = `label == "Selected video" AND visible == 1`;
const pickerSheet = `name == "ig-partial-modal-sheet-view-controller-content"`;
const pickerVideos = `type == "XCUIElementTypeCell" AND label BEGINSWITH "Video thumbnail"`;
const sendVideoButton = `type == "XCUIElementTypeButton" AND (name == "reels-gallery-selection-next" OR label == "Send video") AND visible == 1`;

async function sendVideo(phone, opts, stepNo) {
  const tag = String(stepNo).padStart(2, "0");
  const before = await phone.count(videoBubbles(opts));
  const forwardsBefore = await phone.count(`label == "Forward"`);
  // A picker left open by an earlier stopped run is reused, not toggled.
  if (!(await phone.count(pickerSheet))) {
    const gallery = await phone.waitFor("predicate string", `name == "composer-gallery-button" OR label == "gallery"`, 8_000, 300);
    if (!gallery) throw new Error("gallery button not found");
    await pause(400);
    await phone.tapCenter(gallery);
  }
  const cell = await phone.waitFor("predicate string", pickerVideos, 10_000, 300);
  if (!cell) throw new Error("no video in the gallery picker");
  const label = String(await phone.attribute(cell, "label"));
  log(`picker: ${label}`);
  if (opts.importedLabel) {
    const n = await phone.count(pickerVideos);
    if (n !== 1) throw new Error(`picker shows ${n} videos, expected only the imported reel`);
  }
  if (opts.videoDuration && !label.includes(`duration: ${opts.videoDuration}`)) {
    throw new Error(`newest video is not ${opts.videoDuration} long`);
  }
  // Tapping an already-selected thumbnail would deselect it.
  if (!(await phone.count(selectedVideo))) {
    await pause(500);
    await phone.tapCenter(cell);
  }
  await phone.waitFor("predicate string", selectedVideo, 8_000, 300);
  await sleep(500);
  // Gate the send on the preview: one selected video in the tray, the
  // thumbnail's "1" badge and a visible Send. The screenshot is the record.
  const shot = await phone.screenshot(`${tag}-video-selected`);
  const selected = await phone.count(selectedVideo);
  const badge = await phone.count(`type == "XCUIElementTypeStaticText" AND label == "1" AND visible == 1`);
  const send = await phone.tryFind("predicate string", sendVideoButton);
  log(`preview: ${selected} selected, badge ${badge ? "1" : "missing"}, send ${send ? "visible" : "missing"} (screenshot ${shot})`);
  if (selected !== 1 || !badge || !send) throw new Error(`preview does not show exactly one video selected (screenshot ${shot})`);
  await pause(600);
  await phone.tapCenter(send);
  log("video send tapped; waiting for the upload");
  for (let i = 0; i < 180; i++) {
    await sleep(1000);
    const sheet = await phone.count(pickerSheet);
    // The bubble shows at once with an upload spinner; its Forward button
    // only appears once the upload is done.
    if (!sheet && (await phone.count(videoBubbles(opts))) > before && (await phone.count(`label == "Forward"`)) > forwardsBefore) {
      log(`video landed (screenshot ${await phone.screenshot(`${tag}-video-sent`)})`);
      return;
    }
  }
  throw new Error(`video did not show up in the thread within 3 min (screenshot ${await phone.screenshot(`${tag}-video-sent`)})`);
}

async function send(opts) {
  if (!opts.to) throw new Error("--to <username> is required");
  if (!opts.steps.length) throw new Error("add at least one --text or --video step");
  if (opts.deleteAfter && !opts.file) throw new Error("--delete-after needs --import (it only deletes the reel it imported)");
  const phone = new Phone(opts);
  const landed = [];
  try {
    await phase("hub + session", async () => {
      await checkHub(opts);
      await phone.openSession(null);
    });
    if (opts.file) opts.importedLabel = await importVideo(phone, opts, { requireEmpty: true });
    await phase("ig: account + thread", async () => {
      await phone.launch(IG_BUNDLE);
      await verifyAccount(phone, opts);
      await openThread(phone, opts);
    });
    await phone.screenshot("before");
    const steps = opts.dryRun ? opts.steps.filter((s) => s.kind === "text").slice(0, 1) : opts.steps;
    for (const [i, step] of steps.entries()) {
      if (i > 0) await phase("gap (5 s + jitter)", () => pause(opts.gap * 1000));
      if (step.kind === "text") await phase(`step ${i + 1}: text (${step.text.length} ch)`, () => sendText(phone, opts, step.text));
      else await phase(`step ${i + 1}: video`, () => sendVideo(phone, opts, i + 1));
      landed.push(step.kind === "text" ? step.text : "[video]");
    }
    log(`all steps landed (screenshot ${await phone.screenshot("after")})`);
    if (opts.deleteAfter && !opts.dryRun) {
      await phase("photos: delete reel", () => deletePhotosVideo(phone, opts, opts.importedLabel));
    }
    return 0;
  } catch (err) {
    const shot = await phone.screenshot("stopped").catch(() => null);
    console.error(`STOPPED: ${err.message}${shot ? ` (screenshot ${shot})` : ""}`);
    if (process.env.DEBUG) console.error(err.stack);
    console.error(`landed before stopping: ${landed.length ? landed.map((s) => JSON.stringify(s.slice(0, 40))).join(", ") : "nothing"}`);
    if (opts.importedLabel) console.error(`imported reel still in Photos: ${opts.importedLabel}`);
    return landed.length ? 3 : 2;
  } finally {
    printTimings();
    try {
      await phone.req("DELETE", `/session/${encodeURIComponent(phone.sid)}`);
    } catch {
      // WDA expires sessions on its own
    }
  }
}

async function standalone(opts, fn) {
  const phone = new Phone(opts);
  try {
    await checkHub(opts);
    await phone.openSession(null);
    await fn(phone);
    return 0;
  } catch (err) {
    console.error(`STOPPED: ${err.message}`);
    return 2;
  } finally {
    printTimings();
    await phone.cleanup();
  }
}

// ---------- main ----------

const opts = parseArgs(process.argv.slice(2));
let run;
if (opts.cmd === "send") run = send(opts);
else if (opts.cmd === "import-video") run = standalone(opts, (phone) => importVideo(phone, opts, { requireEmpty: false }));
else if (opts.cmd === "delete-video") {
  run = standalone(opts, (phone) => {
    if (!opts.label) throw new Error("--label <exact Photos label> is required");
    return deletePhotosVideo(phone, opts, opts.label);
  });
} else {
  console.error(
    "usage: ig-reel-dm.mjs send --to <user> [--import <mp4> [--delete-after]] (--text <t> | --video)... [--dry-run]\n" +
      "       ig-reel-dm.mjs import-video --file <mp4> | delete-video --label <Photos label>",
  );
  process.exit(1);
}
run.then((code) => process.exit(code));
