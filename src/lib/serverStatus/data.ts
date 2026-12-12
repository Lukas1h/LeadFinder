import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox, markets } from "@/db/schema";
import { effectiveCap, startOfLocalDay } from "@/lib/autoOutreach/pacing";

/**
 * What the /server page shows about the machines behind the texts: each
 * iMessage line's bridge, the Mac it runs on, the phones plugged into that Mac
 * and the tailnet they share. The bridge reports most of this in the heartbeat
 * (`last_seen_info`, api/bridge/v1/heartbeat/route.ts), so every field here is
 * read defensively — an old bridge sends less.
 *
 * Server-only (it reads the database). A page passes the plain objects down to
 * client components; nothing here may be imported by one.
 */

export interface TailscalePeer {
  name: string;
  ips: string[];
  os: string | null;
  online: boolean;
  lastSeenAt: string | null;
}

export interface UsbIphone {
  name: string;
  serial: string | null;
  productId: string | null;
}

export interface HostInfo {
  hostname: string;
  uptimeSec: number;
  loadavg: [number, number, number];
  memTotalBytes: number;
  memFreeBytes: number;
  disks: { mount: string; totalBytes: number; usedBytes: number; freeBytes: number }[];
  loggedInUsers: string[];
  tailscale: { selfName: string | null; selfIp: string | null; peers: TailscalePeer[] } | null;
  usbIphones: UsbIphone[];
  collectedAt: string;
}

export interface BridgeInfo {
  version: string | null;
  node: string | null;
  accountOk: boolean | null;
  aliases: string[];
  aliasCount: number | null;
  phoneCount: number | null;
  chatDbReadable: boolean | null;
  maxRowId: number | null;
  host: HostInfo | null;
}

export interface LineStatus {
  id: string;
  phone: string;
  label: string | null;
  appleId: string | null;
  marketKey: string | null;
  marketLabel: string | null;
  deviceLabel: string | null;
  macUser: string | null;
  kind: string;
  autoSend: boolean;
  pausedReason: string | null;
  dailyCap: number;
  effectiveCapNow: number;
  rampStartedAt: string | null;
  sendDays: number[];
  sendStartMinute: number;
  sendEndMinute: number;
  timeZone: string;
  minGapSeconds: number;
  maxGapSeconds: number;
  nextSendAt: string | null;
  sentToday: number;
  sent7d: number;
  failed7d: number;
  pendingCount: number;
  queueLen: number;
  queueAt: string | null;
  lastSeenAt: string | null;
  bridge: BridgeInfo;
}

export interface AssignedNumber {
  label: string;
  phone: string | null;
  appleId: string | null;
  note?: string;
}

export interface PhoneDevice {
  id: string;
  label: string;
  tailscaleName: string;
  tailscaleIp: string | null;
  numbers: AssignedNumber[];
  tailscaleOnline: boolean | null;
  tailscaleLastSeenAt: string | null;
  tailscaleOs: string | null;
  usbConnected: boolean | null;
  usbName: string | null;
  usbSerial: string | null;
  /** Remote-control page for this phone (WebDriverAgent, tailnet only); null = not set up. */
  controlUrl: string | null;
}

export interface MacServer {
  id: string;
  label: string;
  tailscaleName: string;
  tailscaleIp: string;
  /** What runs on it, in plain words. */
  role: string;
  /** Bridge users (macOS users) running a line on it, from the heartbeats. */
  bridgeUsers: string[];
  tailscaleOnline: boolean | null;
  tailscaleLastSeenAt: string | null;
  tailscaleOs: string | null;
}

