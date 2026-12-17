"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ChevronRight, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import type { AutoOutreachStatus } from "@/lib/autoOutreach/status";
import type { ColdQueueBadge } from "@/lib/autoOutreach/pick";
import { formatPhone, formatPrice } from "@/lib/format";
import { cn } from "@/lib/utils";
import { MIX_LABELS, MIX_ORDER, type MixKey } from "@/lib/autoOutreach/mix";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  clearPauseAction,
  resumeHeldAction,
  setAutoSendAction,
} from "./autoOutreachActions";
import { timeAgo, useNow } from "./useNow";

const BADGE_STYLES: Record<ColdQueueBadge, string> = {
  Photo:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-400 dark:border-emerald-900",
  Video:
    "bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950 dark:text-violet-400 dark:border-violet-900",
  Backup:
    "bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-800",
  "Near shoot":
    "bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-950 dark:text-orange-400 dark:border-orange-900",
  "New agent":
    "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950 dark:text-sky-400 dark:border-sky-900",
};

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

function windowLabel(start: Date, now: number): string {
  const d = new Date(now);
  const tomorrow = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const time = start.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const day = sameDay(start, d)
    ? "today"
    : sameDay(start, tomorrow)
      ? "tomorrow"
      : start.toLocaleDateString(undefined, { weekday: "long" });
  return `Sending ${day} at ${time}`;
}

/** "Resumes tomorrow at 9:00 AM" / "Resumes Monday at 9:00 AM". */
function resumesLabel(until: Date, now: number | null): string {
  return windowLabel(until, now ?? Date.now()).replace(/^Sending/, "Resumes");
}

function StatusLine({
  status,
  now,
}: {
  status: AutoOutreachStatus;
  now: number | null;
}) {
  const { state, nextSendAt, nextWindowStart } = status;
  if (state === "off") return <span>Automatic texting is off</span>;
  if (state === "paused" || status.held) return null; // shown as the banner
  if (now == null) return <span>&nbsp;</span>;
  if (state === "due" || state === "waiting_gap") {
    const left = nextSendAt
      ? Math.ceil((nextSendAt.getTime() - now) / 1000)
      : 0;
    if (left <= 0) return <span>Sending…</span>;
    const m = Math.floor(left / 60);
    const s = String(left % 60).padStart(2, "0");
    return (
      <span>
        Next text in{" "}
        <span className="tabular-nums font-medium text-foreground">
          {m}:{s}
        </span>
      </span>
    );
  }
  if (nextWindowStart) return <span>{windowLabel(nextWindowStart, now)}</span>;
  return (
    <span>
      {state === "cap_reached"
        ? "Today’s limit reached"
        : "Outside sending hours"}
    </span>
  );
}

