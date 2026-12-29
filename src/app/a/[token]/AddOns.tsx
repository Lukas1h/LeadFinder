"use client";

import { useState } from "react";
import { Check, Plus } from "lucide-react";
import type { DashboardAddOn } from "@/lib/agentDashboardTypes";
import { Button } from "@/components/ui/button";

export function AddOns({ token, bookingId, addOns }: { token: string; bookingId: string; addOns: DashboardAddOn[] }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {addOns.map((a) => (
        <AddOnTile key={a.key} token={token} bookingId={bookingId} addOn={a} />
      ))}
    </div>
  );
}

function AddOnTile({ token, bookingId, addOn }: { token: string; bookingId: string; addOn: DashboardAddOn }) {
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">(addOn.requested ? "done" : "idle");
  async function request() {
    setState("sending");
    const res = await fetch(`/api/a/${token}/addons`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingId, key: addOn.key }),
    }).catch(() => null);
    setState(res?.ok ? "done" : "error");
  }
  return (
    <div className="flex flex-col justify-between gap-4 rounded-lg border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="text-sm font-medium">{addOn.label}</div>
        <div className="shrink-0 text-sm tabular-nums">
          {addOn.key === "flyers" && <span className="text-muted-foreground">from </span>}
          <span className="font-semibold">${addOn.price}</span>
        </div>
      </div>
      {state === "done" ? (
        <p className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <Check className="size-4" /> Requested. We&rsquo;ll get it started.
        </p>
      ) : (
        <div className="flex items-center gap-3">
          <Button variant="outline" onClick={request} disabled={state === "sending"}>
            <Plus /> {state === "sending" ? "Adding…" : "Add"}
          </Button>
          {state === "error" && <span className="text-xs text-destructive">Didn&rsquo;t go through. Try again.</span>}
        </div>
      )}
    </div>
  );
}