export interface ServerStatus {
  generatedAt: string;
  host: (HostInfo & { reportedAt: string | null }) | null;
  lines: LineStatus[];
  phones: PhoneDevice[];
  macs: MacServer[];
  tailnet: TailscalePeer[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The phones Lukas owns, independent of the database: which tailnet peer each
 * one is, the numbers on it, and how its USB device name reads on a Mac.
 * Merged with live peer/USB data by getServerStatus.
 */
interface PhoneRegistryEntry {
  id: string;
  label: string;
  tailscaleName: string;
  tailscaleIp: string | null;
  numbers: AssignedNumber[];
  /**
   * USB serials (UDIDs, dash optional) this phone has been seen with.
   * macOS lists USB iPhones only as "iPhone", so the serial is the reliable
   * match; the name predicate is a fallback for systems that show models.
   */
  usbSerials: string[];
  usbNameMatch: (name: string) => boolean;
  /**
   * The phone's control page, served by the `phonectl` user on the MacBook
   * (WebDriverAgent; reachable only over Tailscale). null = not set up.
   */
  controlUrl: string | null;
}

/** Compare USB serials ignoring dashes/case ("00008101-0013…" vs "000081010013…"). */
function sameUsbSerial(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[^0-9a-z]/gi, "").toUpperCase();
  return norm(a) === norm(b);
}

/**
 * The Hahn Media Mac servers. Only a Mac running a bridge reports telemetry,
 * so the others are known from the tailnet peer list the MacBook reports.
 */
const MAC_REGISTRY: { id: string; label: string; tailscaleName: string; tailscaleIp: string; role: string; hostname: string | null }[] = [
  {
    id: "macbook-server",
    label: "MacBook Pro",
    tailscaleName: "macbook-server",
    tailscaleIp: "100.71.58.44",
    role: "iMessage bridges (sac01, pdx01) and phone control (phonectl)",
    hostname: "Lukass-MacBook-Pro.local",
  },
  {
    id: "imac-server",
    label: "iMac",
    tailscaleName: "imac-server",
    tailscaleIp: "100.113.63.78",
    role: "Nothing running yet",
    hostname: null,
  },
];

const PHONE_REGISTRY: PhoneRegistryEntry[] = [
  {
    id: "iphone-12-pro",
    label: "iPhone 12 Pro",
    tailscaleName: "iphone-12-pro",
    tailscaleIp: "100.108.236.86",
    numbers: [{ label: "Sacramento line", phone: "+19168204640", appleId: "hahn.media.cali@icloud.com" }],
    // Lukas's iPhone 12 Pro, seen over USB on his Mac (identified by UDID).
    usbSerials: ["00008101-0013554C3498801E"],
    usbNameMatch: (name) => name.includes("12") && name.toLowerCase().includes("pro"),
    controlUrl: "http://100.71.58.44:8781",
  },
  {
    id: "iphone-16e",
    label: "iPhone 16e (personal)",
    tailscaleName: "lukass-iphone-16e",
    tailscaleIp: "100.98.101.72",
    // Lukas's own phone. The 971 moved off it to the SE 2 on 2026-12-10: as a
    // dual-SIM relay it sent pdx01's SMS from the 541 (its default line).
    numbers: [{ label: "Personal", phone: "+15414303372", appleId: "lukas@lukashahn.art" }],
    // Unknown until the 16e has been plugged into the MacBook once; the page
    // will show its unmatched USB serial to fill in here.
    usbSerials: [],
    usbNameMatch: (name) => name.toLowerCase().includes("16e"),
    controlUrl: null,
  },
  {
    id: "iphone-se-2",
    label: "iPhone SE 2",
    // Not on the tailnet yet: install Tailscale on it and name the device this.
    tailscaleName: "iphone-se-2",
    tailscaleIp: null,
    // Single-line relay for pdx01 (Text Message Forwarding), like the 12 Pro.
    numbers: [{ label: "Portland line", phone: "+19714803552", appleId: "lukas@lukashahn.art" }],
    usbSerials: [],
    usbNameMatch: (name) => /\bse\b/i.test(name),
    controlUrl: "http://100.71.58.44:8780",
  },
];

// ---------------------------------------------------------------------------
// Defensive JSON readers. last_seen_info is whatever the bridge version of the
// day POSTed, so an old Mac can be missing any of it.

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parsePeers(value: unknown): TailscalePeer[] {
  if (!Array.isArray(value)) return [];
  const peers: TailscalePeer[] = [];
  for (const item of value) {
    const peer = asRecord(item);
    const name = asString(peer?.name);
    if (!peer || !name) continue;
    peers.push({
      name,
      ips: asStringArray(peer.ips),
      os: asString(peer.os),
      online: asBoolean(peer.online) ?? false,
      lastSeenAt: asString(peer.lastSeenAt),
    });
  }
  return peers;
}

/** The bridge's host block, or null when it is missing/too old to identify the Mac. */
function parseHostInfo(value: unknown, fallbackCollectedAt: string | null): HostInfo | null {
  const raw = asRecord(value);
  const hostname = asString(raw?.hostname);
  const uptimeSec = asNumber(raw?.uptimeSec);
  if (!raw || !hostname || uptimeSec == null) return null;

  const loadavgRaw = Array.isArray(raw.loadavg) ? raw.loadavg : [];
  const loadavg: [number, number, number] = [
    asNumber(loadavgRaw[0]) ?? 0,
    asNumber(loadavgRaw[1]) ?? 0,
    asNumber(loadavgRaw[2]) ?? 0,
  ];

  const disks: HostInfo["disks"] = [];
  if (Array.isArray(raw.disks)) {
    for (const item of raw.disks) {
      const disk = asRecord(item);
      const mount = asString(disk?.mount);
      if (!disk || !mount) continue;
      disks.push({
        mount,
        totalBytes: asNumber(disk.totalBytes) ?? 0,
        usedBytes: asNumber(disk.usedBytes) ?? 0,
        freeBytes: asNumber(disk.freeBytes) ?? 0,
      });
    }
  }

  const tailscaleRaw = asRecord(raw.tailscale);
  const tailscale = tailscaleRaw
    ? {
        selfName: asString(tailscaleRaw.selfName),
        selfIp: asString(tailscaleRaw.selfIp),
        peers: parsePeers(tailscaleRaw.peers),
      }
    : null;

  const usbIphones: UsbIphone[] = [];
  if (Array.isArray(raw.usbIphones)) {
    for (const item of raw.usbIphones) {
      const device = asRecord(item);
      const name = asString(device?.name);
      if (!device || !name) continue;
      usbIphones.push({ name, serial: asString(device.serial), productId: asString(device.productId) });
    }
  }

  return {
    hostname,
    uptimeSec,
    loadavg,
    memTotalBytes: asNumber(raw.memTotalBytes) ?? 0,
    memFreeBytes: asNumber(raw.memFreeBytes) ?? 0,
    disks,
    loggedInUsers: asStringArray(raw.loggedInUsers),
    tailscale,
    usbIphones,
    collectedAt: asString(raw.collectedAt) ?? fallbackCollectedAt ?? new Date().toISOString(),
  };
}

function parseBridge(info: JsonObject | null, lastSeenAt: string | null): BridgeInfo {
  return {
    version: asString(info?.version),
    node: asString(info?.node),
    accountOk: asBoolean(info?.accountOk),
    aliases: asStringArray(info?.aliases),
    aliasCount: asNumber(info?.aliasCount),
    phoneCount: asNumber(info?.phoneCount),
    chatDbReadable: asBoolean(info?.chatDbReadable),
    maxRowId: asNumber(info?.maxRowId),
    host: parseHostInfo(info?.host, lastSeenAt),
  };
}

/** The macOS user part of a device label: "Old MacBook Pro · sac01" → "sac01". */
function macUserOf(deviceLabel: string | null): string | null {
  if (!deviceLabel) return null;
  const dot = deviceLabel.indexOf("·");
  if (dot < 0) return null;
  const user = deviceLabel.slice(dot + 1).trim();
  return user.length > 0 ? user : null;
}

// ---------------------------------------------------------------------------

async function loadOutboxCounts(
  lineId: string,
  todayStart: Date,
  sevenDaysAgo: Date
): Promise<{ sentToday: number; sent7d: number; failed7d: number; pendingCount: number }> {
  const [row] = await db
    .select({
      // Dates go in as ISO text and are cast, so the driver never has to guess
      // what a JS Date is.
      sentToday: sql<number>`(count(*) filter (where ${imessageOutbox.kind} = 'auto_cold' and ${imessageOutbox.status} = 'sent' and ${imessageOutbox.sentAt} >= ${todayStart.toISOString()}::timestamptz))::int`,
      sent7d: sql<number>`(count(*) filter (where ${imessageOutbox.kind} = 'auto_cold' and ${imessageOutbox.status} = 'sent' and ${imessageOutbox.sentAt} >= ${sevenDaysAgo.toISOString()}::timestamptz))::int`,
      failed7d: sql<number>`(count(*) filter (where ${imessageOutbox.status} = 'failed' and ${imessageOutbox.createdAt} >= ${sevenDaysAgo.toISOString()}::timestamptz))::int`,
      pendingCount: sql<number>`(count(*) filter (where ${imessageOutbox.status} in ('pending', 'sending')))::int`,
    })
    .from(imessageOutbox)
    .where(eq(imessageOutbox.lineId, lineId));
  return row ?? { sentToday: 0, sent7d: 0, failed7d: 0, pendingCount: 0 };
}

export async function getServerStatus(): Promise<ServerStatus> {
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * DAY_MS);

