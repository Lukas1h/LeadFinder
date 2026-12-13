// MAP bridge LaunchAgents (`com.leadfinder.map-bridge.<line>`).
//
// The hub never sends texts; it only watches each line's bridge process and
// its status file, restarts a wedged LaunchAgent on command, and raises the
// two alerts LeadFinder's server cannot infer on its own:
//   bridge-down:<id> — LaunchAgent not running for 3 min
//   map-down:<id>    — Bluetooth ACL up but MAP disconnected for 10 min

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const BRIDGE_DOWN_MS = 3 * 60 * 1000;
export const MAP_DOWN_MS = 10 * 60 * 1000;
/** A status file older than this is not evidence of anything (bridge running). */
export const STATUS_STALE_MS = 2 * 60 * 1000;

const silent = {
  info() {},
  warn() {},
  error() {},
};

/**
 * Per-ctx stopwatch for "how long has this been broken". A WeakMap keeps
 * tests isolated and avoids leaking bookkeeping into /api/state.
 */
const trackers = new WeakMap();

function trackerFor(ctx) {
  let tracker = trackers.get(ctx);
  if (!tracker) {
    tracker = { bridgeDownSince: new Map(), mapDownSince: new Map() };
    trackers.set(ctx, tracker);
  }
  return tracker;
}

function toDate(ctx) {
  try {
    const value = typeof ctx?.now === "function" ? ctx.now() : new Date();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  } catch {
    // fall through
  }
  return new Date();
}

function iso(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function firstLine(value, max = 300) {
  return String(value ?? "").split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, max) ?? "";
}

/**
 * Parse `launchctl print gui/<uid>/<label>`.
 *
 * Real output contains lines such as `\tstate = running` and `\tpid = 11043`;
 * a loaded-but-stopped job has `state = not running` and no pid; an unloaded
 * job exits non-zero with "Could not find service".
 *
 * @param {string} text combined stdout/stderr
 * @param {number|null} code exit code (0 for success)
 * @returns {{loaded: boolean, running: boolean, pid: number|null, state: string|null}}
 */
export function parseLaunchctlPrint(text, code = 0) {
  const raw = String(text ?? "");
  const notFound = /could not find service/i.test(raw);
  const stateMatch = raw.match(/^\s*state\s*=\s*(.+?)\s*$/m);
  const pidMatch = raw.match(/^\s*pid\s*=\s*(\d+)\s*$/m);
  const state = stateMatch ? stateMatch[1].trim() : null;
  const pid = pidMatch ? Number(pidMatch[1]) : null;

  const loaded = !notFound && (code === 0 || state !== null);
  const running = loaded && state === "running";
  return {
    loaded,
    running,
    pid: running && Number.isInteger(pid) && pid > 0 ? pid : null,
    state,
  };
}

/** `~/.leadfinder-map-<line>-status.json`. */
export function statusPath(line, homeDir = os.homedir()) {
  if (typeof line !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(line)) return null;
  return path.join(homeDir, `.leadfinder-map-${line}-status.json`);
}

/**
 * Read a map-bridge status file (appendix B). Returns null when it is missing
 * or unreadable — a stale/missing file is normal while the bridge restarts.
 */
export async function readStatusFile(ctx, phone) {
  const file = statusPath(phone?.line, ctx?.homeDir || os.homedir());
  if (!file) return null;

  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  return {
    pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
    line: typeof parsed.line === "string" ? parsed.line : null,
    updatedAt: iso(parsed.updatedAt),
    connected: parsed.connected === true ? true : parsed.connected === false ? false : null,
    connectedSince: iso(parsed.connectedSince),
    lastDisconnectAt: iso(parsed.lastDisconnectAt),
    lastError: typeof parsed.lastError === "string" ? parsed.lastError.slice(0, 500) : null,
    snapshot: parsed.snapshot ?? null,
    version: typeof parsed.version === "string" ? parsed.version : null,
  };
}

function uidOf(ctx) {
  if (Number.isInteger(ctx?.uid)) return ctx.uid;
  return typeof process.getuid === "function" ? process.getuid() : 501;
}

function labelFor(line) {
  return `com.leadfinder.map-bridge.${line}`;
}

