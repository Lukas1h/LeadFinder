import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox, markets, phoneHosts, phones } from "@/db/schema";
import { effectiveCap, startOfLocalDay } from "@/lib/autoOutreach/pacing";

/**
 * What the /server page shows about the machines behind the texts: each
 * iMessage line's bridge, the Mac it runs on, the phones (the `phones` table,
 * hardware reported by the phone hub) and the tailnet they share. The line
 * bridges report most of this in the heartbeat
 * (`last_seen_info`, api/bridge/v1/heartbeat/route.ts) and the hubs in
 * `/api/hub/v1/report`, so every field here is read defensively — an old
 * bridge or hub sends less.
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

/** Bluetooth health of one line's phone link, from the bridge heartbeat. */
export interface BluetoothLink {
  address: string | null;
  connected: boolean | null;
  connectedSince: string | null;
  lastDisconnectAt: string | null;
  lastDisconnectError: string | null;
  disconnects24h: number | null;
  bridgeStartedAt: string | null;
  /** Newest last; at most 20. */
  events: { at: string; connected: boolean; error: string | null }[];
}

/**
 * What the iPhone itself reports over Bluetooth Hands-Free, read every ~5 min
 * by `mapd --snapshot`. Battery/signal are 0–5 bars (no charging state over
 * Bluetooth). `number` is the phone's own number; numberMatches = it is the line.
 */
export interface PhoneSnapshot {
  at: string;
  battery: number | null;
  signal: number | null;
  service: boolean | null;
  roaming: boolean | null;
  onCall: boolean;
  carrier: string | null;
  number: string | null;
  numberMatches: boolean | null;
}

export interface BridgeInfo {
  version: string | null;
  /** "bluetooth-map" for the current bridge; null = an old Messages bridge. */
  transport: string | null;
  /** Heartbeat in the last 3 minutes. */
  online: boolean;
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
  bluetooth: BluetoothLink | null;
  phoneSnapshot: PhoneSnapshot | null;
  /** The iPhone carrying this line (from the `phones` table), or null if unknown. */
  device: PhoneDevice | null;
}

export interface AssignedNumber {
  label: string;
  phone: string | null;
  appleId: string | null;
  note?: string;
}

/** What a phone's hub entry says about its USB link (bridge/hub/SPEC.md `usb`). */
export interface HubPhoneUsb {
  connected: boolean | null;
  name: string | null;
  /** e.g. "iPhone13,2" — what phones.model stores. */
  productType: string | null;
  iosVersion: string | null;
  /** When it was plugged in. */
  since: string | null;
}

/** Battery over USB (lockdown), 0–100 — not the 0–5 bars PhoneSnapshot sees over Bluetooth. */
export interface HubPhoneBattery {
  level: number | null;
  charging: boolean | null;
  at: string | null;
}

/** The phone's WebDriverAgent supervisor state. */
export interface HubPhoneWda {
  state: string | null;
  since: string | null;
  lastError: string | null;
  restarts24h: number | null;
  lastReadyAt: string | null;
  wdaPort: number | null;
  mjpegPort: number | null;
  /** "usb" | "wifi" (hub Wi-Fi mode, since 2026-12-26); null = older hub (USB). */
  transport: string | null;
  /** The phone's Wi-Fi address WDA is reached at, for a "wifi" phone. */
  host: string | null;
}

/** Nightly free-Apple-ID re-sign state; null = the phone needs no re-signing. */
export interface HubPhoneResign {
  lastAt: string | null;
  lastOk: boolean | null;
  lastError: string | null;
  nextAt: string | null;
  profileExpiresAt: string | null;
}

/** The Bluetooth ACL link (btctl), separate from the MAP bridge below. */
export interface HubPhoneBluetooth {
  paired: boolean | null;
  connected: boolean | null;
  name: string | null;
}

/** The map-bridge LaunchAgent the hub watches; the bridge itself still sends the texts. */
export interface HubPhoneMap {
  bridgeLoaded: boolean | null;
  bridgeRunning: boolean | null;
  pid: number | null;
  connected: boolean | null;
  connectedSince: string | null;
  lastDisconnectAt: string | null;
  lastError: string | null;
  statusAt: string | null;
}

