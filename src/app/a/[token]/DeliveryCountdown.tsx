"use client";

import { useEffect, useState } from "react";
import { CalendarDays, CheckCircle2, Clock, ImageIcon } from "lucide-react";
import { deliveryStatus, formatRemaining } from "@/lib/photoDelivery";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const TZ = "America/Los_Angeles";
const day = (d: Date) => d.toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" });
const time = (d: Date) => d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });

/** "Wed, Dec 30; Thu, Dec 31 or Sat, Jan 2" (20:00 UTC is midday Pacific, so the calendar day holds). */
function askedFor(dates: string[]): string | null {
  const days = dates.map((d) => day(new Date(`${d}T20:00:00Z`)));
  if (days.length === 0) return null;
  return days.length === 1 ? days[0] : `${days.slice(0, -1).join("; ")} or ${days.at(-1)}`;
}

/**
 * The "photos are coming" card on a booking's page: when the shoot is, when the
 * photos are due (10 AM Pacific the day after, lib/photoDelivery.ts) and a bar
 * that fills while they're edited. `now` is read after mount (no hydration
 * mismatch) and ticks every 30 s.
 */
export function DeliveryCountdown({
  jobDate,
  dateTentative,
  shot,
  delivered,
  galleryHref,
  action,
  preferredDates = [],
}: {
  jobDate: string | null;
  dateTentative: boolean;
  shot: boolean;
  delivered: boolean;
  galleryHref: string | null;
  /** Replaces the gallery link when delivered (e.g. a tab switcher). */
  action?: React.ReactNode;
  /** The days they asked for ("YYYY-MM-DD"), shown while the date is tentative. */
  preferredDates?: string[];
}) {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const tick = () => setNow(new Date());
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, []);

  const shootAt = jobDate ? new Date(jobDate) : null;
  const s = deliveryStatus({ now: now ?? new Date(0), shootAt, dateTentative, shot, delivered });
  if (s.state === "unscheduled") return null;

  if (!now) {
    return (
      <Card>
        <CardContent className="space-y-3">
          <div className="h-5 w-48 animate-pulse rounded bg-muted" />
          <div className="h-1.5 w-full rounded-full bg-muted" />
        </CardContent>
      </Card>
    );
  }

  const due = s.deadline ? `10 AM ${day(s.deadline)}` : null;
  let icon = <CalendarDays className="size-5 text-muted-foreground" />;
  let title: React.ReactNode = null;
  let sub: React.ReactNode = null;
  let bar: "empty" | "progress" | "full" | null = null;

  switch (s.state) {
    case "requested":
      title = `You asked for ${askedFor(preferredDates) ?? (s.shootAt ? day(s.shootAt) : "a day")}.`;
      sub = "We'll confirm the date.";
      break;
    case "upcoming":
      title = `Shoot ${s.shootAt ? `${day(s.shootAt)} at ${time(s.shootAt)}` : ""}`;
      sub = due ? `Photos by ${due}` : null;
      bar = "empty";
      break;
    case "editing":
      icon = <Clock className="size-5 text-muted-foreground" />;
      title = `Photos ready in ${formatRemaining(s.msRemaining)}`;
      sub = due ? `by ${due}` : null;
      bar = "progress";
      break;
    case "late":
      icon = <ImageIcon className="size-5 text-muted-foreground" />;
      title = "Final touches on your photos.";
      sub = "They'll be here soon.";
      bar = "full";
      break;
    case "delivered":
      icon = <CheckCircle2 className="size-5 text-emerald-600" />;
      title = "Your photos are ready";
      sub = s.shootAt ? `Shot ${day(s.shootAt)}` : null;
      break;
  }

  const link =
    s.state === "delivered"
      ? (action ??
        (galleryHref ? (
          <Button size="sm" variant="outline" asChild>
            <a href={galleryHref}>See photos</a>
          </Button>
        ) : null))
      : null;

  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-muted/50">{icon}</div>
          <div className="min-w-0 flex-1">
            <p className="text-base font-medium">{title}</p>
            {sub && <p className="text-sm text-muted-foreground">{sub}</p>}
          </div>
          {link && <div className="shrink-0">{link}</div>}
        </div>
        {bar && (
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(s.progress * 100)}
          >
            <div
              className={cn("h-full rounded-full bg-foreground transition-[width] duration-700", bar === "full" && "animate-pulse bg-foreground/60")}
              style={{ width: bar === "empty" ? "0%" : bar === "full" ? "100%" : `${Math.max(2, s.progress * 100)}%` }}
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
