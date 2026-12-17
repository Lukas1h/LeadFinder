// Bluetooth pairing and the "Show Notifications" switch, driven through WDA.
//
// `btctl pair` only works inside the logged-in GUI session (the hub's
// LaunchAgent is), and it is only half of the handshake: macOS confirms its own
// side, but iOS shows a springboard alert ("… would like to pair …" plus a
// numeric code) whose "Pair" button must be tapped within ~20 s or the attempt
// dies. WebDriverAgent (proxied at 127.0.0.1:<wdaPort>) does that tap: it opens
// Settings > Bluetooth, finds the Mac's row, and handles the alert.
//
// Every dependency is injectable (ctx.run, ctx.fetch, ctx.now, ctx.sleep) so
// the whole flow is testable on a Mac with no phones.

import os from "node:os";

import { normalizeAddress, parseBtctlPairResult } from "./bluetooth.mjs";

/** btctl waits 60 s internally; leave room for exec + JSON printing. */
const PAIR_TIMEOUT_MS = 90_000;
const LOCKDOWN_TIMEOUT_MS = 20_000;
/** The iPhone alert is only tappable for ~20 s; 40 s covers a slow animation. */
const ALERT_WINDOW_MS = 40_000;
const ALERT_POLL_MS = 500;
const WDA_REQUEST_TIMEOUT_MS = 20_000;
/** Let a Settings screen transition finish before querying it. */
const SETTLE_MS = 400;
const BUSY_ERROR = "another pairing is already running";
const BTCTL_MISSING = "btctl is not configured";
const PREFERENCES_BUNDLE_ID = "com.apple.Preferences";

export const WDA_NOT_READY =
  "WebDriverAgent not ready — pairing needs it to tap Pair on the phone";
export const WDA_NOT_READY_NOTIFICATIONS =
  "WebDriverAgent not ready — it needs to open Settings and tap the switch";

/**
 * macOS shares itself as "Lukas’s iMac" while `os.hostname()` is "Lukass-iMac";
 * try both spellings of the apostrophe when the row is not found by hostname.
 */
export const DEFAULT_MAC_NAMES = ["Lukas’s iMac", "Lukas's iMac"];

/** One Settings operation at a time across the hub (pairing or notifications). */
let settingsBusy = false;

/** "7c:24:99:de:73:56" / "7C2499DE7356" → "7C-24-99-DE-73-56"; null if not a MAC. */
export function normalizeBtAddress(value) {
  const hex = normalizeAddress(value);
  if (hex.length !== 12) return null;
  return hex.match(/.{2}/g).join("-");
}

/**
 * Read `BluetoothAddress` out of `pmd lockdown info` JSON (also tolerates a
 * nested payload). Returns the dashed form or null.
 */
