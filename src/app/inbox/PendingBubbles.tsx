"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Clock, Mail } from "lucide-react";
import type { PendingThreadMessage } from "@/lib/imessageInbox";

/** One scheduled part, flattened out of its message so each gets its own bubble and countdown. */
type PendingRow = {
  id: string;
  text: string;
  /** The instant this part goes out, in ms. */
  sendAt: number;
  email: boolean;
  /** Position 0 opens a new "Scheduled" group. */
  startsGroup: boolean;
};

/**
 * Template messages the automation has scheduled but not sent, drawn after the
 * real messages: faded dashed bubbles trailing like outgoing ones, each with a
 * live countdown to its own send instant (the iPhone's PendingMessageBubble).
 * When a countdown reaches zero the thread refreshes once so the real message
 * replaces the placeholder; the parent's poll covers dispatch's few seconds.
 */
export function PendingBubbles({ messages = [] }: { messages?: PendingThreadMessage[] }) {
  const router = useRouter();
  // Null until mounted, so the server render and the first client render match.
  const [now, setNow] = useState<number | null>(null);
  // Parts whose zero-crossing already refreshed, so each reloads at most once.
  const fired = useRef<Set<string>>(new Set());

  const rows: PendingRow[] = messages.flatMap((message) =>
    message.parts.map((part, index) => ({
      id: `${message.id}-${index}`,
      text: part.text,
      sendAt: Date.parse(part.sendAt),
      email: part.email === true,
      startsGroup: index === 0,
    }))
  );

  useEffect(() => {
    // First tick on the next frame, so the countdown never sets state during
    // this effect (and the server render stays blank).
    const frame = requestAnimationFrame(() => setNow(Date.now()));
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(id);
    };
  }, []);

  // Every part that is due right now; a stable key so the effect only runs when
  // a new part crosses zero, not on every tick.
  const dueKey = now == null ? "" : rows.filter((row) => row.sendAt <= now).map((row) => row.id).join("|");

  useEffect(() => {
    if (now == null || !dueKey) return;
    const fresh = dueKey.split("|").filter((id) => !fired.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) fired.current.add(id);
    router.refresh();
  }, [dueKey, now, router]);

  if (rows.length === 0) return null;

  return (
    <div aria-label="Scheduled messages">
      {rows.map((row) => (
        <Fragment key={row.id}>
          {row.startsGroup && (
            <p className="mt-3 flex items-center justify-end gap-1 pr-1 text-[11px] text-muted-foreground">
              <Clock className="size-3" />
              Scheduled
            </p>
          )}
          <div className="mt-1 flex justify-end">
            <div className="max-w-[75%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md border border-dashed border-muted-foreground/60 bg-primary/5 px-3 py-2 text-sm text-foreground/60">
              {row.email && <Mail className="mr-1 inline size-3.5 align-[-2px] text-muted-foreground" />}
              {row.text}
            </div>
          </div>
          {/* Blank until mounted keeps the countdown out of the server render. */}
          <p className="mt-0.5 min-h-4 pr-1 text-right text-[11px] tabular-nums text-muted-foreground">
            {now == null ? "" : countdown(row.sendAt, now)}
          </p>
        </Fragment>
      ))}
    </div>
  );
}

/** "Sending…" once due, else the time left as m:ss (h:mm:ss past an hour). */
function countdown(sendAt: number, now: number): string {
  const remaining = sendAt - now;
  if (remaining <= 0) return "Sending…";
  const total = Math.floor(remaining / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
