// Host telemetry for the bridge heartbeat. Everything here is best-effort:
// a missing tool (no Tailscale, no iPhone plugged in, a wedged df) must never
// break a heartbeat, so every section is collected independently and falls
// back to null / []. Parsers are pure so they can be unit tested against real
// macOS output samples.

import os from "node:os";

import { run } from "./exec.mjs";

const DF_TIMEOUT_MS = 10_000;
const WHO_TIMEOUT_MS = 5_000;
const TAILSCALE_TIMEOUT_MS = 8_000;
const SYSTEM_PROFILER_TIMEOUT_MS = 15_000;

const TAILSCALE_CANDIDATES = [
  ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
  ["/usr/local/bin/tailscale"],
  ["tailscale"],
];

/**
 * Parse `df -k` output. Handles both the classic five-column form and the
 * newer macOS form that adds iused / ifree / %iused before the mount point.
 * Block counts are 1K blocks, so bytes = blocks * 1024.
 *
 * @param {string} text
 * @returns {{ mount: string, totalBytes: number, usedBytes: number,
 *   freeBytes: number }[]}
 */
export function parseDfKOutput(text) {
  const disks = [];

  for (const line of String(text ?? "").split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;

    const [, total, used, free] = parts;
    if (!/^\d+$/.test(total) || !/^\d+$/.test(used) || !/^\d+$/.test(free)) {
      continue; // header row or a wrapped/odd line
    }

    // The mount point is everything after the last percentage column. That
    // keeps paths with spaces intact and skips the optional iused/ifree/%iused
    // columns macOS adds after "Capacity".
    let percentIndex = -1;
    for (let i = parts.length - 1; i >= 4; i -= 1) {
      if (/^\d+%$/.test(parts[i])) {
        percentIndex = i;
        break;
      }
    }
    if (percentIndex === -1) continue;

    const mount = parts.slice(percentIndex + 1).join(" ");
    if (!mount) continue;

    disks.push({
      mount,
      totalBytes: Number(total) * 1024,
      usedBytes: Number(used) * 1024,
      freeBytes: Number(free) * 1024,
    });
  }

  return disks;
}

/**
 * Parse `who` output into unique, sorted usernames.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseWhoOutput(text) {
  const users = new Set();

  for (const line of String(text ?? "").split("\n")) {
    const name = line.trim().split(/\s+/)[0];
    if (name) users.add(name);
  }

  return [...users].sort();
}

function firstIp(list) {
  if (!Array.isArray(list)) return null;
  const ip = list.find((value) => typeof value === "string" && value.length > 0);
  return ip ?? null;
}

/**
 * Parse `tailscale status --json`. Peer values are normally an object map keyed
 * by node key, but an array is tolerated too. LastSeen is kept verbatim as the
 * string Tailscale reports (it is "0001-01-01T00:00:00Z" for online peers).
 *
 * @param {unknown} obj
 * @returns {{ selfName: string|null, selfIp: string|null,
 *   peers: { name: string|null, ips: string[], os: string|null,
 *     online: boolean, lastSeenAt: string|null }[] } | null}
 */
export function parseTailscaleStatus(obj) {
  if (!obj || typeof obj !== "object") return null;

  const self = obj.Self && typeof obj.Self === "object" ? obj.Self : null;

  const rawPeers = Array.isArray(obj.Peer)
    ? obj.Peer
    : obj.Peer && typeof obj.Peer === "object"
      ? Object.values(obj.Peer)
      : [];

  const peers = [];
  for (const peer of rawPeers) {
    if (!peer || typeof peer !== "object") continue;
    peers.push({
      name: typeof peer.HostName === "string" ? peer.HostName : null,
      ips: Array.isArray(peer.TailscaleIPs)
        ? peer.TailscaleIPs.filter((ip) => typeof ip === "string")
        : [],
      os: typeof peer.OS === "string" ? peer.OS : null,
      online: Boolean(peer.Online),
      // Online peers report the zero time ("0001-01-01T00:00:00Z"): no
      // meaningful last-seen, so null it instead of showing a year-1 date.
      lastSeenAt:
        typeof peer.LastSeen === "string" && !peer.LastSeen.startsWith("0001-")
          ? peer.LastSeen
          : null,
    });
  }

  return {
    selfName: typeof self?.HostName === "string" ? self.HostName : null,
    selfIp: firstIp(self?.TailscaleIPs),
    peers,
  };
}

const USB_HEADING = /^(\s*)(.+?):\s*$/;
const USB_SERIAL = /^\s*Serial Number:\s*(.+?)\s*$/;
const USB_PRODUCT_ID = /^\s*Product ID:\s*(0x[0-9a-fA-F]+)\s*$/;

