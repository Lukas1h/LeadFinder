// Thread screenshots, taken on the line's real iPhone through WebDriverAgent.
//
// LeadFinder queues a request from the web inbox (lib/threadScreenshot.ts);
// the request rides back in the /api/hub/v1/report reply as `screenshots`
// (leadfinder.mjs hands it to ctx.onScreenshots). For each one this module
// unlocks the phone, opens Messages on the thread via its `sms:` deep link,
// captures the screen (WDA's session screenshot), goes back Home, and posts
// the PNG to /api/hub/v1/screenshot-result. One capture at a time across the
// hub, and never while that phone is Bluetooth-pairing or re-signing (those
// own the WDA session / the runner): wait up to BUSY_WAIT_MS, then fail.
//
// The phone's screen is driven for ~15 s per capture. Sending is unaffected:
// texts leave over Bluetooth MAP from the Mac (map-bridge), not the phone UI.

import { postJson } from "./leadfinder.mjs";
import { WdaClient } from "./pairing.mjs";

/** Let the thread finish opening/rendering after the deep link. */
const OPEN_SETTLE_MS = 4_000;
/** Let the keyboard finish dismissing before the capture. */
const DRAG_SETTLE_MS = 1_000;
/** Wait for a pairing/re-sign on the same phone to finish before capturing. */
const BUSY_WAIT_MS = 60_000;
const BUSY_POLL_MS = 2_000;
const RESULT_TIMEOUT_MS = 120_000;

const silent = {
  info() {},
  warn() {},
  error() {},
};

function errorText(err, max = 300) {
  return String(err?.message ?? err ?? "unknown error")
    .split("\n")[0]
    .slice(0, max);
}

