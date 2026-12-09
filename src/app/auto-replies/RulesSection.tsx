"use client";

import { useState, useTransition } from "react";
import { ArrowDown, ArrowUp, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import type { ReplyRule } from "@/db/schema";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { AutoReplyMarket, LineOption, PresetOption } from "./data";
import { reorderReplyRules, setReplyRuleEnabled } from "./actions";
import { summarizeCandidate, summarizeConditions } from "./summary";
import { RuleDialog } from "./RuleDialog";

export function RulesSection({
  rules,
  presets,
  lines,
  markets,
  intents,
}: {
  rules: ReplyRule[];
  presets: PresetOption[];
  lines: LineOption[];
  markets: AutoReplyMarket[];
  intents: string[];
}) {
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState<ReplyRule | "new" | null>(null);
  const marketLabels = Object.fromEntries(markets.map((m) => [m.key, m.label]));

  function move(index: number, by: -1 | 1) {
    const ids = rules.map((r) => r.id);
    const j = index + by;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    startTransition(async () => {
      const res = await reorderReplyRules(ids);
      if (res.error) toast.error(res.error);
    });
  }

  function toggle(rule: ReplyRule, enabled: boolean) {
    startTransition(async () => {
      const res = await setReplyRuleEnabled(rule.id, enabled);
      if (res.error) toast.error(res.error);
    });
  }

  return (
    <section>
      <div className="mb-3 flex items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Rules</h2>
          <p className="text-xs text-muted-foreground">
            Walked top to bottom. Every matching rule adds its candidates; handoff sends the reply to you; stop after
            ends the walk.
          </p>
        </div>
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus />
          New rule
        </Button>
      </div>

      <Card className="divide-y gap-0 py-0">
        {rules.map((rule, i) => (
          <div key={rule.id} className={cn("flex gap-3 px-4 py-3", !rule.enabled && "opacity-60")}>
            <div className="flex flex-col">
              <Button
                variant="ghost"
                size="icon"
                className="size-6"
                disabled={pending || i === 0}
                onClick={() => move(i, -1)}
                aria-label="Move up"
              >
                <ArrowUp className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-6"
                disabled={pending || i === rules.length - 1}
                onClick={() => move(i, 1)}
                aria-label="Move down"
              >
                <ArrowDown className="size-3.5" />
              </Button>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs tabular-nums text-muted-foreground">{i + 1}.</span>
                <span className="font-medium text-sm">{rule.name}</span>
                {rule.handoff && <Badge variant="outline">Handoff</Badge>}
                {rule.stopAfter && <Badge variant="outline">Stop after</Badge>}
              </div>
              <p className="mt-0.5 text-sm text-muted-foreground">
                {summarizeConditions(rule.conditions, { markets: marketLabels, lines, presets })}
              </p>
              {rule.candidates.length > 0 && (
                <ul className="mt-1 flex flex-col gap-0.5 text-sm">
                  {rule.candidates.map((c, ci) => (
                    <li key={ci}>
                      <span className="font-medium">{c.label}:</span>{" "}
                      <span className="text-muted-foreground">{summarizeCandidate(c, presets)}</span>
                    </li>
                  ))}
                </ul>
              )}
              {rule.notes && <p className="mt-1 text-xs italic text-muted-foreground">{rule.notes}</p>}
            </div>
            <div className="flex shrink-0 items-start gap-2">
              <Switch
                checked={rule.enabled}
                disabled={pending}
                onCheckedChange={(v) => toggle(rule, v)}
                aria-label={rule.enabled ? "Disable rule" : "Enable rule"}
              />
              <Button variant="ghost" size="icon" className="size-7" onClick={() => setEditing(rule)} aria-label="Edit">
                <Pencil className="size-3.5" />
              </Button>
            </div>
          </div>
        ))}
        {rules.length === 0 && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            No rules yet. With none, every reply is flagged for you.
          </p>
        )}
      </Card>

      {editing && (
        <RuleDialog
          rule={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          presets={presets}
          lines={lines}
          markets={markets}
          intents={intents}
        />
      )}
    </section>
  );
}