function findConfigPhone(ctx, phoneId) {
  return (ctx?.config?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

function findStatePhone(ctx, phoneId) {
  return (ctx?.state?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

async function runOr(ctx, cmd, args, timeoutMs) {
  try {
    return await ctx.run(cmd, args, { timeoutMs });
  } catch {
    return null;
  }
}

/**
 * Refresh `state.phones[i].map` for every phone with a line and evaluate the
 * bridge-down/map-down alerts.
 */
export async function pollBridges(ctx) {
  const config = ctx?.config ?? {};
  const log = ctx?.log ?? silent;
  const tracker = trackerFor(ctx);
  const nowMs = toDate(ctx).getTime();

  for (const configPhone of config.phones ?? []) {
    const phone = findStatePhone(ctx, configPhone.id);
    if (!phone) continue;

    if (!configPhone.line) {
      phone.map = null;
      tracker.bridgeDownSince.delete(configPhone.id);
      tracker.mapDownSince.delete(configPhone.id);
      ctx.clearAlert?.(`bridge-down:${configPhone.id}`);
      ctx.clearAlert?.(`map-down:${configPhone.id}`);
      continue;
    }

    const label = labelFor(configPhone.line);
    const result = await runOr(ctx, "launchctl", ["print", `gui/${uidOf(ctx)}/${label}`], 10_000);
    const parsed = result
      ? parseLaunchctlPrint(`${result.stdout ?? ""}\n${result.stderr ?? ""}`, result.code ?? (result.timedOut ? 1 : 0))
      : { loaded: false, running: false, pid: null, state: null };

    const status = await readStatusFile(ctx, configPhone);
    const statusAtMs = status?.updatedAt ? Date.parse(status.updatedAt) : null;
    const stale = statusAtMs === null || nowMs - statusAtMs > STATUS_STALE_MS;

    // A stale status file, or a bridge that is not running, means "unknown" —
    // never keep showing a connected MAP session that cannot still be live.
    const connected = parsed.running && !stale ? status?.connected ?? null : null;

    phone.map = {
      bridgeLoaded: parsed.loaded,
      bridgeRunning: parsed.running,
      pid: parsed.pid,
      connected,
      connectedSince: status?.connectedSince ?? null,
      lastDisconnectAt: status?.lastDisconnectAt ?? null,
      lastError: status?.lastError ?? null,
      statusAt: status?.updatedAt ?? null,
      snapshot: status?.snapshot ?? null,
    };

    // bridge-down:<id>
    if (parsed.running) {
      tracker.bridgeDownSince.delete(configPhone.id);
      ctx.clearAlert?.(`bridge-down:${configPhone.id}`);
    } else {
      const since = tracker.bridgeDownSince.get(configPhone.id) ?? nowMs;
      tracker.bridgeDownSince.set(configPhone.id, since);
      if (nowMs - since >= BRIDGE_DOWN_MS) {
        const detail = parsed.loaded
          ? "the LaunchAgent is loaded but not running"
          : "the LaunchAgent is not loaded";
        ctx.alert?.(`bridge-down:${configPhone.id}`, {
          phoneId: configPhone.id,
          title: `${configPhone.label ?? configPhone.id}: map bridge down`,
          body: `${label} (${configPhone.line}): ${detail}. Restart it from the hub dashboard.`,
        });
      }
    }

    // map-down:<id>
    const bluetoothConnected = phone.bluetooth?.connected === true;
    if (bluetoothConnected && connected === false) {
      const since = tracker.mapDownSince.get(configPhone.id) ?? nowMs;
      tracker.mapDownSince.set(configPhone.id, since);
      if (nowMs - since >= MAP_DOWN_MS) {
        ctx.alert?.(`map-down:${configPhone.id}`, {
          phoneId: configPhone.id,
          title: `${configPhone.label ?? configPhone.id}: MAP disconnected`,
          body: `${configPhone.label ?? configPhone.id} is connected over Bluetooth but ${label} has had no MAP session for ${MAP_DOWN_MS / 60_000} min.`,
        });
      }
    } else {
      tracker.mapDownSince.delete(configPhone.id);
      ctx.clearAlert?.(`map-down:${configPhone.id}`);
    }
  }
}

/** `launchctl kickstart -k gui/<uid>/<label>` for one phone's line. */
export async function restartBridge(ctx, phoneId) {
  const phone = findConfigPhone(ctx, phoneId);
  if (!phone) return { ok: false, error: "unknown phone" };
  if (!phone.line) return { ok: false, error: "phone has no map-bridge line" };

  const label = labelFor(phone.line);
  const result = await runOr(ctx, "launchctl", ["kickstart", "-k", `gui/${uidOf(ctx)}/${label}`], 30_000);
  if (!result || result.timedOut || result.code !== 0) {
    const error = result?.timedOut
      ? "launchctl kickstart timed out"
      : firstLine(result?.stderr || result?.stdout) || `launchctl exited ${result?.code ?? "?"}`;
    (ctx.log ?? silent).warn(`bridges: restart ${label} failed (${error})`);
    return { ok: false, error };
  }

  (ctx.log ?? silent).info(`bridges: kickstarted ${label}`);
  return { ok: true };
}
