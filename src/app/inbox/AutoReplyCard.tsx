"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Bot, Clock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { approveRun, dismissRun } from "@/lib/autoReply/actions";
import type { RunRow } from "../auto-replies/data";
import { RenderedSteps } from "../auto-replies/RenderedSteps";

/**
 * The auto-reply engine's view of the open conversation (docs/AGENT-GUIDE.md
 * "Auto replies"): an approve-mode reply waiting for one tap, a live-mode run
 * already scheduled (still cancellable), a flagged run that needs Lukas, or a
 * muted shadow note of what would have gone out.
 */
export function AutoReplyCard({ run }: { run: RunRow }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const chosen = run.chosenIndex != null ? run.candidates[run.chosenIndex] : null;

  function act(fn: typeof approveRun, ok: string) {
    startTransition(async () => {
      const res = await fn(run.id);
      if (res.error) toast.error(res.error);
      else {
        toast.success(ok);
        router.refresh();
      }
    });
  }

  if (run.status === "shadow") {
    if (!chosen) return null;
    return (
      <div className="border-t px-4 py-2 text-xs text-muted-foreground">
        <span className="font-medium">Would have sent ({chosen.label}):</span>{" "}
        {chosen.steps
          .map((s) =>
            s.type === "text"
              ? s.text
              : s.type === "email"
                ? `Email "${s.subject}"`
                : s.type === "wait"
                  ? `Waits ${s.minutes} min`
                  : `status → ${s.relationshipStatus}`
          )
          .join(" · ")}
      </div>
    );
  }

  if (run.status === "flagged") {
    return (
      <div className="flex items-center gap-2 border-t bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
        <Bot className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="font-medium">Needs you:</span> {run.flagReason ?? "the auto reply couldn't decide"}
        </span>
        <Button size="sm" variant="ghost" className="h-7" disabled={pending} onClick={() => act(dismissRun, "Dismissed")}>
          Dismiss
        </Button>
      </div>
    );
  }

  // Live mode: the reply is already on its way. Show what goes out and when,
  // and leave Cancel as the one thing left to do — the same dismissRun the
  // awaiting-approval Dismiss calls, which cancels its still-pending outbox rows.
  if (run.status === "scheduled") {
    const when = run.scheduledFor
      ? run.scheduledFor.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : null;
    return (
      <div className="flex flex-col gap-2 border-t bg-muted/30 px-4 py-3">
        <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Clock className="size-3.5" />
          Scheduled to send{when ? ` · ${when}` : ""}
          {chosen ? ` · ${chosen.label}` : ""}
        </p>
        {chosen && <RenderedSteps steps={chosen.steps} />}
        {run.aiReason && <p className="text-[11px] text-muted-foreground">{run.aiReason}</p>}
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => act(dismissRun, "Canceled, it won't send")}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  if (run.status !== "awaiting_approval" || !chosen) return null;
  return (
    <div className="flex flex-col gap-2 border-t bg-muted/30 px-4 py-3">
      <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Bot className="size-3.5" />
        Reply ready to approve · {chosen.label}
        {run.intent ? ` · ${run.intent}` : ""}
      </p>
      <RenderedSteps steps={chosen.steps} />
      {run.aiReason && <p className="text-[11px] text-muted-foreground">{run.aiReason}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" disabled={pending} onClick={() => act(dismissRun, "Dismissed")}>
          Dismiss
        </Button>
        <Button size="sm" disabled={pending} onClick={() => act(approveRun, "Approved, it will send shortly")}>
          Approve
        </Button>
      </div>
    </div>
  );
}