export function AutoOutreachPanel({
  status,
  marketLabel,
}: {
  status: AutoOutreachStatus;
  marketLabel: string;
}) {
  const line = status.line!;
  const now = useNow();
  const router = useRouter();
  // Keeps the count, countdown and queue current as the bridge sends.
  useEffect(() => {
    const id = setInterval(() => router.refresh(), 30_000);
    return () => clearInterval(id);
  }, [router]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const phone = formatPhone(line.phone) ?? line.phone;
  const cap = status.cap ?? 0;
  const pct = cap > 0 ? Math.min(100, (status.sentToday / cap) * 100) : 0;

  function apply(on: boolean) {
    startTransition(async () => {
      try {
        await setAutoSendAction(line.id, on);
      } catch {
        toast.error("Couldn’t change automatic texting");
      }
    });
  }

  function keepSending() {
    startTransition(async () => {
      try {
        await resumeHeldAction(line.id);
      } catch {
        toast.error("Couldn’t resume");
      }
    });
  }

  function resume() {
    startTransition(async () => {
      try {
        await clearPauseAction(line.id);
      } catch {
        toast.error("Couldn’t resume");
      }
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-xl border bg-card p-4 shadow-sm">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-lg font-semibold tracking-tight text-foreground tabular-nums">
              {status.sentToday} / {cap}{" "}
              <span className="text-sm font-normal text-muted-foreground">
                texts sent today
              </span>
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>{phone}</span>
              <span className="flex items-center gap-1">
                <span
                  className={cn(
                    "inline-block size-2 rounded-full",
                    line.online ? "bg-emerald-500" : "bg-muted-foreground/40",
                  )}
                />
                {line.online
                  ? "Online"
                  : `Mac offline${line.lastSeenAt && now != null ? ` · last seen ${timeAgo(line.lastSeenAt, now)}` : ""}`}
              </span>
              {status.health && !status.held && (
                <span className="tabular-nums">
                  {status.health.observed}{" "}
                  {status.health.observed === 1 ? "reply" : "replies"} · ~
                  {Math.round(status.health.expected)} expected
                </span>
              )}
            </div>
          </div>
          <label className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
            Auto
            <Switch
              checked={line.autoSend}
              disabled={pending}
              onCheckedChange={(on) =>
                on ? setConfirmOpen(true) : apply(false)
              }
              aria-label="Automatic texting"
            />
          </label>
        </div>

        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary transition-[width]"
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="mt-3 flex items-center justify-between gap-2 text-sm text-muted-foreground">
          <StatusLine status={status} now={now} />
          <Link
            href="/inbox"
            className="flex items-center gap-1 text-primary hover:underline"
          >
            <MessageCircle className="size-4" />
            Inbox
          </Link>
        </div>

        {status.state === "paused" && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <span>
              <span className="font-medium">Paused</span>
              {line.pausedReason ? ` — ${line.pausedReason}` : ""}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={resume}
            >
              Resume
            </Button>
          </div>
        )}

        {status.held && status.state !== "paused" && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            <span className="min-w-0">
              <span className="block">
                <span className="font-medium">Stopped for today</span> —{" "}
                {status.held.reason}
              </span>
              <span className="block text-xs opacity-80">
                {resumesLabel(status.held.until, now)}
              </span>
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={keepSending}
            >
              Keep sending
            </Button>
          </div>
        )}
      </section>

      {status.queue.some((q) => q.planned !== undefined) ? (
        <PlanQueue queue={status.queue} />
      ) : (
      <section>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          Queue ({status.queue.length})
        </h2>
        {status.queue.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Nobody left to text in this market.
          </p>
        ) : (
          <ol className="divide-y rounded-xl border bg-card">
            {status.queue.map((q, i) => (
              <li
                key={`${q.agentId}-${q.listingId ?? ""}`}
                className="flex items-center gap-3 px-3 py-2"
              >
                <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                  {i + 1}
                </span>
                {q.photo ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={q.photo}
                    alt=""
                    className="size-10 shrink-0 rounded-md object-cover"
                    loading="lazy"
                  />
                ) : (
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold text-muted-foreground">
                    {initials(q.agentName)}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">
                    {q.agentName}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {q.kind === "new_agent"
                      ? "Newly licensed"
                      : [
                          q.address,
                          q.city,
                          q.price != null ? formatPrice(q.price) : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                  </p>
                </div>
                <Badge className={cn("shrink-0", BADGE_STYLES[q.badge])}>
                  {q.badge}
                </Badge>
              </li>
            ))}
          </ol>
        )}
      </section>
      )}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn on automatic texting?</AlertDialogTitle>
            <AlertDialogDescription>
              Start texting cold {marketLabel} agents from {phone}{" "}
              automatically? Up to {cap} a day, Mon–Fri 9–5.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => apply(true)}>
              Turn on
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

type QueueEntry = AutoOutreachStatus["queue"][number];

const MIX_STYLES: Record<MixKey, string> = {
  same_office:
    "bg-foreground/10 text-foreground border-foreground/15",
  bad_photos:
    "bg-foreground/[0.07] text-foreground/80 border-foreground/10",
  near_shoots:
    "bg-muted text-foreground/75 border-border",
  new_agent:
    "bg-transparent text-muted-foreground border-border border-dashed",
  backup: "bg-muted/60 text-muted-foreground border-border",
};

function queueListingLine(q: QueueEntry) {
  return q.kind === "new_agent"
    ? "Newly licensed"
    : [q.address, q.city, q.price != null ? formatPrice(q.price) : null]
        .filter(Boolean)
        .join(" \u00b7 ");
}

function QueueThumb({ q }: { q: QueueEntry }) {
  return q.photo ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={q.photo}
      alt=""
      className="size-10 shrink-0 rounded-md object-cover"
      loading="lazy"
    />
  ) : (
    <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold text-muted-foreground">
      {initials(q.agentName)}
    </span>
  );
}

function TemplateBadge({ q }: { q: QueueEntry }) {
  const label = q.mix ? MIX_LABELS[q.mix] : (q.template ?? q.badge);
  return (
    <Badge
      variant="outline"
      className={cn(
        "shrink-0 font-normal",
        q.mix ? MIX_STYLES[q.mix] : MIX_STYLES.backup,
      )}
    >
      {label}
      {q.variantLabel ? ` \u00b7 ${q.variantLabel}` : ""}
    </Badge>
  );
}

function QueueRowBody({ q, n }: { q: QueueEntry; n?: number }) {
  return (
    <>
      {n != null && (
        <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
          {n}
        </span>
      )}
      <QueueThumb q={q} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">
          {q.agentName}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {queueListingLine(q)}
        </p>
        {q.reason && (
          <p className="truncate text-[11px] text-muted-foreground/80">
            {q.reason}
          </p>
        )}
      </div>
      <TemplateBadge q={q} />
    </>
  );
}

function PlanQueue({ queue }: { queue: QueueEntry[] }) {
  const planned = queue.filter((q) => q.planned);
  const reserve = queue.filter((q) => !q.planned);
  const counts = MIX_ORDER.map(
    (k) => [k, planned.filter((q) => q.mix === k).length] as const,
  ).filter(([, c]) => c > 0);
  const key = (q: QueueEntry) => `${q.agentId}-${q.listingId ?? ""}`;

  return (
    <section>
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        Today&apos;s plan ({planned.length})
      </h2>
      {counts.length > 0 && (
        <div className="mt-1.5 mb-3 flex flex-wrap gap-1.5">
          {counts.map(([k, c]) => (
            <span
              key={k}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs",
                MIX_STYLES[k],
              )}
            >
              {MIX_LABELS[k]}
              <span className="tabular-nums opacity-70">{c}</span>
            </span>
          ))}
        </div>
      )}
      {counts.length === 0 && <div className="mb-3" />}

      {planned.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          Nothing planned for today.
        </p>
      ) : (
        <ol className="divide-y rounded-xl border bg-card">
          {planned.map((q, i) => (
            <li key={key(q)}>
              {q.preview && q.preview.length > 0 ? (
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-center gap-3 px-3 py-2 hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
                    <QueueRowBody q={q} n={i + 1} />
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
                  </summary>
                  <div className="flex flex-col items-end gap-1 px-3 pt-1 pb-3 pl-10 sm:pl-16">
                    {q.preview.map((text, k) => (
                      <p
                        key={k}
                        className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-foreground px-3 py-1.5 text-sm text-background"
                      >
                        {text}
                      </p>
                    ))}
                  </div>
                </details>
              ) : (
                <div className="flex items-center gap-3 px-3 py-2">
                  <QueueRowBody q={q} n={i + 1} />
                  <span className="size-4 shrink-0" />
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      {reserve.length > 0 && (
        <details className="group/res mt-4">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight className="size-4 transition-transform group-open/res:rotate-90" />
            Reserve ({reserve.length})
          </summary>
          <ul className="mt-2 divide-y rounded-xl border bg-card">
            {reserve.map((q) => (
              <li key={key(q)} className="flex items-center gap-3 px-3 py-2">
                <QueueRowBody q={q} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