/**
 * One phone as its hub last reported it (bridge/hub/SPEC.md PhoneState),
 * parsed defensively — an older hub sends less of it.
 */
export interface HubPhoneReport {
  id: string;
  label: string | null;
  /** The hub config's map-bridge line key (e.g. "sac"); the DB link is PhoneDevice.lineId. */
  line: string | null;
  udid: string | null;
  btAddress: string | null;
  signing: string | null;
  paused: boolean | null;
  usb: HubPhoneUsb | null;
  battery: HubPhoneBattery | null;
  /** The phone's Wi-Fi IP from WDA /status — information only; control is USB. */
  wifiIp: string | null;
  wda: HubPhoneWda | null;
  resign: HubPhoneResign | null;
  bluetooth: HubPhoneBluetooth | null;
  map: HubPhoneMap | null;
}

/** An alert a hub is currently raising (bridge/hub/ lib/alerts.mjs). */
export interface HubAlert {
  key: string;
  /** The phone it is about, or null for a host-wide alert. */
  phoneId: string | null;
  title: string;
  body: string;
  /** When it was raised. */
  since: string | null;
}

/** A Mac running the phone hub, and what it last reported. */
export interface HubStatus {
  id: string;
  label: string;
  /** The hub's web dashboard on the tailnet, e.g. "http://100.113.63.78:8790". */
  dashboardUrl: string | null;
  lastSeenAt: string | null;
  /** A report in the last 3 minutes. */
  online: boolean;
  version: string | null;
  /** Every alert currently raised — phone ones and host-wide ones. */
  alerts: HubAlert[];
}

/** A line a phone can be assigned to (the Server page's dropdowns). */
export interface LineOption {
  id: string;
  phone: string;
  label: string | null;
  marketKey: string | null;
}

/** A market a line can be assigned to (the Server page's dropdowns). */
export interface MarketOption {
  key: string;
  label: string;
}

export interface PhoneDevice {
  id: string;
  label: string;
  /** Bluetooth address the bridge drives, when this phone carries a line. */
  btAddress: string | null;
  tailscaleName: string;
  tailscaleIp: string | null;
  numbers: AssignedNumber[];
  tailscaleOnline: boolean | null;
  tailscaleLastSeenAt: string | null;
  tailscaleOs: string | null;
  usbConnected: boolean | null;
  usbName: string | null;
  usbSerial: string | null;
  /** The phone's own WebDriverAgent control page on its hub (tailnet only); null = no hub assigned. */
  controlUrl: string | null;
  /** The market the phone's line serves; null = no line. */
  marketKey: string | null;
  marketLabel: string | null;
  /** The imessage_lines row this phone carries; null = unassigned. */
  lineId: string | null;
  /** Lukas's own phone: shown, never automated. */
  personal: boolean;
  /** The phone's entry from its hub's last report, parsed defensively; null = not reported. */
  hub: HubPhoneReport | null;
}

export interface MacServer {
  id: string;
  label: string;
  tailscaleName: string;
  tailscaleIp: string;
  /** What runs on it, in plain words. */
  role: string;
  /** Lines whose bridge runs on this Mac (their phone numbers), from the heartbeats. */
  linePhones: string[];
  tailscaleOnline: boolean | null;
  tailscaleLastSeenAt: string | null;
  tailscaleOs: string | null;
}

