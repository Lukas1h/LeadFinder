"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Bluetooth,
  BluetoothOff,
  CheckCircle2,
  Laptop,
  Monitor,
  MonitorSmartphone,
  Send,
  Smartphone,
  Users,
  Wifi,
} from "lucide-react";
import type {
  BluetoothLink,
  LineStatus,
  MacServer,
  PhoneDevice,
  PhoneSnapshot,
  ServerStatus,
  TailscalePeer,
} from "@/lib/serverStatus/data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { fmtAbsolute, fmtPhone, fmtRelative } from "./format";
import { CheckDeliveryButton, HubCard, HubPhoneStatus, PhoneAssignment } from "./PhoneHub";

/**
 * The Server page, organised around the phones: one Mac (macbook-server) runs
 * one bridge per line under the macOS user `phonectl`, and each line's iPhone
 * is driven over Bluetooth (MAP). Each phone card shows its Bluetooth link, what
 * the phone itself reports, and the line's sending state. Read-only telemetry.
 */

const MINUTE_MS = 60_000;
/** A heartbeat under 3 minutes old is live. */
const HEARTBEAT_ONLINE_MIN = 3;
/** Between 3 and 15 minutes it is stale; after that it is offline. */
const HEARTBEAT_STALE_MIN = 15;
/** Refetch the server component (fresh telemetry) this often. */
const REFRESH_MS = 30_000;
/** Tick the clock this often so "3m ago" ages live. */
const CLOCK_MS = 5_000;
/** How many link events the timeline shows. */
const TIMELINE_EVENTS = 12;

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

