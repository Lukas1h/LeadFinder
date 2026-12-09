"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatPhone } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RunRow } from "./data";
import { RenderedSteps } from "./RenderedSteps";

const STATUS_TONE: Record<string, string> = {
  flagged: "border-amber-500/50 text-amber-700 dark:text-amber-400",
  do_not_contact: "border-red-500/50 text-red-700 dark:text-red-400",
  failed: "border-red-500/50 text-red-700 dark:text-red-400",
  sent: "border-green-600/50 text-green-700 dark:text-green-400",
  awaiting_approval: "border-primary/50 text-primary",
};

const when = (d: Date) =>
  new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const pct = (c: number | null) => (c == null ? "" : ` ${Math.round(c * 100)}%`);

export function RunsCard({ runs, marketLabels }: { runs: RunRow[]; marketLabels: Record<string, string> }) {
  const [open, setOpen] = useState<RunRow | null>(null);

  return (
    <section>
      <h2 className="text-lg font-semibold tracking-tight">Recent runs</h2>
      <p className="mb-3 text-xs text-muted-foreground">The last 50 replies the engine read. Tap one to see every candidate.</p>
      <Card className="max-h-[32rem] divide-y gap-0 overflow-y-auto py-0">
        {runs.map((r) => {
          const chosen = r.chosenIndex != null ? r.candidates[r.chosenIndex] : null;
          return (
            <button
              key={r.id}
              type="button"
              onClick={() => setOpen(r)}
              className="flex w-full flex-col gap-0.5 px-4 py-2.5 text-left hover:bg-muted/50"
            >
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium">{r.agentName || formatPhone(r.handle) || r.handle}</span>
                <span className="text-xs text-muted-foreground">
                  {when(r.createdAt)} · {r.marketKey ? (marketLabels[r.marketKey] ?? r.marketKey) : "no market"} · {r.mode}
                </span>
                <Badge variant="outline" className={cn("ml-auto", STATUS_TONE[r.status])}>
                  {r.status.replace(/_/g, " ")}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {r.intent ?? "—"}
                {pct(r.confidence)}
                {chosen ? ` → ${chosen.label}` : ""}
              </p>
              {(r.flagReason || r.aiReason) && (
                <p className="line-clamp-1 text-xs text-muted-foreground/80">{r.flagReason ?? r.aiReason}</p>
              )}
            </button>
          );
        })}
        {runs.length === 0 && <p className="px-4 py-6 text-center text-sm text-muted-foreground">No runs yet.</p>}
      </Card>

      <Sheet open={open != null} onOpenChange={(o) => !o && setOpen(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
          {open && <RunDetail run={open} />}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function RunDetail({ run }: { run: RunRow }) {
  return (
    <>
      <SheetHeader>
        <SheetTitle>{run.agentName || formatPhone(run.handle) || run.handle}</SheetTitle>
        <SheetDescription>
          {when(run.createdAt)} · {run.mode} · {run.status.replace(/_/g, " ")}
          {run.scheduledFor ? ` · scheduled ${when(run.scheduledFor)}` : ""}
        </SheetDescription>
      </SheetHeader>
      <div className="flex flex-col gap-5 px-4 pb-6">
        <div className="text-sm">
          <p>
            <span className="text-muted-foreground">Intent:</span> {run.intent ?? "—"}
            {pct(run.confidence)}
          </p>
          {run.aiReason && (
            <p className="mt-1">
              <span className="text-muted-foreground">AI:</span> {run.aiReason}
            </p>
          )}
          {run.flagReason && (
            <p className="mt-1 text-amber-700 dark:text-amber-400">
              <span className="font-medium">Flag:</span> {run.flagReason}
            </p>
          )}
        </div>

        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Exchange</h3>
          <div className="flex flex-col gap-1">
            {run.exchange.map((m, i) => (
              <div key={i} className={cn("flex", m.direction === "out" ? "justify-end" : "justify-start")}>
                <p
                  className={cn(
                    "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3 py-1.5 text-sm",
                    m.direction === "out" ? "bg-primary text-primary-foreground" : "bg-muted"
                  )}
                >
                  {m.body || "(attachment)"}
                </p>
              </div>
            ))}
            {run.exchange.length === 0 && <p className="text-xs text-muted-foreground">No messages found.</p>}
          </div>
        </div>

        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Candidates ({run.candidates.length})
          </h3>
          <div className="flex flex-col gap-3">
            {run.candidates.map((c, i) => (
              <div
                key={i}
                className={cn("rounded-lg border p-3", i === run.chosenIndex && "border-primary ring-1 ring-primary")}
              >
                <p className="mb-2 flex items-center gap-2 text-sm font-medium">
                  {c.label}
                  {i === run.chosenIndex && <Badge>Chosen</Badge>}
                </p>
                <RenderedSteps steps={c.steps} />
              </div>
            ))}
            {run.candidates.length === 0 && <p className="text-xs text-muted-foreground">No candidates.</p>}
          </div>
        </div>
      </div>
    </>
  );
}