export interface ServerStatus {
  generatedAt: string;
  /** The bridge Mac's own telemetry (freshest heartbeat). */
  host: (HostInfo & { reportedAt: string | null }) | null;
  /** One per line: the phone, its Bluetooth link, what it reports, and its sending. */
  lines: LineStatus[];
  /** Phones in the `phones` table that carry no line (e.g. the personal 16e). */
  otherPhones: PhoneDevice[];
  macs: MacServer[];
  tailnet: TailscalePeer[];
  /** The Macs running the phone hub (bridge/hub/) and what they last reported. */
  hubs: HubStatus[];
  /** Every line, for the phone-assignment dropdown. */
  lineOptions: LineOption[];
  /** Every market, for the line-market dropdown. */
  marketOptions: MarketOption[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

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
    role: "Bluetooth bridge for every line and phone control — all as macOS user phonectl",
    hostname: "Lukass-MacBook-Pro.local",
  },
  {
    id: "imac-server",
    label: "iMac",
    tailscaleName: "imac-server",
    tailscaleIp: "100.113.63.78",
    role: "Phone hub (WebDriverAgent, Bluetooth bridges, nightly re-sign) — macOS user phonectl",
    hostname: null,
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

const ONLINE_MS = 3 * 60 * 1000;

function parseBridge(info: JsonObject | null, lastSeenAt: string | null, now: Date): BridgeInfo {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return {
    version: asString(info?.version),
    transport: asString(info?.transport),
    online: Number.isFinite(seen) && now.getTime() - seen < ONLINE_MS,
    host: parseHostInfo(info?.host, lastSeenAt),
  };
}

function parseBluetooth(info: JsonObject | null): BluetoothLink | null {
  if (asString(info?.transport) !== "bluetooth-map") return null;
  const bt = asRecord(info?.bluetooth);
  const events: BluetoothLink["events"] = [];
  if (Array.isArray(bt?.events)) {
    for (const item of bt.events) {
      const event = asRecord(item);
      const at = asString(event?.at);
      const connected = asBoolean(event?.connected);
      if (!event || !at || connected == null) continue;
      events.push({ at, connected, error: asString(event.error) });
    }
  }
  return {
    address: asString(info?.btAddress),
    // Older map bridges only sent phoneConnected at the top level.
    connected: asBoolean(bt?.connected) ?? asBoolean(info?.phoneConnected),
    connectedSince: asString(bt?.connectedSince),
    lastDisconnectAt: asString(bt?.lastDisconnectAt),
    lastDisconnectError: asString(bt?.lastDisconnectError) ?? asString(info?.lastDisconnectError),
    disconnects24h: asNumber(bt?.disconnects24h),
    bridgeStartedAt: asString(bt?.bridgeStartedAt),
    events: events.slice(-20),
  };
}

function parsePhoneSnapshot(info: JsonObject | null): PhoneSnapshot | null {
  const phone = asRecord(info?.phone);
  const at = asString(phone?.at);
  if (!phone || !at) return null;
  const flag = (value: unknown) => {
    const n = asNumber(value);
    return n == null ? null : n === 1;
  };
  return {
    at,
    battery: asNumber(phone.battery),
    signal: asNumber(phone.signal),
    service: flag(phone.service),
    roaming: flag(phone.roam),
    onCall: phone.onCall === true,
    carrier: asString(phone.carrier),
    number: asString(phone.number),
    numberMatches: asBoolean(phone.numberMatches),
  };
}

// ---------------------------------------------------------------------------
// The phone hub's report (bridge/hub/SPEC.md PhoneState). Same defensive rule:
// a hub version can be missing any of it, so every field is nullable.

function parseHubUsb(value: unknown): HubPhoneUsb | null {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    connected: asBoolean(raw.connected),
    name: asString(raw.name),
    productType: asString(raw.productType),
    iosVersion: asString(raw.iosVersion),
    since: asString(raw.since),
  };
}

function parseHubBattery(value: unknown): HubPhoneBattery | null {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    level: asNumber(raw.level),
    charging: asBoolean(raw.charging),
    at: asString(raw.at),
  };
}

function parseHubWda(value: unknown): HubPhoneWda | null {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    state: asString(raw.state),
    since: asString(raw.since),
    lastError: asString(raw.lastError),
    restarts24h: asNumber(raw.restarts24h),
    lastReadyAt: asString(raw.lastReadyAt),
    wdaPort: asNumber(raw.wdaPort),
    mjpegPort: asNumber(raw.mjpegPort),
    transport: asString(raw.transport),
    host: asString(raw.host),
  };
}

function parseHubResign(value: unknown): HubPhoneResign | null {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    lastAt: asString(raw.lastAt),
    lastOk: asBoolean(raw.lastOk),
    lastError: asString(raw.lastError),
    nextAt: asString(raw.nextAt),
    profileExpiresAt: asString(raw.profileExpiresAt),
  };
}

function parseHubBluetooth(value: unknown): HubPhoneBluetooth | null {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    paired: asBoolean(raw.paired),
    connected: asBoolean(raw.connected),
    name: asString(raw.name),
  };
}

