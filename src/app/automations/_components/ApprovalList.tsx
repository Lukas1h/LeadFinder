"use client";

import { useEffect, useRef, useTransition } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatPhone } from "@/lib/format";
import type { RunRow } from "../data";
import { approveRunAction, dismissRunAction } from "../actions";
import { Parts, when } from "./shared";

/** Every run waiting for a tap. Approve sends exactly the bubbles shown. */
export function ApprovalList({
  approvals,
  showAutomation = true,
  focus = false,
}: {
  approvals: RunRow[];
  showAutomation?: boolean;
  focus?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focus)
      ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [focus]);

  return (
    <section
      id="approve"
      ref={ref}
      tabIndex={-1}
      className="scroll-mt-6 outline-none"
    >
      <h2 className="text-lg font-semibold tracking-tight">To approve</h2>
      <p className="mb-3 text-xs text-muted-foreground">
        Approve sends exactly these texts from the automated line, a few minutes
        later inside its hours.
      </p>
      <Card className="divide-y gap-0 py-0">
        {approvals.map((r) => (
          <ApprovalRow key={r.id} run={r} showAutomation={showAutomation} />
        ))}
        {approvals.length === 0 && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            Nothing waiting.
          </p>
        )}
      </Card>
    </section>
  );
}

function ApprovalRow({
  run,
  showAutomation,
}: {
  run: RunRow;
  showAutomation: boolean;
}) {
  const [pending, startTransition] = useTransition();

  function act(kind: "approve" | "dismiss") {
    startTransition(async () => {
      const res =
        kind === "approve"
          ? await approveRunAction(run.id)
          : await dismissRunAction(run.id);
      if (res.error) toast.error(res.error);
      else
        toast.success(
          kind === "approve" ? "Approved — sending shortly" : "Dismissed",
        );
    });
  }

  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
        <span className="font-medium">
          {run.agentName || formatPhone(run.handle) || run.handle}
        </span>
        <span className="text-xs text-muted-foreground">
          {showAutomation ? `${run.automationName} · ` : ""}
          {run.label} · {when(run.createdAt)}
        </span>
        {run.inboxHref && (
          <Link
            href={run.inboxHref}
            className="ml-auto text-xs text-muted-foreground underline-offset-2 hover:underline"
          >
            Open thread
          </Link>
        )}
      </div>
      <div className="max-w-md">
        <Parts parts={run.parts} feed={run.feed} />
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={pending} onClick={() => act("approve")}>
          Approve
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => act("dismiss")}
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
}
