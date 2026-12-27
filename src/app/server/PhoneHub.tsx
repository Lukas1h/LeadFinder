"use client";

import { useTransition, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, BatteryCharging, ExternalLink, MailCheck, Server } from "lucide-react";
import type { HubPhoneReport, HubStatus, LineOption, MarketOption, PhoneDevice } from "@/lib/serverStatus/data";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { assignPhoneLine, runDeliverabilityCheck, setLineMarket } from "./actions";
import { fmtAbsolute, fmtPhone, fmtRelative } from "./format";

/**
 * Phone-hub pieces of the Server page: the hub cards, the per-phone hub status
 * row, and the line/market assignment selects.
 */

const ONLINE_MS = 3 * 60_000;

/* ------------------------------------------------------------------ hubs */

export function HubCard({ hub, now }: { hub: HubStatus; now: number }) {
  const t = hub.lastSeenAt ? Date.parse(hub.lastSeenAt) : NaN;
  const online = hub.online && Number.isFinite(t) && now - t < ONLINE_MS;
  return (
    <Card className="p-4 gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Server className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{hub.label}</span>
          {hub.version && <span className="text-[11px] text-muted-foreground">v{hub.version.replace(/^v/, "")}</span>}
        </div>
        <span
          className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
          title={hub.lastSeenAt ? fmtAbsolute(hub.lastSeenAt) : undefined}
        >
          <span aria-hidden className={cn("inline-block size-2 rounded-full", online ? "bg-emerald-500" : "bg-red-500")} />
          {online ? "online" : "offline"} · reported {fmtRelative(hub.lastSeenAt, now)}
        </span>
      </div>
      {hub.alerts.length > 0 ? (
        <ul className="flex flex-col gap-1.5">
          {hub.alerts.map((a) => (
            <li
              key={a.key}
              className="flex items-start gap-2 rounded-md bg-red-500/10 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0">
                <span className="font-medium">{a.title}</span>
                {a.body && <span className="opacity-90"> — {a.body}</span>}
                {a.since && <span className="opacity-70"> · {fmtRelative(a.since, now)}</span>}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No alerts.</p>
      )}
      {hub.dashboardUrl && (
        <div>
          <Button asChild variant="outline" size="sm">
            <a href={hub.dashboardUrl} target="_blank" rel="noreferrer">
              <ExternalLink />
              Open dashboard
            </a>
          </Button>
        </div>
      )}
    </Card>
  );
}

/* --------------------------------------------------------- hub phone row */

type Pill = "good" | "warn" | "bad" | "muted";

const PILL_CLASS: Record<Pill, string> = {
  good: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warn: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  bad: "bg-red-500/10 text-red-700 dark:text-red-300",
  muted: "bg-muted text-muted-foreground",
};

function StatusPill({ tone, title, children }: { tone: Pill; title?: string; children: React.ReactNode }) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]", PILL_CLASS[tone])}>
      {children}
    </span>
  );
}

function boolTone(v: boolean | null | undefined): Pill {
  return v === true ? "good" : v === false ? "bad" : "muted";
}

function wdaTone(state: string | null): Pill {
  switch (state) {
    case "ready":
      return "good";
    case "starting":
    case "resigning":
      return "warn";
    case "down":
      return "bad";
    default:
      return "muted";
  }
}