const GOOD_BADGE = "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
const WARN_BADGE = "bg-amber-500/10 text-amber-700 dark:text-amber-300";
const MUTED_BADGE = "bg-muted text-muted-foreground";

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

  const lines = status.lines;
  const btConnected = lines.filter((l) => l.bluetooth?.connected === true).length;
  const paused = lines.filter((l) => l.pausedReason);
  const macTone = status.host ? heartbeatTone(status.host.reportedAt, nowMs) : "unknown";

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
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
            className={cn("gap-1.5", macTone === "online" ? GOOD_BADGE : macTone === "stale" ? WARN_BADGE : status.host ? "bg-red-500/10 text-red-700 dark:text-red-300" : MUTED_BADGE)}
          >
            <Dot tone={macTone} />
            {status.host
              ? `Mac ${TONE_LABEL[macTone]} · reported ${fmtRelative(status.host.reportedAt, nowMs)}`
              : "Mac not reporting"}
          </Badge>
          <Badge
            variant="secondary"
            className={cn("gap-1.5", lines.length === 0 ? MUTED_BADGE : btConnected === lines.length ? GOOD_BADGE : WARN_BADGE)}
          >
            <Bluetooth className="size-3" />
            {lines.length > 0
              ? `${btConnected} of ${lines.length} phone${lines.length === 1 ? "" : "s"} connected over Bluetooth`
              : "No lines yet"}
          </Badge>
          {paused.length > 0 && (
            <Badge variant="secondary" className={WARN_BADGE}>
              {paused.length} line{paused.length === 1 ? "" : "s"} paused
            </Badge>
          )}
        </div>
      </header>

      <Section title="Phones" hint={`${lines.length} ${lines.length === 1 ? "line" : "lines"}`}>
        {lines.length === 0 ? (
          <Card className="p-4">
            <p className="text-sm text-muted-foreground">No lines reported yet.</p>
          </Card>
        ) : (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              {lines.map((line) => (
                <LineCard key={line.id} line={line} now={nowMs} status={status} />
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Battery and signal are 0–5 bars as the iPhone reports them over Bluetooth; charging state isn&apos;t
              available that way.
            </p>
          </>
        )}
      </Section>

      <Section title="Mac" hint={`${status.macs.length} ${status.macs.length === 1 ? "Mac" : "Macs"} on the tailnet`}>
        <HostCard host={status.host} now={nowMs} />
        {status.macs.length > 0 && (
          <div className="grid gap-3 md:grid-cols-2">
            {status.macs.map((mac) => (
              <MacRow key={mac.id} mac={mac} now={nowMs} />
            ))}
          </div>
        )}
      </Section>

      {status.hubs.length > 0 && (
        <Section title="Phone hub" hint={`${status.hubs.length} ${status.hubs.length === 1 ? "hub" : "hubs"}`}>
          <div className="grid gap-3 md:grid-cols-2">
            {status.hubs.map((hub) => (
              <HubCard key={hub.id} hub={hub} now={nowMs} />
            ))}
          </div>
        </Section>
      )}

      {status.otherPhones.length > 0 && (
        <Section title="Other phones" hint={`${status.otherPhones.length}`}>
          <Card className="p-0 gap-0">
            {status.otherPhones.map((device) => (
              <OtherPhoneRow key={device.id} device={device} now={nowMs} status={status} />
            ))}
          </Card>
        </Section>
      )}

      <TailnetSection peers={status.tailnet} now={nowMs} />
    </div>
  );
}

/* ---------------------------------------------------------------- phones */

function LineCard({ line, now, status }: { line: LineStatus; now: number; status: ServerStatus }) {
  const device = line.device;
  const bridgeTone = heartbeatTone(line.lastSeenAt, now);

  return (
    <Card className="p-4 gap-4">
      {/* Title */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <Smartphone className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            {/* The line's name first, then the iPhone carrying it. */}
            <p className="truncate font-medium text-foreground">
              Hahn Media {line.label ?? line.marketLabel ?? fmtPhone(line.phone)}
              <span className="font-normal text-muted-foreground">
                {" · "}
                {device?.label ?? line.deviceLabel ?? "Unknown iPhone"}
              </span>
            </p>
            <p className="truncate text-xs text-muted-foreground">
              <span className="tabular-nums text-foreground">{fmtPhone(line.phone)}</span>
              {line.marketLabel && ` · ${line.marketLabel}`}
            </p>
          </div>
        </div>
        <span
          className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground"
          title={`Bridge heartbeat ${line.lastSeenAt ? fmtAbsolute(line.lastSeenAt) : "never"}`}
        >
          <Dot tone={bridgeTone} />
          bridge {fmtRelative(line.lastSeenAt, now)}
          {line.bridge.version && <span className="opacity-70">· v{line.bridge.version.replace(/^v/, "")}</span>}
        </span>
      </div>

      <BluetoothStatus bt={line.bluetooth} now={now} />

      <PhoneReadout snap={line.phoneSnapshot} phone={line.phone} now={now} />

      {line.bluetooth && <LinkStability bt={line.bluetooth} now={now} />}

      <SendingBlock line={line} now={now} />

      {device?.hub && <HubPhoneStatus hub={device.hub} now={now} />}

      {device && !device.personal && (
        <PhoneAssignment
          device={device}
          sendingLine
          lineOptions={status.lineOptions}
          marketOptions={status.marketOptions}
        />
      )}

      {/* Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          <span>
            BT <span className="font-mono">{device?.btAddress ?? line.bluetooth?.address ?? "—"}</span>
          </span>
          <span>USB {device?.usbConnected == null ? "unknown" : device.usbConnected ? "connected" : "no"}</span>
          {device && <TailscaleInline device={device} />}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CheckDeliveryButton lineId={line.id} label={line.label ?? fmtPhone(line.phone)} />
          {device?.controlUrl && <ControlButton url={device.controlUrl} />}
        </div>
      </div>
    </Card>
  );
}

function BluetoothStatus({ bt, now }: { bt: BluetoothLink | null; now: number }) {
  if (!bt) {
    return (
      <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2.5 text-sm text-muted-foreground">
        <BluetoothOff className="size-4 shrink-0" />
        Old bridge — not on Bluetooth
      </div>
    );
  }
  if (bt.connected === true) {
    return (
      <div className="flex items-center gap-2 rounded-lg bg-emerald-500/10 px-3 py-2.5 text-sm font-medium text-emerald-700 dark:text-emerald-300">
        <Bluetooth className="size-4 shrink-0" />
        <span title={bt.connectedSince ? fmtAbsolute(bt.connectedSince) : undefined}>
          Connected{bt.connectedSince && ` · since ${fmtRelative(bt.connectedSince, now)}`}
        </span>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg px-3 py-2.5 text-sm",
        bt.connected === false ? "bg-red-500/10 text-red-700 dark:text-red-300" : "bg-muted text-muted-foreground",
      )}
    >
      <BluetoothOff className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p className="font-medium">
          {bt.connected === false ? "Disconnected" : "Bluetooth state unknown"}
          {bt.lastDisconnectAt && (
            <span className="font-normal opacity-80"> · {fmtRelative(bt.lastDisconnectAt, now)}</span>
          )}
        </p>
        {bt.lastDisconnectError && <p className="break-words text-xs opacity-90">{bt.lastDisconnectError}</p>}
      </div>
    </div>
  );
}

function PhoneReadout({ snap, phone, now }: { snap: PhoneSnapshot | null; phone: string; now: number }) {
  if (!snap) {
    return <p className="text-xs text-muted-foreground">No phone reading yet.</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
        <span className="inline-flex items-center gap-2" title="Charging state isn't available over Bluetooth">
          <span className="text-muted-foreground">Battery</span>
          <BatteryBar value={snap.battery} />
          <span className="tabular-nums text-foreground">{snap.battery != null ? `${snap.battery}/5` : "—"}</span>
        </span>
        <span className="inline-flex items-center gap-2">
          <span className="text-muted-foreground">Signal</span>
          <SignalBars value={snap.service === false ? 0 : snap.signal} />
          <span className="tabular-nums text-foreground">{snap.signal != null ? `${snap.signal}/5` : "—"}</span>
        </span>
        {snap.carrier && <span className="text-foreground">{snap.carrier}</span>}
        {snap.service === false && <Badge variant="destructive">No service</Badge>}
        {snap.roaming === true && (
          <Badge variant="secondary" className={WARN_BADGE}>
            Roaming
          </Badge>
        )}
        {snap.onCall && (
          <Badge variant="secondary" className="bg-sky-500/10 text-sky-700 dark:text-sky-300">
            On a call
          </Badge>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        {snap.numberMatches === true ? (
          <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-300">
            <CheckCircle2 className="size-3.5" />
            Reports {fmtPhone(snap.number ?? phone)}
          </span>
        ) : snap.numberMatches === false ? (
          <span className="inline-flex items-center gap-1.5 font-medium text-red-600 dark:text-red-400">
            <AlertTriangle className="size-3.5" />
            Reports {snap.number ? fmtPhone(snap.number) : "no number"} — not this line ({fmtPhone(phone)})
          </span>
        ) : (
          <span className="text-muted-foreground">
            Number {snap.number ? fmtPhone(snap.number) : "not reported"}
          </span>
        )}
        <span className="text-muted-foreground" title={fmtAbsolute(snap.at)}>
          read {fmtRelative(snap.at, now)}
        </span>
      </div>
    </div>
  );
}

function LinkStability({ bt, now }: { bt: BluetoothLink; now: number }) {
  const events = bt.events.slice(-TIMELINE_EVENTS);
  const drops = bt.disconnects24h;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span
          className={cn(
            drops == null ? "text-muted-foreground" : drops > 0 ? "font-medium text-amber-700 dark:text-amber-300" : "text-foreground",
          )}
        >
          {drops == null ? "Drops unknown" : `${drops} drop${drops === 1 ? "" : "s"} in 24h`}
        </span>
        <span className="text-muted-foreground" title={bt.lastDisconnectAt ? fmtAbsolute(bt.lastDisconnectAt) : undefined}>
          last drop {fmtRelative(bt.lastDisconnectAt, now)}
          {bt.bridgeStartedAt && <> · bridge up {fmtRelative(bt.bridgeStartedAt, now).replace(/ ago$/, "")}</>}
        </span>
      </div>
      {events.length > 0 && (
        <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
          {events.map((e, i) => (
            <span
              key={`${e.at}-${i}`}
              className="flex shrink-0 flex-col items-center gap-0.5"
              title={`${e.connected ? "Connected" : "Disconnected"} · ${fmtAbsolute(e.at)}${e.error ? ` · ${e.error}` : ""}`}
            >
              <span
                aria-hidden
                className={cn("size-2.5 rounded-full", e.connected ? "bg-emerald-500" : "bg-red-500")}
              />
              <span className="text-[9px] tabular-nums text-muted-foreground">{fmtClock(e.at)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function SendingBlock({ line, now }: { line: LineStatus; now: number }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Send className="size-3.5 text-muted-foreground" />
          Sending
        </span>
        <Badge variant="secondary" className={line.autoSend ? GOOD_BADGE : MUTED_BADGE}>
          Auto-send {line.autoSend ? "On" : "Off"}
        </Badge>
      </div>
      {line.pausedReason && (
        <div className="flex items-start gap-2 rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{line.pausedReason}</span>
        </div>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <Row label="Sent today" title="Sent today / today's effective cap (configured daily cap)">
          {line.sentToday} / {line.effectiveCapNow}
          {line.effectiveCapNow !== line.dailyCap && <span className="text-muted-foreground"> (cap {line.dailyCap})</span>}
        </Row>
        <Row label="Last 7 days">
          {line.sent7d} sent ·{" "}
          <span className={line.failed7d > 0 ? "font-medium text-red-600 dark:text-red-400" : "text-muted-foreground"}>
            {line.failed7d} failed
          </span>
        </Row>
        <Row label="Pending">{line.pendingCount}</Row>
        {line.nextSendAt && <Row label="Next send">{fmtNextSend(line.nextSendAt, now)}</Row>}
        <Row label="Window" ddClassName="whitespace-normal">
          {daysLabel(line.sendDays)} · {fmtMinuteOfDay(line.sendStartMinute)}–{fmtMinuteOfDay(line.sendEndMinute)}{" "}
          <span className="text-muted-foreground">{line.timeZone}</span>
        </Row>
      </dl>
    </div>
  );
}

function TailscaleInline({ device }: { device: PhoneDevice }) {
  const tone: Tone =
    device.tailscaleOnline === true ? "online" : device.tailscaleOnline === false ? "offline" : "unknown";
  return (
    <span className="inline-flex items-center gap-1" title={device.tailscaleName}>
      <Dot tone={tone} className="size-1.5" />
      Tailscale {TONE_LABEL[tone]}
      {device.tailscaleIp && <span className="tabular-nums">· {device.tailscaleIp}</span>}
    </span>
  );
}

function ControlButton({ url }: { url: string }) {
  return (
    <Button asChild variant="outline" size="sm">
      {/* Tailnet-only URL: opens on devices signed into Tailscale. */}
      <a href={url} target="_blank" rel="noreferrer">
        <MonitorSmartphone />
        Control phone
      </a>
    </Button>
  );
}

function BatteryBar({ value }: { value: number | null }) {
  const v = value ?? 0;
  const fill = v <= 1 ? "bg-red-500" : v === 2 ? "bg-amber-500" : "bg-emerald-500";
  return (
    <span aria-hidden className="inline-flex items-center gap-[2px] rounded-sm border border-border p-[2px]">
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className={cn("h-2.5 w-1.5 rounded-[1px]", value != null && n <= v ? fill : "bg-muted")} />
      ))}
    </span>
  );
}