  const rows = await db
    .select({
      id: imessageLines.id,
      phone: imessageLines.phone,
      label: imessageLines.label,
      appleId: imessageLines.appleId,
      marketKey: imessageLines.marketKey,
      marketLabel: markets.label,
      deviceLabel: imessageLines.deviceLabel,
      kind: imessageLines.kind,
      autoSend: imessageLines.autoSend,
      pausedReason: imessageLines.pausedReason,
      dailyCap: imessageLines.dailyCap,
      rampStartedAt: imessageLines.rampStartedAt,
      sendDays: imessageLines.sendDays,
      sendStartMinute: imessageLines.sendStartMinute,
      sendEndMinute: imessageLines.sendEndMinute,
      timeZone: imessageLines.timeZone,
      minGapSeconds: imessageLines.minGapSeconds,
      maxGapSeconds: imessageLines.maxGapSeconds,
      nextSendAt: imessageLines.nextSendAt,
      lastSeenAt: imessageLines.lastSeenAt,
      lastSeenInfo: imessageLines.lastSeenInfo,
      // The snapshot itself is a few megabytes; the page only shows its length.
      queueLen: sql<number>`jsonb_array_length(coalesce(${imessageLines.queueSnapshot}, '[]'::jsonb))::int`,
      queueAt: imessageLines.queueSnapshotAt,
    })
    .from(imessageLines)
    .leftJoin(markets, eq(markets.key, imessageLines.marketKey))
    .orderBy(imessageLines.marketKey, imessageLines.phone);