function parseHubMap(value: unknown): HubPhoneMap | null {
  const raw = asRecord(value);
  if (!raw) return null;
  return {
    bridgeLoaded: asBoolean(raw.bridgeLoaded),
    bridgeRunning: asBoolean(raw.bridgeRunning),
    pid: asNumber(raw.pid),
    connected: asBoolean(raw.connected),
    connectedSince: asString(raw.connectedSince),
    lastDisconnectAt: asString(raw.lastDisconnectAt),
    lastError: asString(raw.lastError),
    statusAt: asString(raw.statusAt),
  };
}

function parseHubPhone(value: unknown): HubPhoneReport | null {
  const raw = asRecord(value);
  const id = asString(raw?.id);
  if (!raw || !id) return null;
  return {
    id,
    label: asString(raw.label),
    line: asString(raw.line),
    udid: asString(raw.udid),
    btAddress: asString(raw.btAddress),
    signing: asString(raw.signing),
    paused: asBoolean(raw.paused),
    usb: parseHubUsb(raw.usb),
    battery: parseHubBattery(raw.battery),
    wifiIp: asString(raw.wifiIp),
    wda: parseHubWda(raw.wda),
    resign: parseHubResign(raw.resign),
    bluetooth: parseHubBluetooth(raw.bluetooth),
    map: parseHubMap(raw.map),
  };
}

/** A hub's last_report.phones, keyed by phone id. */
function parseHubPhones(lastReport: JsonObject | null): Map<string, HubPhoneReport> {
  const byId = new Map<string, HubPhoneReport>();
  if (!Array.isArray(lastReport?.phones)) return byId;
  for (const item of lastReport.phones) {
    const phone = parseHubPhone(item);
    if (phone) byId.set(phone.id, phone);
  }
  return byId;
}

/** A hub's last_report.alerts (bridge/hub/ lib/alerts.mjs), skipping malformed entries. */
function parseHubAlerts(lastReport: JsonObject | null): HubAlert[] {
  if (!Array.isArray(lastReport?.alerts)) return [];
  const alerts: HubAlert[] = [];
  for (const item of lastReport.alerts) {
    const raw = asRecord(item);
    const key = asString(raw?.key);
    if (!raw || !key) continue;
    alerts.push({
      key,
      phoneId: asString(raw.phoneId),
      title: asString(raw.title) ?? key,
      body: asString(raw.body) ?? "",
      since: asString(raw.since),
    });
  }
  return alerts;
}

// ---------------------------------------------------------------------------

