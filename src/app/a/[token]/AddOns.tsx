"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Plus } from "lucide-react";
import type { DashboardAddOn } from "@/lib/agentDashboardTypes";
import { DEFAULT_FLYER_QUANTITY } from "@/lib/bookingMenu";
import { formatPrice } from "@/lib/portfolioPrices";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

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
  const router = useRouter();
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">(addOn.requested ? "done" : "idle");
  const quantities = addOn.key === "flyers" ? (addOn.quantities ?? []) : [];
  const [qty, setQty] = useState<number>(
    quantities.some((t) => t.quantity === DEFAULT_FLYER_QUANTITY) ? DEFAULT_FLYER_QUANTITY : (quantities[0]?.quantity ?? DEFAULT_FLYER_QUANTITY),
  );
  // Flyers: each run has its own price (bookingMenu flyerTiers).
  const price = quantities.find((t) => t.quantity === qty)?.price ?? addOn.price;
  const priceLabel = addOn.free
    ? "Free"
    : addOn.unit
      ? `${formatPrice(price, true)} ${addOn.unit}`
      : formatPrice(price, true);
  async function request() {
    setState("sending");
    const res = await fetch(`/api/a/${token}/addons`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingId, key: addOn.key, ...(quantities.length > 0 ? { quantity: qty } : {}) }),
    }).catch(() => null);
    setState(res?.ok ? "done" : "error");
    if (res?.ok) router.refresh();
  }
  return (
    <div className="flex flex-col justify-between gap-4 rounded-lg border bg-card p-4">
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">{addOn.label}</div>
            {addOn.note && <p className="mt-0.5 text-xs text-muted-foreground">{addOn.note}</p>}
          </div>
          <div className={cn("shrink-0 text-sm font-semibold tabular-nums", addOn.free && "text-emerald-700")}>
            {priceLabel}
          </div>
        </div>
        {quantities.length > 0 && state !== "done" && (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="How many flyers">
            {quantities.map((t) => (
              <button
                key={t.quantity}
                type="button"
                aria-pressed={qty === t.quantity}
                onClick={() => setQty(t.quantity)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs tabular-nums transition-colors",
                  qty === t.quantity ? "border-foreground bg-foreground text-background" : "hover:bg-accent/50",
                )}
              >
                {t.quantity} · {formatPrice(t.price)}
              </button>
            ))}
          </div>
        )}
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