  const counts = await Promise.all(
    rows.map((row) => loadOutboxCounts(row.id, startOfLocalDay(now, row.timeZone), sevenDaysAgo))
  );

  const lines: LineStatus[] = rows.map((row, index) => {
    const count = counts[index];
    const lastSeenAt = row.lastSeenAt?.toISOString() ?? null;
    return {
      id: row.id,
      phone: row.phone,
      label: row.label,
      appleId: row.appleId,
      marketKey: row.marketKey,
      marketLabel: row.marketLabel,
      deviceLabel: row.deviceLabel,
      macUser: macUserOf(row.deviceLabel),
      kind: row.kind,
      autoSend: row.autoSend,
      pausedReason: row.pausedReason,
      dailyCap: row.dailyCap,
      effectiveCapNow: effectiveCap(row, now),
      rampStartedAt: row.rampStartedAt?.toISOString() ?? null,
      sendDays: row.sendDays,
      sendStartMinute: row.sendStartMinute,
      sendEndMinute: row.sendEndMinute,
      timeZone: row.timeZone,
      minGapSeconds: row.minGapSeconds,
      maxGapSeconds: row.maxGapSeconds,
      nextSendAt: row.nextSendAt?.toISOString() ?? null,
      sentToday: count.sentToday,
      sent7d: count.sent7d,
      failed7d: count.failed7d,
      pendingCount: count.pendingCount,
      queueLen: row.queueLen,
      queueAt: row.queueAt?.toISOString() ?? null,
      lastSeenAt,
      bridge: parseBridge(row.lastSeenInfo ?? null, lastSeenAt),
    };
  });

