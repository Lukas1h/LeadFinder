"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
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
import type { AutoReplyMarket } from "./data";
import { setMarketAutoReplyMode } from "./actions";

const MODES = [
  { value: "off", label: "Off", help: "Replies aren't read or answered." },
  { value: "shadow", label: "Shadow", help: "Records what it would have sent. Nothing goes out." },
  { value: "approve", label: "Approve", help: "Waits in the inbox for one tap from you." },
  { value: "live", label: "Live", help: "Sends on its own, 2–10 minutes later, inside the line's hours." },
] as const;

type Mode = (typeof MODES)[number]["value"];

export function ModesCard({ markets }: { markets: AutoReplyMarket[] }) {
  const [pending, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<{ market: AutoReplyMarket; mode: Mode } | null>(null);

  function apply(market: AutoReplyMarket, mode: Mode) {
    startTransition(async () => {
      const res = await setMarketAutoReplyMode(market.key, mode);
      if (res.error) toast.error(res.error);
      else toast.success(`${market.label}: ${mode}`);
    });
  }

  function pick(market: AutoReplyMarket, mode: Mode) {
    if (mode === market.mode) return;
    if (mode === "approve" || mode === "live") setConfirm({ market, mode });
    else apply(market, mode);
  }

  return (
    <section>
      <h2 className="text-lg font-semibold tracking-tight">Mode per market</h2>
      <ul className="mt-1 mb-3 grid gap-0.5 text-xs text-muted-foreground sm:grid-cols-2">
        {MODES.map((m) => (
          <li key={m.value}>
            <span className="font-medium text-foreground">{m.label}:</span> {m.help}
          </li>
        ))}
      </ul>
      <Card className="divide-y gap-0 py-0">
        {markets.map((market) => (
          <div key={market.key} className="flex items-center justify-between gap-3 px-4 py-3">
            <span className="text-sm font-medium">{market.label}</span>
            <div className="inline-flex rounded-md border p-0.5" role="radiogroup" aria-label={`${market.label} mode`}>
              {MODES.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  role="radio"
                  aria-checked={market.mode === m.value}
                  disabled={pending}
                  onClick={() => pick(market, m.value)}
                  className={cn(
                    "rounded px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50",
                    market.mode === m.value
                      ? m.value === "live"
                        ? "bg-red-600 text-white"
                        : m.value === "off"
                          ? "bg-muted text-foreground"
                          : "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
        ))}
        {markets.length === 0 && <p className="px-4 py-3 text-sm text-muted-foreground">No markets yet.</p>}
      </Card>

      <AlertDialog open={confirm != null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm ? `Turn ${confirm.market.label} to ${confirm.mode}?` : ""}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.mode === "live"
                ? "This will send texts to real agents automatically."
                : "Replies will be prepared and wait in the inbox. Each one sends to a real agent when you tap Approve."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirm) apply(confirm.market, confirm.mode);
                setConfirm(null);
              }}
            >
              {confirm?.mode === "live" ? "Go live" : "Turn on approve"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