export async function loadOutboxCounts(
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

  const [rows, phoneRows, hubRows, marketRows] = await Promise.all([
    db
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
        breakStartMinute: imessageLines.breakStartMinute,
        breakEndMinute: imessageLines.breakEndMinute,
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
      .orderBy(imessageLines.marketKey, imessageLines.phone),
    // The phones themselves (bridge/hub migration): the hardware registry now
    // lives in the DB, and each row's line_id is what it carries.
    db.select().from(phones).orderBy(phones.sort, phones.id),
    // The hubs' whole reports, read here and parsed defensively below. A hub
    // posts once a minute, so this is a small, steady read.
    db.select().from(phoneHosts).orderBy(phoneHosts.label),
    db.select({ key: markets.key, label: markets.label }).from(markets).orderBy(markets.label),
  ]);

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
      bridge: parseBridge(asRecord(row.lastSeenInfo), lastSeenAt, now),
      bluetooth: parseBluetooth(asRecord(row.lastSeenInfo)),
      phoneSnapshot: parsePhoneSnapshot(asRecord(row.lastSeenInfo)),
      device: null,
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

  // Each hub's report, parsed once and keyed by phone id; a phone's own entry
  // is looked up through its host_id.
  const hubPhonesByHost = new Map<string, Map<string, HubPhoneReport>>();
  const hubs: HubStatus[] = hubRows.map((row) => {
    const report = asRecord(row.lastReport);
    const lastSeenAt = row.lastSeenAt?.toISOString() ?? null;
    const seenAt = row.lastSeenAt?.getTime() ?? Number.NaN;
    hubPhonesByHost.set(row.id, parseHubPhones(report));
    return {
      id: row.id,
      label: row.label,
      dashboardUrl: row.dashboardUrl,
      lastSeenAt,
      online: Number.isFinite(seenAt) && now.getTime() - seenAt < ONLINE_MS,
      version: asString(report?.version),
      alerts: parseHubAlerts(report),
    };
  });
  const hubsById = new Map(hubs.map((hub) => [hub.id, hub]));

  const lineById = new Map(lines.map((line) => [line.id, line]));

  const phoneDevices: PhoneDevice[] = phoneRows.map((row) => {
    const line = row.lineId ? lineById.get(row.lineId) ?? null : null;
    // By id, else by udid: a phone adopted on /server has a random id while
    // the hub config names it (e.g. "iphone-6s-plus").
    const hostPhones = row.hostId ? hubPhonesByHost.get(row.hostId) : undefined;
    const hub =
      hostPhones?.get(row.id) ??
      (row.udid ? [...(hostPhones?.values() ?? [])].find((p) => p.udid === row.udid) : undefined) ??
      null;
    const phoneHost = row.hostId ? hubsById.get(row.hostId) ?? null : null;
    // The phone's USB serial as the bridge Mac lists it (dashes optional);
    // only phones plugged into that Mac appear.
    const udid = row.udid;
    const usb =
      host && udid
        ? host.usbIphones.find((device) => device.serial != null && sameUsbSerial(udid, device.serial))
        : undefined;
    const peer = tailnet.find(
      (p) => (row.tailscaleName != null && p.name === row.tailscaleName) || (row.tailscaleIp != null && p.ips.includes(row.tailscaleIp))
    );
    return {
      id: row.id,
      label: row.label,
      btAddress: row.btAddress,
      tailscaleName: row.tailscaleName ?? row.id,
      tailscaleIp: row.tailscaleIp,
      // The line is the number; a personal phone shows it as "Personal".
      numbers: line
        ? [
            {
              label: row.personal ? "Personal" : (line.label ?? line.marketLabel ?? "Line"),
              phone: line.phone,
              appleId: line.appleId,
            },
          ]
        : [],
      tailscaleOnline: peer ? peer.online : null,
      tailscaleLastSeenAt: peer?.lastSeenAt ?? null,
      tailscaleOs: peer?.os ?? null,
      // The hub reports the phone's own USB link; without one fall back to a
      // match in the bridge Mac's list. null = no report, so USB is unknown.
      usbConnected: hub?.usb?.connected ?? (host ? usb != null : null),
      usbName: usb?.name ?? hub?.usb?.name ?? null,
      usbSerial: usb?.serial ?? udid,
      // The hub's single-phone WebDriverAgent page (live screen, tap/swipe/type), keyed by the hub's id.
      controlUrl: phoneHost?.dashboardUrl
        ? `${phoneHost.dashboardUrl.replace(/\/+$/, "")}/p/${encodeURIComponent(hub?.id ?? row.id)}/`
        : null,
      marketKey: line?.marketKey ?? null,
      marketLabel: line?.marketLabel ?? null,
      lineId: row.lineId,
      personal: row.personal,
      hub,
    };
  });

  // Each line gets the phone assigned to it (phones.line_id); phones with no
  // line are listed apart.
  const deviceByLineId = new Map<string, PhoneDevice>();
  for (const device of phoneDevices) {
    if (device.lineId) deviceByLineId.set(device.lineId, device);
  }
  for (const line of lines) line.device = deviceByLineId.get(line.id) ?? null;
  const otherPhones = phoneDevices.filter((device) => device.lineId == null);

  const macs: MacServer[] = MAC_REGISTRY.map((entry) => {
    const isSelf = host?.tailscale?.selfName === entry.tailscaleName;
    const peer = tailnet.find((p) => p.name === entry.tailscaleName || p.ips.includes(entry.tailscaleIp));
    const linePhones = lines
      .filter((line) => entry.hostname != null && line.bridge.host?.hostname === entry.hostname)
      .map((line) => line.phone);
    return {
      id: entry.id,
      label: entry.label,
      tailscaleName: entry.tailscaleName,
      tailscaleIp: entry.tailscaleIp,
      role: entry.role,
      linePhones,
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
    otherPhones,
    macs,
    tailnet,
    hubs,
    lineOptions: lines.map((line) => ({
      id: line.id,
      phone: line.phone,
      label: line.label ?? line.marketLabel ?? null,
      marketKey: line.marketKey,
    })),
    marketOptions: marketRows,
  };
}