export function parseLockdownBluetoothAddress(input) {
  let data = input;
  if (typeof input === "string") {
    const raw = input.trim();
    if (!raw) return null;
    try {
      data = JSON.parse(raw);
    } catch {
      // pmd may print a warning before the object; take the outermost span.
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      try {
        data = JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  const find = (value, depth) => {
    if (!value || typeof value !== "object" || depth < 0) return null;
    const direct = value.BluetoothAddress ?? value.bluetoothAddress;
    if (typeof direct === "string" && direct.trim()) return direct;
    for (const child of Object.values(value)) {
      if (!child || typeof child !== "object" || Array.isArray(child)) continue;
      const hit = find(child, depth - 1);
      if (hit) return hit;
    }
    return null;
  };

  return normalizeBtAddress(find(data, 2));
}

/** Six-digit pairing code from an alert / btctl stderr line, or null. */
export function pairingCodeFromText(text) {
  const raw = String(text ?? "");
  const six = /\b(\d{6})\b/.exec(raw);
  if (six) return six[1];
  const loose = /\b(\d{4,8})\b/.exec(raw);
  return loose ? loose[1] : null;
}

/**
 * Classify the visible iOS alert: "pair" (confirm the code), "forget" (the
 * phone still has a stale pairing for this Mac), "unsuccessful" (leftover
 * alert from an earlier attempt) or null (no known alert).
 */
export function classifyPairingAlert(text) {
  const lower = String(text ?? "").toLowerCase();
  if (!lower.trim()) return null;
  if (lower.includes("pairing unsuccessful")) return "unsuccessful";
  if (lower.includes("forget this device") || lower.includes("forget device")) return "forget";
  if (
    lower.includes("would like to pair") ||
    lower.includes("pairing request") ||
    lower.includes("pair with your")
  ) {
    return "pair";
  }
  return null;
}

/** Names to look for in Settings > Bluetooth, most specific first. */
export function macNameCandidates(options = {}, hostname = os.hostname()) {
  const names = [];
  const add = (value) => {
    const text = String(value ?? "").trim();
    if (text && !names.includes(text)) names.push(text);
  };

  add(options?.name);
  add(options?.macName);
  for (const value of Array.isArray(options?.names) ? options.names : []) add(value);
  add(options?.hostname);

  const base = String(hostname ?? "")
    .trim()
    .replace(/\.local$/i, "");
  if (base) {
    add(base);
    // "Lukass-iMac" → "Lukass’s iMac"; covers the sharing name Apple derives.
    if (base.includes("-")) add(base.replace(/-/gu, "’s "));
  }
  for (const value of DEFAULT_MAC_NAMES) add(value);
  return names;
}

function sleepFor(ctx) {
  if (typeof ctx?.sleep === "function") return ctx.sleep;
  return (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

function nowMs(ctx) {
  const value = typeof ctx?.now === "function" ? ctx.now() : Date.now();
  const ms = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

function isoNow(ctx) {
  const value = typeof ctx?.now === "function" ? ctx.now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function errorText(err, max = 300) {
  return String(err?.message ?? err ?? "unknown error")
    .split("\n")[0]
    .slice(0, max);
}

function logWith(ctx, level, message) {
  try {
    ctx?.log?.[level]?.(`[pairing] ${message}`);
  } catch {
    // logging must never break a pairing
  }
}

function findConfigPhone(ctx, phoneId) {
  return (ctx?.config?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

function findStatePhone(ctx, phoneId) {
  return (ctx?.state?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

function wdaPortFor(configPhone, phone) {
  const candidates = [configPhone?.wdaPort, phone?.wda?.wdaPort, phone?.wdaPort];
  for (const value of candidates) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  }
  return null;
}

function markPairing(ctx, phone, patch) {
  if (!phone) return;
  phone.pairing = {
    state: "pairing",
    at: isoNow(ctx),
    error: null,
    ...(phone.pairing && typeof phone.pairing === "object" ? phone.pairing : {}),
    ...patch,
  };
}

function elementId(value) {
  if (!value || typeof value !== "object") return null;
  return value.ELEMENT ?? value["element-6066-11e4-a52e-4f735466cecf"] ?? null;
}

function escapePredicate(value) {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** "1" / "on" / true → true; everything else → false. */
function isSwitchOn(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value === null || value === undefined) return false;
  const text = String(value).trim().toLowerCase();
  return text === "1" || text === "true" || text === "on";
}

const SESSION_GONE = /invalid session|no such session|session.*(terminated|deleted|closed)/i;

/** How btctl's JSON result maps to `{ ok, error, code }`. */
export function btctlOutcome(result) {
  if (!result || typeof result !== "object") return { ok: false, error: "btctl did not run", code: null };
  const parsed = parseBtctlPairResult(result.stdout);
  if (parsed) {
    return {
      ok: parsed.ok === true,
      error: parsed.ok === true ? null : parsed.error || "pairing failed",
      code: pairingCodeFromText(result.stderr),
    };
  }
  if (result.timedOut) return { ok: false, error: "btctl pair timed out", code: null };
  if (result.code === 0) return { ok: true, error: null, code: pairingCodeFromText(result.stderr) };
  const text = String(result.stderr || result.stdout || "")
    .trim()
    .split("\n")[0];
  return {
    ok: false,
    error: text || `btctl exited ${result.code ?? "?"}`,
    code: pairingCodeFromText(result.stderr),
  };
}

/**
 * Small WDA client: just the requests pairing / notifications (and, since
 * 2026-12-17, screenshot.mjs's thread captures) need. Exported for reuse.
 */
export class WdaClient {
  constructor(ctx, port) {
    this.ctx = ctx;
    this.base = `http://127.0.0.1:${port}`;
    this.sid = null;
  }

  async req(method, requestPath, body) {
    const fetchImpl = this.ctx?.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new Error("fetch is not available");

    const init = { method };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(WDA_REQUEST_TIMEOUT_MS);
    }

    const response = await fetchImpl(this.base + requestPath, init);
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }

    const value = json?.value;
    if (value && typeof value === "object" && !Array.isArray(value) && value.error) {
      const error = new Error(String(value.message || value.error));
      error.wdaError = String(value.error);
      throw error;
    }
    if (response?.ok === false) throw new Error(`WDA HTTP ${response.status ?? "error"}`);
    return json;
  }

  async openSession(bundleId = PREFERENCES_BUNDLE_ID) {
    // A null bundleId creates a session on whatever app is frontmost: some
    // apps (Messages, verified 2026-12-17) refuse a bundleId launch with
    // FBSOpenApplicationServiceErrorDomain InvalidRequest, but open fine
    // from a URL once any session exists. See screenshot.mjs.
    const alwaysMatch = bundleId ? { bundleId } : {};
    const json = await this.req("POST", "/session", {
      capabilities: { alwaysMatch },
    });
    const sid = json?.sessionId ?? json?.value?.sessionId ?? null;
    if (!sid) throw new Error("WebDriverAgent did not return a session id");
    this.sid = String(sid);
    return this.sid;
  }

  async find(using, value) {
    const json = await this.req("POST", `/session/${this.sid}/element`, { using, value });
    return elementId(json?.value);
  }

  async findAll(using, value, parentId = null) {
    const where = parentId
      ? `/session/${this.sid}/element/${encodeURIComponent(parentId)}/elements`
      : `/session/${this.sid}/elements`;
    const json = await this.req("POST", where, { using, value });
    const list = Array.isArray(json?.value) ? json.value : [];
    return list.map(elementId).filter(Boolean);
  }

  async click(id) {
    await this.req("POST", `/session/${this.sid}/element/${encodeURIComponent(id)}/click`, {});
  }

  async rect(id) {
    const json = await this.req(
      "GET",
      `/session/${this.sid}/element/${encodeURIComponent(id)}/rect`,
    );
    const value = json?.value;
    return value && typeof value === "object" ? value : null;
  }

  async attribute(id, name) {
    const json = await this.req(
      "GET",
      `/session/${this.sid}/element/${encodeURIComponent(id)}/attribute/${encodeURIComponent(name)}`,
    );
    return json?.value ?? null;
  }

  async tap(x, y) {
    await this.req("POST", `/session/${this.sid}/wda/tap`, { x, y });
  }

  /** Alert text, "" when there is no alert. A dead session throws. */
  async alertText() {
    try {
      const json = await this.req("GET", `/session/${this.sid}/alert/text`);
      const value = json?.value;
      return typeof value === "string" ? value : "";
    } catch (err) {
      if (err?.wdaError && SESSION_GONE.test(err.wdaError)) throw err;
      return "";
    }
  }

  async acceptAlert(name) {
    await this.req("POST", `/session/${this.sid}/alert/accept`, name ? { name } : {});
  }

  /** Settings root → tap the "Bluetooth" cell. */
  async openBluetoothSettings() {
    await this.openSession();
    let cell = null;
    try {
      cell = await this.find("accessibility id", "Bluetooth");
    } catch {
      cell = null;
    }
    if (!cell) {
      try {
        cell = await this.find("predicate string", 'label == "Bluetooth"');
      } catch {
        cell = null;
      }
    }
    if (!cell) throw new Error("could not find the Bluetooth row in Settings");
    await this.click(cell);
    return cell;
  }

  /** Home screen and drop the WDA session, whatever happened before. */
  async cleanup() {
    try {
      await this.req("POST", "/wda/homescreen");
    } catch {
      // the phone may be locked or WDA gone; nothing else to do
    }
    const sid = this.sid;
    this.sid = null;
    if (!sid) return;
    try {
      await this.req("DELETE", `/session/${encodeURIComponent(sid)}`);
    } catch {
      // WDA expires sessions on its own
    }
  }
}

async function resolveAddress(ctx, configPhone, phone, override) {
  const own = normalizeBtAddress(override);
  if (own) return own;
  const configured = normalizeBtAddress(configPhone?.btAddress);
  if (configured) return configured;

  const pmd = ctx?.config?.pmd;
  const udid = configPhone?.udid;
  if (!pmd) throw new Error("phone has no btAddress and config.pmd is not set");
  if (!udid) throw new Error("phone has no btAddress and no udid");

  let result;
  try {
    result = await ctx.run(pmd, ["lockdown", "info", "--udid", String(udid)], {
      timeoutMs: LOCKDOWN_TIMEOUT_MS,
    });
  } catch (err) {
    throw new Error(`phone has no btAddress (pmd lockdown info failed: ${errorText(err)})`);
  }

  const found = result && result.code === 0 && !result.timedOut
    ? parseLockdownBluetoothAddress(result.stdout)
    : null;
  if (!found) {
    throw new Error("phone has no btAddress and pmd lockdown info did not return BluetoothAddress");
  }

  configPhone.btAddress = found;
  if (phone) phone.btAddress = found;
  try {
    if (typeof ctx.saveConfig === "function") await ctx.saveConfig(ctx.config);
  } catch (err) {
    logWith(ctx, "warn", `could not save btAddress: ${errorText(err)}`);
  }
  return found;
}

/** Start btctl without awaiting it, and normalize its eventual result. */
function startBtctl(ctx, address) {
  return Promise.resolve()
    .then(() => ctx.run(ctx.config.btctl, ["pair", address], { timeoutMs: PAIR_TIMEOUT_MS }))
    .catch((err) => ({ code: null, timedOut: false, stdout: "", stderr: errorText(err) }))
    .then((result) => btctlOutcome(result));
}

async function waitForPairingAlert(ctx, client) {
  const sleep = sleepFor(ctx);
  const started = nowMs(ctx);
  const attempts = Math.ceil(ALERT_WINDOW_MS / ALERT_POLL_MS);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const text = await client.alertText();
    const kind = classifyPairingAlert(text);

    if (kind === "unsuccessful") {
      // Leftover alert from an earlier attempt: dismiss it and keep waiting.
      logWith(ctx, "info", "dismissing a leftover Pairing Unsuccessful alert");
      try {
        await client.acceptAlert(null);
      } catch {
        // it may disappear on its own
      }
    } else if (kind === "pair") {
      await client.acceptAlert("Pair");
      return { kind, code: pairingCodeFromText(text), text };
    } else if (kind === "forget") {
      await client.acceptAlert("Forget Device");
      return { kind, code: null, text };
    }

    if (nowMs(ctx) - started >= ALERT_WINDOW_MS) break;
    await sleep(ALERT_POLL_MS);
  }
  return { kind: null, code: null, text: null };
}

/**
 * Pair this phone with the Mac.
 *
 * @param {object} ctx shared hub ctx
 * @param {string} phoneId config phone id
 * @param {{btAddress?: string}} [options]
 * @returns {Promise<{ok: boolean, error: string|null, code: string|null}>}
 */
export async function pairPhone(ctx, phoneId, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const configPhone = findConfigPhone(ctx, phoneId);
  const phone = findStatePhone(ctx, phoneId);
  if (!configPhone || !phone) return { ok: false, error: "unknown phone", code: null };
  if (phone.wda?.state !== "ready") return { ok: false, error: WDA_NOT_READY, code: null };
  if (typeof ctx?.run !== "function") return { ok: false, error: "run is not available", code: null };
  if (!ctx?.config?.btctl) return { ok: false, error: BTCTL_MISSING, code: null };
  if (settingsBusy) return { ok: false, error: BUSY_ERROR, code: null };

  settingsBusy = true;
  let code = null;
  markPairing(ctx, phone, { state: "pairing", at: isoNow(ctx), error: null });

  try {
    const address = await resolveAddress(ctx, configPhone, phone, opts.btAddress);
    const port = wdaPortFor(configPhone, phone);
    if (!port) throw new Error("phone has no wdaPort");

    const attempt = async () => {
      const client = new WdaClient(ctx, port);
      let seen = { kind: null, code: null, text: null };
      let uiError = null;
      let btctl = null;

      try {
        await client.openBluetoothSettings();
        // Started, not awaited: the alert only appears after the request.
        btctl = startBtctl(ctx, address);
        seen = await waitForPairingAlert(ctx, client);
      } catch (err) {
        uiError = err;
      }

      // Always drain btctl so a failed UI step can never overlap a new pairing
      // with this one still running.
      const outcome = btctl
        ? await btctl
        : { ok: false, error: errorText(uiError), code: null };
      await client.cleanup();
      return {
        forget: seen.kind === "forget" && outcome.ok !== true,
        outcome,
        seen,
        uiError,
      };
    };

    let result = await attempt();
    if (result.forget) {
      logWith(ctx, "info", `${phoneId}: phone asked to forget this Mac; retrying once`);
      result = await attempt();
    }

    code = result.seen.code ?? result.outcome.code ?? null;

    if (result.outcome.ok) {
      markPairing(ctx, phone, { state: "ok", at: isoNow(ctx), error: null });
      logWith(ctx, "info", `${phoneId}: paired (${address}${code ? `, code ${code}` : ""})`);
      return { ok: true, error: null, code };
    }

    const error = result.outcome.error || errorText(result.uiError) || "pairing failed";
    markPairing(ctx, phone, { state: "failed", at: isoNow(ctx), error });
    logWith(ctx, "warn", `${phoneId}: pairing failed: ${error}`);
    return { ok: false, error, code };
  } catch (err) {
    const error = errorText(err);
    markPairing(ctx, phone, { state: "failed", at: isoNow(ctx), error });
    logWith(ctx, "warn", `${phoneId}: pairing failed: ${error}`);
    return { ok: false, error, code };
  } finally {
    settingsBusy = false;
  }
}

async function findDeviceRow(client, names, sleep) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const name of names) {
      const quoted = `"${escapePredicate(name)}"`;
      const predicates = [
        `type == "XCUIElementTypeCell" AND label CONTAINS[c] ${quoted}`,
        `label CONTAINS[c] ${quoted}`,
      ];
      for (const predicate of predicates) {
        let ids = [];
        try {
          ids = await client.findAll("predicate string", predicate);
        } catch {
          ids = [];
        }
        if (ids.length) return ids[0];
      }
    }
    if (attempt < 2) await sleep(SETTLE_MS);
  }
  return null;
}

/** Tap the (i) button of a paired-device row, falling back to its trailing edge. */
async function openDeviceInfo(client, cellId) {
  let buttons = [];
  try {
    buttons = await client.findAll(
      "predicate string",
      'type == "XCUIElementTypeButton"',
      cellId,
    );
  } catch {
    buttons = [];
  }

  for (const id of buttons) {
    let label = "";
    try {
      label = String((await client.attribute(id, "label")) ?? "");
    } catch {
      label = "";
    }
    if (/info|details|more/i.test(label)) {
      await client.click(id);
      return;
    }
  }

  // The (i) sits at the trailing edge of the row; a plain tap there is more
  // reliable than guessing at iOS's accessibility tree. Before touching
  // anything, make sure this is a paired device ("Not Connected" still counts):
  // an unpaired row in "OTHER DEVICES" would start a brand-new pairing.
  let label = "";
  try {
    label = String((await client.attribute(cellId, "label")) ?? "");
  } catch {
    label = "";
  }
  if (!/connected/i.test(label)) {
    throw new Error("the (i) button was not found — is this Mac paired?");
  }

  let rect = null;
  try {
    rect = await client.rect(cellId);
  } catch {
    rect = null;
  }
  if (
    rect &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height)
  ) {
    const x = Math.round(rect.x + rect.width - 16);
    const y = Math.round(rect.y + rect.height / 2);
    await client.tap(x, y);
    return;
  }

  // Tapping the row itself opens the same device detail screen.
  await client.click(cellId);
}

async function findShowNotificationsSwitch(client, sleep) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let switches = [];
    try {
      switches = await client.findAll("predicate string", "type == 'XCUIElementTypeSwitch'");
    } catch {
      switches = [];
    }
    for (const id of switches) {
      let label = "";
      try {
        label = String((await client.attribute(id, "label")) ?? "");
      } catch {
        label = "";
      }
      if (/show\s+notifications/i.test(label)) return id;
    }
    if (attempt < 3) await sleep(SETTLE_MS);
  }
  return null;
}

/**
 * Turn on "Show Notifications" for this Mac: Settings > Bluetooth → the Mac's
 * row → (i) → switch.
 *
 * @param {object} ctx shared hub ctx
 * @param {string} phoneId config phone id
 * @param {{name?: string, names?: string[], hostname?: string}} [options]
 * @returns {Promise<{ok: boolean, error: string|null, alreadyOn: boolean}>}
 */
export async function showNotifications(ctx, phoneId, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const configPhone = findConfigPhone(ctx, phoneId);
  const phone = findStatePhone(ctx, phoneId);
  if (!configPhone || !phone) return { ok: false, error: "unknown phone", alreadyOn: false };
  if (phone.wda?.state !== "ready") {
    return { ok: false, error: WDA_NOT_READY_NOTIFICATIONS, alreadyOn: false };
  }
  if (settingsBusy) return { ok: false, error: BUSY_ERROR, alreadyOn: false };

  const port = wdaPortFor(configPhone, phone);
  if (!port) return { ok: false, error: "phone has no wdaPort", alreadyOn: false };

  settingsBusy = true;
  const client = new WdaClient(ctx, port);
  const sleep = sleepFor(ctx);

  try {
    await client.openBluetoothSettings();

    const names = macNameCandidates(opts, opts.hostname ?? os.hostname());
    const cell = await findDeviceRow(client, names, sleep);
    if (!cell) {
      throw new Error(`"${names[0]}" not found in Settings > Bluetooth — is this Mac paired?`);
    }

    await openDeviceInfo(client, cell);
    await sleep(SETTLE_MS + 200);

    const toggle = await findShowNotificationsSwitch(client, sleep);
    if (!toggle) throw new Error("Show Notifications switch not found");

    const current = await client.attribute(toggle, "value");
    if (isSwitchOn(current)) return { ok: true, error: null, alreadyOn: true };

    await client.click(toggle);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await sleep(300);
      const after = await client.attribute(toggle, "value");
      if (isSwitchOn(after)) {
        logWith(ctx, "info", `${phoneId}: Show Notifications enabled for ${names[0]}`);
        return { ok: true, error: null, alreadyOn: false };
      }
    }
    throw new Error("the Show Notifications switch did not turn on");
  } catch (err) {
    const error = errorText(err);
    logWith(ctx, "warn", `${phoneId}: show notifications failed: ${error}`);
    return { ok: false, error, alreadyOn: false };
  } finally {
    await client.cleanup();
    settingsBusy = false;
  }
}