export function HubPhoneStatus({ hub, now }: { hub: HubPhoneReport; now: number }) {
  const bat = hub.battery?.level;
  const batTone: Pill = bat == null ? "muted" : bat <= 15 ? "bad" : bat <= 30 ? "warn" : "good";
  const r = hub.resign;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-1.5">
        <StatusPill
          tone={hub.wda?.transport === "wifi" && hub.usb?.connected !== true ? "muted" : boolTone(hub.usb?.connected)} title={hub.usb?.since ? `Plugged in ${fmtAbsolute(hub.usb.since)}` : undefined}>
          USB {hub.usb?.connected === true ? "on" : hub.usb?.connected === false ? "off" : "?"}
        </StatusPill>
        <StatusPill tone={wdaTone(hub.wda?.state ?? null)} title={hub.wda?.lastError ?? undefined}>
          WDA {hub.wda?.transport === "wifi" ? "(Wi-Fi) " : ""}{hub.wda?.state ?? "?"}
        </StatusPill>
        <StatusPill tone={boolTone(hub.bluetooth?.connected)}>
          BT {hub.bluetooth?.connected === true ? "on" : hub.bluetooth?.connected === false ? "off" : "?"}
        </StatusPill>
        <StatusPill tone={boolTone(hub.map?.connected)} title={hub.map?.lastError ?? undefined}>
          MAP {hub.map?.connected === true ? "on" : hub.map?.connected === false ? "off" : "?"}
        </StatusPill>
        <StatusPill tone={boolTone(hub.map?.bridgeRunning)}>
          bridge {hub.map?.bridgeRunning === true ? "running" : hub.map?.bridgeRunning === false ? "stopped" : "?"}
        </StatusPill>
        <StatusPill tone={batTone}>
          {hub.battery?.charging && <BatteryCharging className="size-3" />}
          {bat != null ? `${bat}%` : "battery ?"}
        </StatusPill>
        {hub.paused && <StatusPill tone="muted">paused</StatusPill>}
      </div>
      {r && (r.lastAt || r.nextAt) && (
        <p className="text-[11px] text-muted-foreground">
          Re-sign{" "}
          {r.lastAt ? (
            <span
              className={r.lastOk === false ? "font-medium text-red-600 dark:text-red-400" : undefined}
              title={r.lastError ?? fmtAbsolute(r.lastAt)}
            >
              {r.lastOk === false ? "failed" : "ok"} {fmtRelative(r.lastAt, now)}
            </span>
          ) : (
            "never"
          )}
          {r.nextAt && <> · next {fmtRelative(r.nextAt, now)}</>}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ assignment */

const SELECT_CLASS =
  "h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-xs text-foreground shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50";

export function PhoneAssignment({
  device,
  sendingLine,
  lineOptions,
  marketOptions,
}: {
  device: PhoneDevice;
  /** True when this phone currently carries a sending line (LineCard). */
  sendingLine: boolean;
  lineOptions: LineOption[];
  marketOptions: MarketOption[];
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const lineId = device.lineId;
  const marketKey = lineOptions.find((l) => l.id === lineId)?.marketKey ?? device.marketKey ?? null;

  function run(action: () => Promise<{ error?: string }>) {
    setError(null);
    startTransition(async () => {
      try {
        const res = await action();
        if (res.error) setError(res.error);
        else router.refresh();
      } catch (e) {
        setError(e instanceof Error ? e.message : "Something went wrong");
      }
    });
  }

  function onLine(value: string) {
    const next = value || null;
    if (next === lineId) return;
    if (sendingLine && lineId && !confirm("This phone's line will move… its sending moves with the new assignment. Continue?")) {
      return;
    }
    run(() => assignPhoneLine(device.id, next));
  }

  function onMarket(value: string) {
    if (!lineId) return;
    run(() => setLineMarket(lineId, value || null));
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="grid grid-cols-2 gap-2">
        <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
          Line
          <select className={SELECT_CLASS} value={lineId ?? ""} disabled={pending} onChange={(e) => onLine(e.target.value)}>
            <option value="">None</option>
            {lineOptions.map((l) => (
              <option key={l.id} value={l.id}>
                {fmtPhone(l.phone)}
                {l.label ? ` · ${l.label}` : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground">
          Market
          <select
            className={SELECT_CLASS}
            value={marketKey ?? ""}
            disabled={pending || !lineId}
            onChange={(e) => onMarket(e.target.value)}
          >
            <option value="">None</option>
            {marketOptions.map((m) => (
              <option key={m.key} value={m.key}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {pending && <p className="text-[11px] text-muted-foreground">Saving…</p>}
      {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

/* ---------------------------------------------------------- deliverability */

/**
 * "Check delivery": a manual deliverability run from this line to every other
 * line and the Twilio receiver, any hour (lib/deliverability/check.ts). Results
 * land in the activity feed as `deliverability` bridge events within ~20 min.
 */
export function CheckDeliveryButton({ lineId, label }: { lineId: string; label: string }) {
  const [pending, startTransition] = useTransition();
  const [note, setNote] = useState<string | null>(null);

  function onClick() {
    if (!confirm(`Text a test code from ${label} to the other lines and the Twilio number now?`)) return;
    setNote(null);
    startTransition(async () => {
      try {
        const res = await runDeliverabilityCheck(lineId);
        setNote(res.error ?? `${res.texts ?? 0} test texts queued`);
      } catch (e) {
        setNote(e instanceof Error ? e.message : "Something went wrong");
      }
    });
  }

  return (
    <span className="inline-flex items-center gap-2">
      {note && <span className="text-[11px] text-muted-foreground">{note}</span>}
      <Button variant="outline" size="sm" onClick={onClick} disabled={pending}>
        <MailCheck />
        {pending ? "Queuing…" : "Check delivery"}
      </Button>
    </span>
  );
}
