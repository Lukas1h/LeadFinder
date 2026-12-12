"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Laptop, Monitor, MonitorSmartphone, Smartphone, Users, Wifi } from "lucide-react";
import type { HostInfo, LineStatus, MacServer, PhoneDevice, ServerStatus } from "@/lib/serverStatus/data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * The Server page: one glance at the MacBook, every bridge user (the iMessage
 * accounts the bridge on the Mac sends from), every iPhone that should be
 * plugged into it, and the tailnet. Everything here is read-only telemetry —
 * the numbers arrive from the Mac bridge's status reports.
 */

const MINUTE_MS = 60_000;
/** A bridge that last checked in under 3 minutes ago is live. */
const HEARTBEAT_ONLINE_MIN = 3;
/** Between 3 and 15 minutes it is stale; after that it is offline. */
const HEARTBEAT_STALE_MIN = 15;
/** Refetch the server component (fresh telemetry) this often. */
const REFRESH_MS = 30_000;
/** Tick the clock this often so "3m ago" ages live. */
const CLOCK_MS = 5_000;

/** 0 = Sunday, matching imessage_lines.send_days (lib/autoOutreach/pacing.ts). */
const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type Tone = "online" | "stale" | "offline" | "unknown";

const TONE_LABEL: Record<Tone, string> = {
  online: "online",
  stale: "stale",
  offline: "offline",
  unknown: "unknown",
};

const DOT_CLASS: Record<Tone, string> = {
  online: "bg-emerald-500",
  stale: "bg-amber-500",
  offline: "bg-red-500",
  unknown: "bg-muted-foreground/40",
};

export function ServerDashboard({ status }: { status: ServerStatus }) {
  const router = useRouter();
  // The first render (server and hydration) uses the fetch time, so both sides
  // agree; the effect then switches to the real clock and keeps it ticking.
  const generatedMs = Date.parse(status.generatedAt);
  const [now, setNow] = useState(generatedMs);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, CLOCK_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const id = setInterval(() => router.refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [router]);

  const nowMs = Number.isFinite(now) ? now : 0;

  const totalLines = status.lines.length;
  const healthyLines = status.lines.filter((l) => heartbeatTone(l.lastSeenAt, nowMs) === "online").length;
  // Each stale bridge, paused line, failed account, or unreadable chat.db counts once.
  const problems = status.lines.reduce(
    (n, l) =>
      n +
      (heartbeatTone(l.lastSeenAt, nowMs) === "online" ? 0 : 1) +
      (l.pausedReason ? 1 : 0) +
      (l.bridge.accountOk === false ? 1 : 0) +
      (l.bridge.chatDbReadable === false ? 1 : 0),
    0,
  );
  const allGood = totalLines > 0 && problems === 0;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Server</h1>
          <p className="text-xs text-muted-foreground">
            Generated {fmtRelative(status.generatedAt, nowMs)} · {fmtAbsolute(status.generatedAt)} · refreshes every
            30s
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="secondary"
            className={cn(
              totalLines === 0
                ? "bg-muted text-muted-foreground"
                : allGood
                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "bg-amber-500/10 text-amber-700 dark:text-amber-300",
            )}
          >
            {totalLines > 0 ? `${healthyLines}/${totalLines} bridges healthy` : "No bridges yet"}
          </Badge>
          {problems > 0 && (
            <Badge variant="destructive">
              {problems} problem{problems === 1 ? "" : "s"}
            </Badge>
          )}
        </div>
      </header>

      <Section title="Mac servers" hint={`${status.macs.length} ${status.macs.length === 1 ? "Mac" : "Macs"}`}>
        <div className="grid gap-4 md:grid-cols-2">
          {status.macs.map((mac) => (
            <MacCard key={mac.id} mac={mac} now={nowMs} />
          ))}
        </div>
      </Section>

      <HostCard host={status.host} now={nowMs} />

      <Section title="Bridge users" hint={`${totalLines} ${totalLines === 1 ? "line" : "lines"}`}>
        {totalLines === 0 ? (
          <Card className="p-4">
            <p className="text-sm text-muted-foreground">No bridge users reported yet.</p>
          </Card>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {status.lines.map((line) => (
              <BridgeCard key={line.id} line={line} now={nowMs} />
            ))}
          </div>
        )}
      </Section>

      <Section title="iPhones" hint={`${status.phones.length} ${status.phones.length === 1 ? "device" : "devices"}`}>
        {status.phones.length === 0 ? (
          <Card className="p-4">
            <p className="text-sm text-muted-foreground">No iPhones reported by the Mac yet.</p>
          </Card>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {status.phones.map((device) => (
              <PhoneCard key={device.id} device={device} now={nowMs} />
            ))}
          </div>
        )}
      </Section>

      <Section title="Tailnet" hint={`${status.tailnet.length} ${status.tailnet.length === 1 ? "peer" : "peers"}`}>
        <TailnetTable peers={status.tailnet} now={nowMs} />
      </Section>
    </div>
  );
}