function SignalBars({ value }: { value: number | null }) {
  const v = value ?? 0;
  return (
    <span aria-hidden className="inline-flex items-end gap-[2px]">
      {[1, 2, 3, 4, 5].map((n) => (
        <span
          key={n}
          className={cn("w-1 rounded-[1px]", value != null && n <= v ? "bg-foreground" : "bg-muted")}
          style={{ height: `${3 + n * 2}px` }}
        />
      ))}
    </span>
  );
}

/* ------------------------------------------------------------------ host */

function HostCard({ host, now }: { host: ServerStatus["host"]; now: number }) {
  if (!host) {
    return (
      <Card className="p-4 gap-2">
        <div className="flex items-center gap-2">
          <Laptop className="size-4 text-muted-foreground" />
          <span className="font-medium text-foreground">Bridge Mac</span>
        </div>
        <p className="text-sm text-muted-foreground">No host telemetry reported yet.</p>
      </Card>
    );
  }

  const memUsed = Math.max(0, host.memTotalBytes - host.memFreeBytes);
  const memPct = host.memTotalBytes > 0 ? (memUsed / host.memTotalBytes) * 100 : 0;
  const tone = heartbeatTone(host.reportedAt, now);

  return (
    <Card className="p-4 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Laptop className="size-4 text-muted-foreground" />
          <span className="font-medium text-foreground">{host.hostname}</span>
        </div>
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" title={fmtAbsolute(host.collectedAt)}>
          <Dot tone={tone} />
          reported {fmtRelative(host.reportedAt ?? host.collectedAt, now)}
        </span>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Uptime</p>
          <p className="text-sm font-medium tabular-nums text-foreground">{fmtDurationSec(host.uptimeSec)}</p>
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Load (1m / 5m / 15m)</p>
          <p className="text-sm font-medium tabular-nums text-foreground">
            {host.loadavg.map((v) => (Number.isFinite(v) ? v.toFixed(2) : "—")).join(" / ")}
          </p>
        </div>
        <Gauge label="Memory" pct={memPct} detail={`${fmtBytes(memUsed)} of ${fmtBytes(host.memTotalBytes)} used`} />
      </div>

      {host.disks.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {host.disks.map((d) => {
            const used = Math.max(0, d.totalBytes - d.freeBytes);
            return (
              <Gauge
                key={d.mount}
                label={`Disk ${d.mount}`}
                pct={d.totalBytes > 0 ? (used / d.totalBytes) * 100 : 0}
                detail={`${fmtBytes(used)} of ${fmtBytes(d.totalBytes)} used`}
              />
            );
          })}
        </div>
      )}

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
              {host.tailscale.selfIp && <span className="tabular-nums text-muted-foreground">{host.tailscale.selfIp}</span>}
            </>
          ) : (
            <span className="text-muted-foreground">not reported</span>
          )}
        </span>
      </div>
    </Card>
  );
}