/**
 * Parse `system_profiler SPUSBDataType` text and keep iPhone blocks only.
 * A block is an iPhone when its heading mentions "iPhone" or when it contains
 * "Product ID: 0x12a8". Non-iPhone Apple devices (keyboards, hubs) are dropped.
 *
 * @param {string} text
 * @returns {{ name: string, serial: string|null, productId: string|null }[]}
 */
export function parseUsbIphones(text) {
  const devices = [];
  let heading = null;
  let body = [];

  const flush = () => {
    if (heading === null) return;

    let serial = null;
    let productId = null;
    for (const line of body) {
      const serialMatch = line.match(USB_SERIAL);
      if (serialMatch && serial === null) serial = serialMatch[1];
      const idMatch = line.match(USB_PRODUCT_ID);
      if (idMatch && productId === null) productId = idMatch[1];
    }

    const isIphone =
      /iphone/i.test(heading) || productId?.toLowerCase() === "0x12a8";
    if (isIphone) devices.push({ name: heading, serial, productId });
  };

  for (const line of String(text ?? "").split("\n")) {
    const headingMatch = line.match(USB_HEADING);
    if (headingMatch) {
      flush();
      heading = headingMatch[2].trim();
      body = [];
      continue;
    }
    if (heading !== null) body.push(line);
  }
  flush();

  return devices;
}

/** Run one command and return stdout, or null on any failure. */
async function stdoutOf(command, args, timeoutMs) {
  try {
    const result = await run(command, args, { timeoutMs });
    if (result.timedOut || result.code !== 0) return null;
    return result.stdout;
  } catch {
    return null;
  }
}

async function collectDisks() {
  const output = await stdoutOf("df", ["-k", "/System/Volumes/Data", "/"], DF_TIMEOUT_MS);
  if (output !== null) {
    const disks = parseDfKOutput(output);
    if (disks.length > 0) return disks;
  }

  // /System/Volumes/Data is missing on older macOS; "/" always exists.
  const fallback = await stdoutOf("df", ["-k", "/"], DF_TIMEOUT_MS);
  return fallback === null ? [] : parseDfKOutput(fallback);
}

async function collectLoggedInUsers() {
  const output = await stdoutOf("who", [], WHO_TIMEOUT_MS);
  return output === null ? [] : parseWhoOutput(output);
}

async function collectTailscale() {
  for (const [command] of TAILSCALE_CANDIDATES) {
    const output = await stdoutOf(command, ["status", "--json"], TAILSCALE_TIMEOUT_MS);
    if (output === null) continue;

    try {
      const parsed = parseTailscaleStatus(JSON.parse(output));
      if (parsed) return parsed;
    } catch {
      // Unparseable output: try the next candidate.
    }
  }
  return null;
}

async function collectUsbIphones() {
  const output = await stdoutOf(
    "system_profiler",
    ["SPUSBDataType"],
    SYSTEM_PROFILER_TIMEOUT_MS,
  );
  return output === null ? [] : parseUsbIphones(output);
}

/**
 * Collect host telemetry for the heartbeat. Never throws.
 *
 * @returns {Promise<{
 *   hostname: string,
 *   uptimeSec: number,
 *   loadavg: number[],
 *   memTotalBytes: number,
 *   memFreeBytes: number,
 *   disks: { mount: string, totalBytes: number, usedBytes: number,
 *     freeBytes: number }[],
 *   loggedInUsers: string[],
 *   tailscale: ReturnType<typeof parseTailscaleStatus>,
 *   usbIphones: { name: string, serial: string|null, productId: string|null }[],
 *   collectedAt: string,
 * }>}
 */
export async function collectHostInfo() {
  let hostname = null;
  let uptimeSec = null;
  let loadavg = null;
  let memTotalBytes = null;
  let memFreeBytes = null;

  try {
    hostname = os.hostname();
  } catch {
    hostname = null;
  }
  try {
    uptimeSec = Math.round(os.uptime());
  } catch {
    uptimeSec = null;
  }
  try {
    const load = os.loadavg();
    loadavg = Array.isArray(load) && load.length >= 3 ? load.slice(0, 3) : null;
  } catch {
    loadavg = null;
  }
  try {
    memTotalBytes = os.totalmem();
  } catch {
    memTotalBytes = null;
  }
  try {
    memFreeBytes = os.freemem();
  } catch {
    memFreeBytes = null;
  }

  const [disks, loggedInUsers, tailscale, usbIphones] = await Promise.all([
    collectDisks().catch(() => []),
    collectLoggedInUsers().catch(() => []),
    collectTailscale().catch(() => null),
    collectUsbIphones().catch(() => []),
  ]);

  return {
    hostname,
    uptimeSec,
    loadavg,
    memTotalBytes,
    memFreeBytes,
    disks,
    loggedInUsers,
    tailscale,
    usbIphones,
    collectedAt: new Date().toISOString(),
  };
}