/* ------------------------------------------------------------------ host */

function HostCard({ host, now }: { host: ServerStatus["host"]; now: number }) {
  if (!host) {
    return (
      <Card className="p-4 gap-2">
        <div className="flex items-center gap-2">
          <Laptop className="size-4 text-muted-foreground" />
          <span className="font-medium text-foreground">MacBook</span>
        </div>
        <p className="text-sm text-muted-foreground">
          No host telemetry yet — the Mac bridge reports this after it&apos;s updated to v1.4.0. Bridge heartbeat
          times below still work.
        </p>
      </Card>
    );
  }

  const disk = pickDisk(host.disks);
  const memUsed = Math.max(0, host.memTotalBytes - host.memFreeBytes);
  const memPct = host.memTotalBytes > 0 ? (memUsed / host.memTotalBytes) * 100 : 0;
  const diskUsed = disk ? Math.max(0, disk.totalBytes - disk.freeBytes) : 0;
  const diskPct = disk && disk.totalBytes > 0 ? (diskUsed / disk.totalBytes) * 100 : 0;
  const loads: [string, number][] = [
    ["1m", host.loadavg[0]],
    ["5m", host.loadavg[1]],
    ["15m", host.loadavg[2]],
  ];
  // No core count in the payload, so the bars are relative to the busiest
  // average (and to 1.0, so an idle Mac doesn't look full).
  const loadRef = Math.max(1, ...host.loadavg);

  return (
    <Card className="p-4 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Laptop className="size-4 text-muted-foreground" />
          <span className="font-medium text-foreground">MacBook · {host.hostname}</span>
        </div>
        <span className="text-xs text-muted-foreground" title={fmtAbsolute(host.collectedAt)}>
          reported {fmtRelative(host.reportedAt ?? host.collectedAt, now)}
        </span>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Uptime</p>
          <p className="text-sm font-medium tabular-nums text-foreground">{fmtDurationSec(host.uptimeSec)}</p>
        </div>

        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Load average</p>
          <div className="flex flex-col gap-1">
            {loads.map(([label, value]) => (
              <div key={label} className="flex items-center gap-2">
                <span className="w-6 text-[10px] uppercase tracking-wide text-muted-foreground">{label}</span>
                <Bar pct={(value / loadRef) * 100} className="h-1 flex-1" />
                <span className="w-10 text-right text-[11px] tabular-nums text-foreground">
                  {Number.isFinite(value) ? value.toFixed(2) : "—"}
                </span>
              </div>
            ))}
          </div>
        </div>

        <Gauge
          label="Memory"
          pct={memPct}
          detail={`${fmtBytes(memUsed)} of ${fmtBytes(host.memTotalBytes)} used`}
        />

        <Gauge
          label={disk ? `Disk ${disk.mount}` : "Disk"}
          pct={diskPct}
          detail={disk ? `${fmtBytes(diskUsed)} of ${fmtBytes(disk.totalBytes)} used` : "not reported"}
        />
      </div>

      <div className="flex flex-col gap-2 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-5">
        <span className="flex flex-wrap items-center gap-1.5">
          <Users className="size-3.5 text-muted-foreground" />
          <span className="text-muted-foreground">Logged in</span>
          {host.loggedInUsers.length > 0 ? (
            host.loggedInUsers.map((user) => <Chip key={user}>{user}</Chip>)
          ) : (
            <span className="text-muted-foreground">no one</span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          <Wifi className="size-3.5 text-muted-foreground" />
          <span className="text-muted-foreground">Tailscale</span>
          {host.tailscale ? (
            <>
              <span className="font-medium text-foreground">{host.tailscale.selfName ?? "—"}</span>
              {host.tailscale.selfIp && (
                <span className="tabular-nums text-muted-foreground">{host.tailscale.selfIp}</span>
              )}
            </>
          ) : (
            <span className="text-muted-foreground">not reported</span>
          )}
        </span>
      </div>
    </Card>
  );
}

/** The data volume if macOS reports it, else the biggest disk. */
function pickDisk(disks: HostInfo["disks"]): HostInfo["disks"][number] | null {
  if (disks.length === 0) return null;
  const data = disks.find((d) => d.mount === "/System/Volumes/Data");
  if (data) return data;
  return disks.reduce((biggest, d) => (d.totalBytes > biggest.totalBytes ? d : biggest));
}

/* --------------------------------------------------------------- bridges */

function BridgeCard({ line, now }: { line: LineStatus; now: number }) {
  const tone = heartbeatTone(line.lastSeenAt, now);
  const aliasCount = line.bridge.aliasCount ?? line.bridge.aliases.length;

  return (
    <Card className="p-4 gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-medium text-foreground">{line.macUser ?? line.deviceLabel ?? line.phone}</p>
          <p className="truncate text-xs text-muted-foreground">
            {line.phone}
            {line.marketLabel && ` · ${line.marketLabel}`}
          </p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Dot tone={tone} />
          {line.lastSeenAt ? TONE_LABEL[tone] : "never"}
        </span>
      </div>

      {line.pausedReason && (
        <div className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{line.pausedReason}</span>
        </div>
      )}

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
        <Row label="Heartbeat" title={line.lastSeenAt ? fmtAbsolute(line.lastSeenAt) : undefined}>
          {fmtRelative(line.lastSeenAt, now)}
        </Row>
        <Row label="Bridge version">{line.bridge.version ?? "—"}</Row>
        <Row label="Node">{line.bridge.node ?? "—"}</Row>
        <Row label="Account">
          <Ok value={line.bridge.accountOk} yes="OK" no="Failed" />
        </Row>
        <Row
          label="Aliases"
          title={line.bridge.aliases.length > 0 ? line.bridge.aliases.join(", ") : undefined}
        >
          {aliasCount}
          {line.bridge.aliases.length > 0 && (
            <span className="text-muted-foreground"> · {line.bridge.aliases.slice(0, 2).join(", ")}
              {line.bridge.aliases.length > 2 ? ` +${line.bridge.aliases.length - 2}` : ""}
            </span>
          )}
        </Row>
        <Row label="chat.db" title="Whether the bridge can read Messages' database">
          <Ok value={line.bridge.chatDbReadable} yes="Readable" no="Not readable" />
        </Row>
        <Row label="Max ROWID">
          {line.bridge.maxRowId != null ? line.bridge.maxRowId.toLocaleString("en-US") : "—"}
        </Row>
        <Row label="Apple ID">{line.appleId ?? "—"}</Row>
        <Row label="Auto-send">
          <Badge
            variant="secondary"
            className={cn(
              line.autoSend
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "bg-muted text-muted-foreground",
            )}
          >
            {line.autoSend ? "On" : "Off"}
          </Badge>
        </Row>
        <Row
          label="Window"
          ddClassName="whitespace-normal"
          title={`${fmtMinuteOfDay(line.sendStartMinute)}–${fmtMinuteOfDay(line.sendEndMinute)} ${line.timeZone}`}
        >
          {daysLabel(line.sendDays)} · {fmtMinuteOfDay(line.sendStartMinute)}–{fmtMinuteOfDay(line.sendEndMinute)}{" "}
          <span className="text-muted-foreground">{line.timeZone}</span>
        </Row>
        <Row label="Gaps" title="Minimum and maximum wait between texts">
          {fmtDurationSec(line.minGapSeconds)}–{fmtDurationSec(line.maxGapSeconds)}
        </Row>
        <Row label="Cap" title="Today's effective cap / the configured daily cap">
          {line.effectiveCapNow} / {line.dailyCap}
        </Row>
        <Row label="Sent today / 7d">
          {line.sentToday} / {line.sent7d}
        </Row>
        <Row label="Failed 7d">
          <span
            className={cn(
              line.failed7d > 0 ? "font-medium text-red-600 dark:text-red-400" : "text-muted-foreground",
            )}
          >
            {line.failed7d}
          </span>
        </Row>
        <Row label="Pending">{line.pendingCount}</Row>
        <Row label="Queue" title="Queued texts · how old the queue snapshot is">
          {line.queueLen} <span className="text-muted-foreground">· snapshot {fmtRelative(line.queueAt, now)}</span>
        </Row>
        <Row label="Next send">{fmtNextSend(line.nextSendAt, now)}</Row>
      </dl>
    </Card>
  );
}

/* ------------------------------------------------------------------ macs */

function MacCard({ mac, now }: { mac: MacServer; now: number }) {
  const tone: Tone = mac.tailscaleOnline === true ? "online" : mac.tailscaleOnline === false ? "offline" : "unknown";
  const Icon = mac.id.includes("imac") ? Monitor : Laptop;
  return (
    <Card className="p-4 gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">{mac.label}</p>
            <p className="truncate text-xs text-muted-foreground">
              {mac.tailscaleName} · {mac.tailscaleIp}
            </p>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Dot tone={tone} />
          {TONE_LABEL[tone]}
        </span>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
        <Row label="Last seen" title={mac.tailscaleLastSeenAt ? fmtAbsolute(mac.tailscaleLastSeenAt) : undefined}>
          {mac.tailscaleLastSeenAt ? fmtRelative(mac.tailscaleLastSeenAt, now) : "unknown"}
        </Row>
        <Row label="Runs" ddClassName="whitespace-normal">
          {mac.role}
        </Row>
        <Row label="Bridge users">{mac.bridgeUsers.length > 0 ? mac.bridgeUsers.join(", ") : "none"}</Row>
      </dl>
    </Card>
  );
}

/* ---------------------------------------------------------------- phones */

function PhoneCard({ device, now }: { device: PhoneDevice; now: number }) {
  const tone: Tone =
    device.tailscaleOnline === true ? "online" : device.tailscaleOnline === false ? "offline" : "unknown";

  const serialLast4 = device.usbSerial ? device.usbSerial.slice(-4) : null;
  const usbConnected = device.usbConnected === true;
  const usbText = usbConnected
    ? `Connected to MacBook${device.usbName ? ` (${device.usbName}${serialLast4 ? `, serial …${serialLast4}` : ""})` : ""}`
    : device.usbConnected === false
      ? "Not connected to MacBook"
      : "Unknown";
  const usbTone: Tone = usbConnected ? "online" : device.usbConnected === false ? "offline" : "unknown";

  return (
    <Card className="p-4 gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Smartphone className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">{device.label}</p>
            <p className="truncate text-xs text-muted-foreground">
              {device.tailscaleName}
              {device.tailscaleIp && ` · ${device.tailscaleIp}`}
            </p>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Dot tone={tone} />
          {TONE_LABEL[tone]}
        </span>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
        <Row label="Last seen" title={device.tailscaleLastSeenAt ? fmtAbsolute(device.tailscaleLastSeenAt) : undefined}>
          {device.tailscaleLastSeenAt ? fmtRelative(device.tailscaleLastSeenAt, now) : "unknown"}
        </Row>
        <Row label="OS">{device.tailscaleOs ?? "unknown"}</Row>
        <Row label="USB" ddClassName="whitespace-normal">
          <span
            className={cn(
              usbTone === "online"
                ? "font-medium text-emerald-600 dark:text-emerald-400"
                : "text-muted-foreground",
            )}
          >
            {usbText}
          </span>
        </Row>
      </dl>

      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium text-foreground">Assigned numbers</p>
        {device.numbers.length === 0 ? (
          <p className="text-xs text-muted-foreground">None assigned.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-xs">
            {device.numbers.map((number, i) => (
              <li key={`${number.label}-${i}`} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-foreground">{number.label}</span>
                <span className="tabular-nums text-foreground">{number.phone ?? number.note ?? "—"}</span>
                {number.phone && number.note && (
                  <span className="text-muted-foreground">{number.note}</span>
                )}
                {number.appleId && <span className="truncate text-muted-foreground">{number.appleId}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>

      {device.controlUrl && (
        <Button asChild variant="outline" size="sm" className="self-start">
          {/* Tailnet-only URL: opens on devices signed into Tailscale. */}
          <a href={device.controlUrl} target="_blank" rel="noreferrer">
            <MonitorSmartphone />
            Control phone
          </a>
        </Button>
      )}
    </Card>
  );
}

/* --------------------------------------------------------------- tailnet */

function TailnetTable({ peers, now }: { peers: ServerStatus["tailnet"]; now: number }) {
  if (peers.length === 0) {
    return (
      <Card className="p-4">
        <p className="text-sm text-muted-foreground">No Tailscale data reported by the Mac yet.</p>
      </Card>
    );
  }

  return (
    <Card className="p-0 gap-0 overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b">
            <th className="px-4 py-2 text-left font-medium">Device</th>
            <th className="px-2 py-2 text-left font-medium">IP</th>
            <th className="px-2 py-2 text-left font-medium">OS</th>
            <th className="px-2 py-2 text-left font-medium">Status</th>
            <th className="px-4 py-2 text-right font-medium">Last seen</th>
          </tr>
        </thead>
        <tbody>
          {peers.map((peer) => (
            <tr key={peer.name} className="border-b last:border-0">
              <td className="px-4 py-2 font-medium text-foreground">{peer.name}</td>
              <td className="px-2 py-2 text-xs tabular-nums text-muted-foreground">
                {peer.ips.length > 0 ? peer.ips.join(", ") : "—"}
              </td>
              <td className="px-2 py-2 text-xs text-muted-foreground">{peer.os ?? "—"}</td>
              <td className="px-2 py-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Dot tone={peer.online ? "online" : "offline"} />
                  {peer.online ? "online" : "offline"}
                </span>
              </td>
              <td className="px-4 py-2 text-right text-xs text-muted-foreground">
                {peer.lastSeenAt ? (
                  <>
                    {fmtAbsolute(peer.lastSeenAt)} <span className="opacity-70">· {fmtRelative(peer.lastSeenAt, now)}</span>
                  </>
                ) : (
                  "never"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/* ------------------------------------------------------------ small bits */

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2">
        <h2 className="text-sm font-medium text-foreground">{title}</h2>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function Row({
  label,
  title,
  ddClassName,
  children,
}: {
  label: string;
  title?: string;
  ddClassName?: string;
  children: ReactNode;
}) {
  return (
    <>
      <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 truncate text-right tabular-nums text-foreground", ddClassName)} title={title}>
        {children}
      </dd>
    </>
  );
}

function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", DOT_CLASS[tone], className)} />;
}

function Bar({
  pct,
  tone = "normal",
  className,
}: {
  pct: number;
  tone?: "normal" | "warn" | "bad";
  className?: string;
}) {
  const width = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}>
      <div
        className={cn(
          "h-full rounded-full",
          tone === "bad" ? "bg-red-500" : tone === "warn" ? "bg-amber-500" : "bg-foreground",
        )}
        style={{ width: `${width}%` }}
      />
    </div>
  );
}

/** A labelled percentage bar with its used/of detail underneath. */
function Gauge({ label, pct, detail }: { label: string; pct: number; detail: string }) {
  const safe = Number.isFinite(pct) ? pct : 0;
  return (
    <div className="flex flex-col gap-1">
      <p className="truncate text-xs text-muted-foreground" title={label}>
        {label}
      </p>
      <p className="text-sm font-medium tabular-nums text-foreground">{Math.round(safe)}%</p>
      <Bar pct={safe} tone={safe >= 95 ? "bad" : safe >= 85 ? "warn" : "normal"} />
      <p className="truncate text-[11px] text-muted-foreground" title={detail}>
        {detail}
      </p>
    </div>
  );
}

function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-foreground">
      {children}
    </span>
  );
}

/** Tri-state OK: green when true, red when false, "unknown" when null. */
function Ok({ value, yes, no }: { value: boolean | null; yes: string; no: string }) {
  if (value == null) return <span className="text-muted-foreground">unknown</span>;
  return (
    <span className={cn("font-medium", value ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400")}>
      {value ? yes : no}
    </span>
  );
}

/* ------------------------------------------------------------ formatting */

/** "just now" / "12m ago" / "in 4m" / "3h ago" / "2d ago"; "never" for null. */
function fmtRelative(iso: string | null, now: number): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  const diff = t - now; // positive = in the future
  const s = Math.abs(diff) / 1000;
  const wrap = (v: string) => (diff >= 0 ? `in ${v}` : `${v} ago`);

  if (s < 45) return diff >= 0 ? "in a moment" : "just now";
  const m = Math.round(s / 60);
  if (m < 60) return wrap(`${m}m`);
  const h = Math.floor(s / 3600);
  if (h < 24) {
    const rem = Math.round((s % 3600) / 60);
    return wrap(rem > 0 ? `${h}h ${rem}m` : `${h}h`);
  }
  return wrap(`${Math.floor(s / 86_400)}d`);
}

/** "Thu, Dec 10, 6:22 PM" — absolute, for tooltips and the tailnet table. */
function fmtAbsolute(iso: string | null): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  return new Date(t).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "in 4m", or "due now" once it is within a minute of now. */
function fmtNextSend(iso: string | null, now: number): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  if (t - now <= MINUTE_MS) return "due now";
  return fmtRelative(iso, now);
}

/** 300_000 → "3d 11h"; 5_400 → "1h 30m"; 45 → "45s". */
function fmtDurationSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  const s = Math.floor(sec);
  if (s < 60) return `${s}s`;
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** 31_831_092_224 → "29.6 GB". */
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? Math.round(value) : value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** 555 → "09:15"; wraps at midnight. */
function fmtMinuteOfDay(minutes: number): string {
  if (!Number.isFinite(minutes)) return "--:--";
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(m / 60)).padStart(2, "0");
  const mm = String(m % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** [1,2,3,4,5] → "Mon, Tue, Wed, Thu, Fri"; all seven → "every day". */
function daysLabel(days: number[]): string {
  const unique = [...new Set(days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
  if (unique.length === 0) return "no days";
  if (unique.length === 7) return "every day";
  return unique.map((d) => DAY_LABELS[d]).join(", ");
}

/** How a bridge's heartbeat reads right now. */
function heartbeatTone(iso: string | null, now: number): Tone {
  if (!iso) return "offline";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "offline";
  const ageMin = (now - t) / MINUTE_MS;
  if (ageMin < HEARTBEAT_ONLINE_MIN) return "online";
  if (ageMin < HEARTBEAT_STALE_MIN) return "stale";
  return "offline";
}