function sleepFor(ctx) {
  if (typeof ctx?.sleep === "function") return ctx.sleep;
  return (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

function logWith(ctx, level, message) {
  try {
    ctx?.log?.[level]?.(`[screenshot] ${message}`);
  } catch {
    // logging must never break a capture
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

/** The deep link that opens Messages on the existing thread with `handle`. */
export function smsUrlForHandle(handle) {
  return `sms:${String(handle ?? "").trim()}`;
}

/** Whether this phone's WDA session is owned by pairing or a re-sign right now. */
function phoneBusy(ctx, phoneId) {
  const phone = findStatePhone(ctx, phoneId);
  if (phone?.pairing?.state === "pairing") return true;
  try {
    if (ctx?.resign?.isResigning?.(phoneId)) return true;
  } catch {
    // a broken resign controller must not block captures forever
  }
  return false;
}

async function waitForPhoneIdle(ctx, phoneId) {
  const sleep = sleepFor(ctx);
  let waited = 0;
  while (phoneBusy(ctx, phoneId) && waited < BUSY_WAIT_MS) {
    await sleep(BUSY_POLL_MS);
    waited += BUSY_POLL_MS;
  }
  if (phoneBusy(ctx, phoneId)) {
    throw new Error("phone is busy (pairing or re-signing) — try the screenshot again");
  }
}

/**
 * Capture one thread on one phone. Resolves with the screenshot's base64 PNG;
 * throws a short, user-readable error otherwise.
 */
export async function captureThreadScreenshot(ctx, phoneId, handle) {
  const configPhone = findConfigPhone(ctx, phoneId);
  if (!configPhone) throw new Error(`unknown phone ${phoneId}`);
  const phone = findStatePhone(ctx, phoneId);
  if (configPhone.paused || phone?.paused) throw new Error("phone is paused");
  if (phone?.wda?.state !== "ready") throw new Error("WebDriverAgent is not ready on the phone");
  const port = wdaPortFor(configPhone, phone);
  if (!port) throw new Error("phone has no wdaPort");
  if (!String(handle ?? "").trim()) throw new Error("handle is required");

  await waitForPhoneIdle(ctx, phoneId);

  const client = new WdaClient(ctx, port);
  try {
    // Wake past the lock screen when we can; an already-unlocked phone errors
    // harmlessly, and a passcode lock shows up as a lock-screen screenshot.
    try {
      await client.req("POST", "/wda/unlock");
    } catch {
      // already unlocked — proceed
    }
    // No bundleId: WDA refuses to launch Messages by bundle id
    // (FBSOpenApplicationServiceErrorDomain InvalidRequest, verified on the
    // 12 Pro 2026-12-17), but a session on the frontmost app + the sms: link
    // opens the thread reliably.
    await client.openSession(null);
    await client.req("POST", `/session/${client.sid}/url`, { url: smsUrlForHandle(handle) });
    const sleep = sleepFor(ctx);
    await sleep(OPEN_SETTLE_MS);
    // The deep link leaves the keyboard up over the newest bubbles; a
    // downward drag on it dismisses it, as a fingertip swipe would. (WDA's
    // /wda/keyboard/dismiss refuses in Messages.) Best-effort.
    try {
      const size = await client.req("GET", `/session/${client.sid}/window/size`);
      const width = Number(size?.value?.width);
      const height = Number(size?.value?.height);
      if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
        await client.req("POST", `/session/${client.sid}/wda/dragfromtoforduration`, {
          fromX: Math.round(width / 2),
          fromY: Math.round(height * 0.62),
          toX: Math.round(width / 2),
          toY: Math.round(height * 0.85),
          duration: 0.35,
        });
        await sleep(DRAG_SETTLE_MS);
      }
    } catch {
      // Keyboard may already be down; the screenshot is still usable.
    }
    const json = await client.req("GET", `/session/${client.sid}/screenshot`);
    const value = json?.value;
    if (typeof value !== "string" || !value) throw new Error("WebDriverAgent returned no screenshot");
    return value;
  } finally {
    await client.cleanup().catch(() => {});
  }
}

function markScreenshot(ctx, phoneId, patch) {
  const phone = findStatePhone(ctx, phoneId);
  if (!phone) return;
  const now = typeof ctx?.now === "function" ? ctx.now() : new Date();
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  phone.screenshot = { state: "capturing", at, error: null, ...(phone.screenshot ?? {}), ...patch };
}

/**
 * The capture queue behind ctx.onScreenshots (wired in hub.mjs). `enqueue`
 * takes the report reply's `screenshots` array; each capture posts its own
 * result. Duplicates (the same request re-sent on the next poll while queued
 * or running) are dropped by id.
 */
export function createScreenshotController(ctx, options = {}) {
  const log = ctx?.log ?? silent;
  const postResult =
    typeof options.postResult === "function"
      ? options.postResult
      : (body) => postJson(ctx, "/api/hub/v1/screenshot-result", body, RESULT_TIMEOUT_MS);

  const queue = [];
  const seen = new Set();
  let busy = false;

  async function runOne(item) {
    markScreenshot(ctx, item.phoneId, { state: "capturing", error: null });
    let imageBase64;
    try {
      imageBase64 = await captureThreadScreenshot(ctx, item.phoneId, item.handle);
    } catch (err) {
      const error = errorText(err);
      markScreenshot(ctx, item.phoneId, { state: "failed", error });
      log.warn(`capture ${item.id} on ${item.phoneId} failed: ${error}`);
      try {
        await postResult({ id: item.id, phoneId: item.phoneId, ok: false, error });
      } catch (postErr) {
        // The request stays pending server-side and expires there; a fresh
        // user request is a new id.
        log.warn(`posting capture ${item.id} failure failed: ${errorText(postErr)}`);
      }
      return { ok: false, error };
    }

    markScreenshot(ctx, item.phoneId, { state: "done", error: null });
    try {
      await postResult({ id: item.id, phoneId: item.phoneId, ok: true, imageBase64 });
      log.info(`captured ${item.id} on ${item.phoneId}`);
    } catch (postErr) {
      // Captured but undelivered: the request expires server-side and the
      // user can ask again — never report a good capture as a failed one.
      log.warn(`posting capture ${item.id} failed: ${errorText(postErr)}`);
    }
    return { ok: true };
  }

  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length > 0) {
        const item = queue.shift();
        await runOne(item).catch((err) => log.warn(`capture ${item.id}: ${errorText(err)}`));
        // Keep the id "seen" for the whole capture so the same request
        // re-sent on the next report poll is not captured twice.
        seen.delete(item.id);
      }
    } finally {
      busy = false;
    }
  }

  function enqueue(list) {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const { id, phoneId, handle } = item;
      if (typeof id !== "string" || !id || typeof phoneId !== "string" || !phoneId) continue;
      if (typeof handle !== "string" || !handle.trim()) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push({ id, phoneId, handle });
    }
    void drain();
  }

  return {
    enqueue,
    /** Queued + running count, for tests/diagnostics. */
    get pendingCount() {
      return queue.length + (busy ? 1 : 0);
    },
  };
}
