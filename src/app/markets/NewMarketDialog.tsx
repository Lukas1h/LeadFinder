"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { createMarket } from "./actions";
import type { LineRow, PricingTemplateRow } from "./data";
import { Field } from "./MarketDialog";
import { num } from "./parts";

const NONE = "__none";

/** The "+" on /markets: six fields, everything else inherits; lands on the new market's page. */
export function NewMarketDialog({ templates, lines }: { templates: PricingTemplateRow[]; lines: LineRow[] }) {
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const init = () => ({ label: "", baseName: "", state: "OR", radius: "30", template: "standard", areaCodes: "", lineId: NONE });
  const [f, setF] = useState(init);
  const set = <K extends keyof ReturnType<typeof init>>(k: K, v: string) => setF((p) => ({ ...p, [k]: v }));

  const submit = () =>
    startTransition(async () => {
      const result = await createMarket({
        label: f.label,
        baseName: f.baseName,
        state: f.state,
        radiusMiles: num(f.radius) ?? 30,
        pricingTemplate: f.template,
        areaCodes: f.areaCodes.split(/[\s,]+/).filter(Boolean),
        lineId: f.lineId === NONE ? null : f.lineId,
      });
      // On success the action redirects, so only errors come back.
      if (result?.error) toast.error(result.error);
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setF(init());
        setOpen(next);
      }}
    >
      <Button size="icon" aria-label="New market" onClick={() => setOpen(true)}>
        <Plus />
      </Button>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New market</DialogTitle>
          <DialogDescription>
            Starts as testing with 1 job a week; wording comes from the base town. Edit anything on its page after.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Label" className="sm:col-span-2">
            <Input value={f.label} onChange={(e) => set("label", e.target.value)} placeholder="Bend" autoFocus />
          </Field>
          <Field label="Base town">
            <Input value={f.baseName} onChange={(e) => set("baseName", e.target.value)} placeholder="Bend" />
          </Field>
          <Field label="State">
            <Input value={f.state} maxLength={2} onChange={(e) => set("state", e.target.value.toUpperCase())} />
          </Field>
          <Field label="Radius (miles)">
            <Input inputMode="decimal" value={f.radius} onChange={(e) => set("radius", e.target.value)} />
          </Field>
          <Field label="Pricing template">
            <Select value={f.template} onValueChange={(v) => set("template", v)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {templates.map((t) => (
                  <SelectItem key={t.key} value={t.key}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Area codes (optional)">
            <Input value={f.areaCodes} onChange={(e) => set("areaCodes", e.target.value)} placeholder="541, 458" />
          </Field>
          <Field label="Phone line (optional)">
            <Select value={f.lineId} onValueChange={(v) => set("lineId", v)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>None</SelectItem>
                {lines.map((l) => (
                  <SelectItem key={l.id} value={l.id}>
                    {l.phone}
                    {l.label ? ` · ${l.label}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={isPending}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={isPending || !f.label.trim() || !f.baseName.trim()}>
            {isPending ? "Creating…" : "Create market"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
