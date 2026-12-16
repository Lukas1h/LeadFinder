"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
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
import type { AutomationDetail } from "../data";
import { setEngineActiveAction } from "../actions";

type Kind = "cold_outreach" | "first_reply";

const COPY: Record<Kind, { subject: string; legacy: string }> = {
  cold_outreach: { subject: "cold lead gets", legacy: "template picker" },
  first_reply: { subject: "reply gets", legacy: "rules list" },
};

/** Header controls for cold_outreach / first_reply: legacy on/off switches + "Graph in control". */
export function EngineControls({
  detail,
  kind,
}: {
  detail: AutomationDetail;
  kind: Kind;
}) {
  const [pending, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<boolean | null>(null);
  const copy = COPY[kind];
  const active = detail.engineActive;

  function apply(on: boolean) {
    startTransition(async () => {
      const res = await setEngineActiveAction(detail.key, on);
      if (res.error) toast.error(res.error);
      else toast.success(on ? "Graph in control" : "Back to legacy logic");
    });
  }

  return (
    <div className="flex w-full flex-col gap-3 sm:w-auto sm:min-w-[320px]">
      <Card className="gap-0 py-0">
        <label className="flex items-center gap-3 px-4 py-3">
          <span className="flex-1 text-sm font-medium">Graph in control</span>
          <Switch
            checked={active}
            disabled={pending}
            onCheckedChange={(on) => setConfirm(on)}
          />
        </label>
        {!active && (
          <p className="border-t px-4 py-2 text-xs text-muted-foreground">
            Legacy logic is deciding; this graph isn&apos;t used yet.
          </p>
        )}
      </Card>
      <Card className="gap-0 py-0">
        <div className="px-4 pt-3">
          <h2 className="text-sm font-medium">Switches</h2>
          <p className="text-xs text-muted-foreground">
            Turned on and off where they always were.
          </p>
        </div>
        <ul className="divide-y pt-2">
          {detail.legacySwitches.map((s) => (
            <li
              key={s.market}
              className="flex items-center gap-2 px-4 py-2 text-xs"
            >
              <span className="font-medium text-foreground">{s.label}</span>
              <span className="text-muted-foreground">{s.state}</span>
              <Link
                href={s.href}
                className="ml-auto text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                Change
              </Link>
            </li>
          ))}
          {detail.legacySwitches.length === 0 && (
            <li className="px-4 py-2 text-xs text-muted-foreground">
              No markets.
            </li>
          )}
        </ul>
      </Card>
      <AlertDialog
        open={confirm != null}
        onOpenChange={(o) => !o && setConfirm(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm ? "Put the graph in control?" : "Back to legacy logic?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm
                ? `The graph decides which template each ${copy.subject}. The old rules stop being used.`
                : `Go back to the old ${copy.legacy}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirm != null) apply(confirm);
                setConfirm(null);
              }}
            >
              {confirm ? "Graph in control" : "Use legacy"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
