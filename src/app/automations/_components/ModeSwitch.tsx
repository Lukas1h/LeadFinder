"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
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
import type { AutomationMode } from "@/db/schema";
import { setModeAction } from "../actions";

const MODES: { value: AutomationMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "shadow", label: "Shadow" },
  { value: "approve", label: "Approve" },
  { value: "live", label: "Live" },
];

const CONFIRM: Partial<
  Record<AutomationMode, { title: string; body: string; action: string }>
> = {
  approve: {
    title: "Turn on approve?",
    body: "Agents get enrolled and their texts are prepared. Every send waits for your tap on this page, then goes to a real agent from the automated line.",
    action: "Turn on approve",
  },
  live: {
    title: "Go live?",
    body: "Texts go out on their own from the automated line to real agents, inside the line's hours. No tap needed.",
    action: "Go live",
  },
};

export function ModeSwitch({
  automationKey,
  mode,
}: {
  automationKey: string;
  mode: AutomationMode;
}) {
  const [pending, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<AutomationMode | null>(null);

  function apply(next: AutomationMode) {
    startTransition(async () => {
      const res = await setModeAction(automationKey, next);
      if (res.error) toast.error(res.error);
      else toast.success(`Mode: ${next}`);
    });
  }

  function pick(next: AutomationMode) {
    if (next === mode) return;
    if (CONFIRM[next]) setConfirm(next);
    else apply(next);
  }

  const c = confirm ? CONFIRM[confirm] : undefined;
  return (
    <>
      <div
        className="inline-flex rounded-md border p-0.5"
        role="radiogroup"
        aria-label="Mode"
      >
        {MODES.map((m) => (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={mode === m.value}
            disabled={pending}
            onClick={() => pick(m.value)}
            className={cn(
              "rounded px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50",
              mode === m.value
                ? m.value === "off"
                  ? "bg-muted text-foreground"
                  : "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {m.label}
          </button>
        ))}
      </div>
      <AlertDialog
        open={confirm != null}
        onOpenChange={(o) => !o && setConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{c?.title}</AlertDialogTitle>
            <AlertDialogDescription>{c?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirm) apply(confirm);
                setConfirm(null);
              }}
            >
              {c?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