  // The page's host block is the freshest one any line reported (the Macs are
  // what matter here, not which number is doing well). reportedAt is when that
  // line last checked in — the host block itself has collectedAt.
  let freshest: { host: HostInfo; reportedAt: string | null; seenAt: number } | null = null;
  for (const line of lines) {
    if (!line.bridge.host) continue;
    const seenAt = line.lastSeenAt ? Date.parse(line.lastSeenAt) : Number.NEGATIVE_INFINITY;
    if (!freshest || seenAt > freshest.seenAt) {
      freshest = { host: line.bridge.host, reportedAt: line.lastSeenAt, seenAt };
    }
  }
  const host = freshest ? { ...freshest.host, reportedAt: freshest.reportedAt } : null;
  const tailnet: TailscalePeer[] = host?.tailscale?.peers ?? [];

  const phones: PhoneDevice[] = PHONE_REGISTRY.map((entry) => {
    const ip = entry.tailscaleIp;
    const peer =
      tailnet.find((p) => p.name === entry.tailscaleName) ?? (ip ? tailnet.find((p) => p.ips.includes(ip)) : undefined);
    const usb = host
      ? host.usbIphones.find(
          (device) =>
            (device.serial != null && entry.usbSerials.some((s) => sameUsbSerial(s, device.serial!))) ||
            entry.usbNameMatch(device.name),
        )
      : undefined;
    return {
      id: entry.id,
      label: entry.label,
      tailscaleName: entry.tailscaleName,
      tailscaleIp: ip,
      numbers: entry.numbers,
      tailscaleOnline: peer ? peer.online : null,
      tailscaleLastSeenAt: peer?.lastSeenAt ?? null,
      tailscaleOs: peer?.os ?? null,
      // null = no host block at all, so USB can't be known either way.
      usbConnected: host ? usb != null : null,
      usbName: usb?.name ?? null,
      usbSerial: usb?.serial ?? null,
      controlUrl: entry.controlUrl,
    };
  });

  const macs: MacServer[] = MAC_REGISTRY.map((entry) => {
    const isSelf = host?.tailscale?.selfName === entry.tailscaleName;
    const peer = tailnet.find((p) => p.name === entry.tailscaleName || p.ips.includes(entry.tailscaleIp));
    const bridgeUsers = lines
      .filter((line) => entry.hostname != null && line.bridge.host?.hostname === entry.hostname)
      .map((line) => line.macUser)
      .filter((user): user is string => user != null);
    return {
      id: entry.id,
      label: entry.label,
      tailscaleName: entry.tailscaleName,
      tailscaleIp: entry.tailscaleIp,
      role: entry.role,
      bridgeUsers,
      // The reporting Mac isn't in its own peer list; it's online if it reported.
      tailscaleOnline: isSelf ? true : peer ? peer.online : null,
      tailscaleLastSeenAt: isSelf ? (host?.reportedAt ?? null) : (peer?.lastSeenAt ?? null),
      tailscaleOs: isSelf ? "macOS" : (peer?.os ?? null),
    };
  });

  return {
    generatedAt: now.toISOString(),
    host,
    lines,
    phones,
    macs,
    tailnet,
  };
}