function MacRow({ mac, now }: { mac: MacServer; now: number }) {
  const tone: Tone = mac.tailscaleOnline === true ? "online" : mac.tailscaleOnline === false ? "offline" : "unknown";
  const Icon = mac.id.includes("imac") ? Monitor : Laptop;
  const n = mac.linePhones.length;
  return (
    <Card className="p-3 gap-1.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-sm font-medium text-foreground">{mac.label}</span>
        </div>
        <span
          className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
          title={mac.tailscaleLastSeenAt ? fmtAbsolute(mac.tailscaleLastSeenAt) : undefined}
        >
          <Dot tone={tone} />
          {tone === "online" ? "online" : `seen ${fmtRelative(mac.tailscaleLastSeenAt, now)}`}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">{mac.role}</p>
      <p className="text-[11px] text-muted-foreground">
        <span className="tabular-nums">
          {mac.tailscaleName} · {mac.tailscaleIp}
        </span>{" "}
        · {n} line{n === 1 ? "" : "s"}
        {n > 0 && `: ${mac.linePhones.map(fmtPhone).join(", ")}`}
      </p>
    </Card>
  );
}

/* ---------------------------------------------------------- other phones */

function OtherPhoneRow({ device, now, status }: { device: PhoneDevice; now: number; status: ServerStatus }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 last:border-0">
      <div className="flex min-w-0 items-start gap-2">
        <Smartphone className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{device.label}</p>
          <p className="text-xs text-muted-foreground">
            {device.numbers.length > 0
              ? device.numbers.map((n) => `${n.label} ${n.phone ? fmtPhone(n.phone) : (n.note ?? "")}`.trim()).join(" · ")
              : "No numbers assigned"}
          </p>
          <p className="flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
            <TailscaleInline device={device} />
            {device.tailscaleOnline === false && device.tailscaleLastSeenAt && (
              <span>seen {fmtRelative(device.tailscaleLastSeenAt, now)}</span>
            )}
            <span>USB {device.usbConnected == null ? "unknown" : device.usbConnected ? "connected" : "no"}</span>
          </p>
        </div>
      </div>
      {device.controlUrl && <ControlButton url={device.controlUrl} />}
      {(device.hub || !device.personal) && (
        <div className="flex w-full flex-col gap-3">
          {device.hub && <HubPhoneStatus hub={device.hub} now={now} />}
          {!device.personal && (
            <PhoneAssignment
              device={device}
              sendingLine={false}
              lineOptions={status.lineOptions}
              marketOptions={status.marketOptions}
            />
          )}
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------- tailnet */

function TailnetSection({ peers, now }: { peers: TailscalePeer[]; now: number }) {
  const online = peers.filter((p) => p.online).length;
  return (
    <details className="group flex flex-col gap-2">
      <summary className="flex cursor-pointer list-none items-baseline gap-2 select-none">
        <h2 className="text-sm font-medium text-foreground">Tailnet</h2>
        <span className="text-xs text-muted-foreground">
          {peers.length} peer{peers.length === 1 ? "" : "s"} · {online} online
        </span>
        <span className="text-xs text-muted-foreground group-open:hidden">show</span>
        <span className="hidden text-xs text-muted-foreground group-open:inline">hide</span>
      </summary>
      {peers.length === 0 ? (
        <Card className="mt-2 p-4">
          <p className="text-sm text-muted-foreground">No Tailscale data reported by the Mac yet.</p>
        </Card>
      ) : (
        <Card className="mt-2 p-0 gap-0">
          {peers.map((peer) => (
            <div
              key={peer.name}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 border-b px-4 py-2 text-xs last:border-0"
            >
              <span className="inline-flex min-w-0 items-center gap-2">
                <Dot tone={peer.online ? "online" : "offline"} />
                <span className="truncate font-medium text-foreground">{peer.name}</span>
                <span className="tabular-nums text-muted-foreground">{peer.ips[0] ?? "—"}</span>
                {peer.os && <span className="text-muted-foreground">{peer.os}</span>}
              </span>
              <span className="text-muted-foreground" title={peer.lastSeenAt ? fmtAbsolute(peer.lastSeenAt) : undefined}>
                {peer.online ? "online" : peer.lastSeenAt ? `seen ${fmtRelative(peer.lastSeenAt, now)}` : "never seen"}
              </span>
            </div>
          ))}
        </Card>
      )}
    </details>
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

/* ------------------------------------------------------------ formatting */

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

/** "6:22 PM" — for the link timeline. */
function fmtClock(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  return new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** How a heartbeat reads right now. */
function heartbeatTone(iso: string | null, now: number): Tone {
  if (!iso) return "offline";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "offline";
  const ageMin = (now - t) / MINUTE_MS;
  if (ageMin < HEARTBEAT_ONLINE_MIN) return "online";
  if (ageMin < HEARTBEAT_STALE_MIN) return "stale";
  return "offline";
}
