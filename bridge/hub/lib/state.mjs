// The hub's shared in-memory state object (also the dashboard's /api/state
// body) plus the small helpers every module uses to touch it.

import os from "node:os";
import path from "node:path";

export const HUB_VERSION = "hub-1.0.0";

/** Home directory for hub files; tests override it with `config.home`. */
export function hubHome(ctx) {
  const override = ctx?.config?.home;
  if (typeof override === "string" && override.trim()) return override;
  return os.homedir();
}

/** Well-known paths under ~/.leadfinder-hub. */
export function hubPaths(ctx) {
  const root = path.join(hubHome(ctx), ".leadfinder-hub");
  return {
    root,
    logs: path.join(root, "logs"),
    resign: path.join(root, "resign"),
    resignStateFile: path.join(root, "resign-state.json"),
    smsSyncStateFile: path.join(root, "smssync-state.json"),
    tmp: path.join(root, "tmp"),
    configFile: path.join(root, "config.json"),
  };
}

function isoString(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  return date.toISOString();
}

/** Build the initial state object. `options.now` helps tests be deterministic. */
export function createState(config, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now());
  const at = now.toISOString();

  return {
    version: HUB_VERSION,
    startedAt: at,
    now: at,
    host: {
      hostname: os.hostname(),
      macos: `${os.type()} ${os.release()}`,
      uptimeSec: Math.round(os.uptime()),
      loadavg: os.loadavg(),
      memTotalBytes: os.totalmem(),
      memFreeBytes: os.freemem(),
      diskFreeBytes: null,
      tailscaleIp: null,
    },
    phones: (Array.isArray(config?.phones) ? config.phones : []).map((phone) =>
      phoneStateFromConfig(phone, at),
    ),
    unknownUsb: [],
    leadfinder: { lastReportAt: null, lastOk: null, lastError: null },
    alerts: [],
  };
}

function phoneStateFromConfig(phone, at) {
  const signing = phone.signing ?? "none";
  const wdaTransport = phone.wdaTransport === "wifi" ? "wifi" : "usb";
  let wdaState = "unplugged";
  if (phone.paused) wdaState = "paused";
  else if (signing === "none") wdaState = "disabled";

  return {
    id: phone.id,
    label: phone.label ?? phone.id,
    udid: phone.udid,
    btAddress: phone.btAddress ?? null,
    line: phone.line ?? null,
    signing,
    wdaTransport,
    paused: Boolean(phone.paused),
    usb: {
      connected: false,
      name: null,
      productType: null,
      iosVersion: null,
      since: null,
    },
    battery: null,
    wifiIp: null,
    wdaHostResolved: null,
    wda: {
      state: wdaState,
      since: at,
      lastError: null,
      restarts24h: 0,
      lastReadyAt: null,
      wdaPort: phone.wdaPort ?? null,
      mjpegPort: phone.mjpegPort ?? null,
      transport: wdaTransport,
      ...(wdaTransport === "wifi" ? { host: phone.wdaHost ?? null } : {}),
    },
    resign: null,
    smsSync: {
      state: "idle",
      lastAt: null,
      lastOk: null,
      lastError: null,
      lastResult: null,
      nextAt: null,
    },
    bluetooth: null,
    map: null,
    assignment: null,
    queue: null,
    stats: null,
  };
}

/** The phone entry for a config id, or undefined. */
export function phoneState(state, id) {
  const phones = Array.isArray(state?.phones) ? state.phones : [];
  return phones.find((phone) => phone.id === id);
}

/**
 * Apply a partial WDA update. `since` moves only when the WDA state itself
 * changes (callers may pass their own `since` to keep a fake clock).
 */
export function setWda(state, id, patch) {
  const phone = phoneState(state, id);
  if (!phone) return undefined;
  if (!phone.wda) {
    phone.wda = {
      state: "unplugged",
      since: state?.now ?? new Date().toISOString(),
      lastError: null,
      restarts24h: 0,
      lastReadyAt: null,
      wdaPort: null,
      mjpegPort: null,
    };
  }

  const previous = phone.wda.state;
  Object.assign(phone.wda, patch ?? {});
  if (patch && Object.prototype.hasOwnProperty.call(patch, "state") && patch.state !== previous) {
    phone.wda.since =
      patch.since ?? (typeof state?.now === "string" ? state.now : new Date().toISOString());
  }
  return phone;
}
