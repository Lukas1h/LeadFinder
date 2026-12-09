"use client";

import { useState, useTransition } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import {
  AGENT_RELATIONSHIP_STATUSES,
  type ReplyCandidate,
  type ReplyRule,
  type ReplyRuleConditions,
  type ReplyStep,
} from "@/db/schema";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { AutoReplyMarket, LineOption, PresetOption } from "./data";
import { createReplyRule, deleteReplyRule, updateReplyRule } from "./actions";
import { FACTS, WEEKDAYS } from "./summary";

const ANY_VARIANT = "__rotate__";

function Chips<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string }[];
  value: T[] | undefined;
  onChange: (v: T[]) => void;
}) {
  const set = new Set(value ?? []);
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = set.has(o.value);
        return (
          <button
            key={String(o.value)}
            type="button"
            onClick={() => onChange(on ? [...set].filter((x) => x !== o.value) : [...set, o.value])}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
              on ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
            )}
          >
            {o.label}
          </button>
        );
      })}
      {options.length === 0 && <span className="text-xs text-muted-foreground">None available</span>}
    </div>
  );
}

function TriState({ value, onChange }: { value: boolean | undefined; onChange: (v: boolean | undefined) => void }) {
  const opts: { v: boolean | undefined; label: string }[] = [
    { v: undefined, label: "Any" },
    { v: true, label: "Yes" },
    { v: false, label: "No" },
  ];
  return (
    <div className="inline-flex rounded-md border p-0.5">
      {opts.map((o) => (
        <button
          key={o.label}
          type="button"
          onClick={() => onChange(o.v)}
          className={cn(
            "rounded px-2 py-0.5 text-xs",
            value === o.v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label className="text-xs font-medium">{label}</Label>
      {children}
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

const toTime = (m: number | undefined) =>
  m == null ? "" : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const fromTime = (s: string) => {
  if (!s) return undefined;
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
};

export function RuleDialog({
  rule,
  onClose,
  presets,
  lines,
  markets,
  intents,
}: {
  rule: ReplyRule | null;
  onClose: () => void;
  presets: PresetOption[];
  lines: LineOption[];
  markets: AutoReplyMarket[];
  intents: string[];
}) {
  const [pending, startTransition] = useTransition();
  const [name, setName] = useState(rule?.name ?? "");
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [conditions, setConditions] = useState<ReplyRuleConditions>(rule?.conditions ?? {});
  const [candidates, setCandidates] = useState<ReplyCandidate[]>(rule?.candidates ?? []);
  const [handoff, setHandoff] = useState(rule?.handoff ?? false);
  const [stopAfter, setStopAfter] = useState(rule?.stopAfter ?? false);
  const [notes, setNotes] = useState(rule?.notes ?? "");

  const setCond = <K extends keyof ReplyRuleConditions>(k: K, v: ReplyRuleConditions[K]) =>
    setConditions((c) => {
      const next = { ...c, [k]: v };
      if (v === undefined) delete next[k];
      return next;
    });

  const smsPresets = presets.filter((p) => p.channel === "sms");
  const emailPresets = presets.filter((p) => p.channel === "email");
  const coldVariantOptions = presets
    .filter((p) => conditions.coldPresetIds?.includes(p.id))
    .flatMap((p) => p.variants.map((v) => ({ value: v.id, label: `${p.name}: ${v.label}` })));

  const updateCandidate = (i: number, c: ReplyCandidate) =>
    setCandidates((cs) => cs.map((x, j) => (j === i ? c : x)));

  function save() {
    const input = {
      name,
      enabled,
      conditions,
      candidates,
      handoff,
      stopAfter,
      notes: notes || null,
    };
    startTransition(async () => {
      const res = rule ? await updateReplyRule(rule.id, input) : await createReplyRule(input);
      if (res.error) toast.error(res.error);
      else {
        toast.success(rule ? "Rule saved" : "Rule added");
        onClose();
      }
    });
  }

  function remove() {
    if (!rule || !confirm(`Delete "${rule.name}"?`)) return;
    startTransition(async () => {
      const res = await deleteReplyRule(rule.id);
      if (res.error) toast.error(res.error);
      else onClose();
    });
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{rule ? "Edit rule" : "New rule"}</DialogTitle>
          <DialogDescription>Every set condition must match. Unset means any.</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Said send examples" />
            </Field>
            <Field label="Enabled">
              <Switch checked={enabled} onCheckedChange={setEnabled} />
            </Field>
          </div>
          <Field label="Flow step" hint="Only the first reply to a cold text is answered for now.">
            <Input value={rule?.flowStep ?? "first_reply"} readOnly disabled />
          </Field>

          <div className="flex flex-col gap-4 rounded-lg border p-4">
            <h3 className="text-sm font-semibold">Conditions</h3>
            <Field label="Intent">
              <Chips
                options={intents.map((x) => ({ value: x, label: x }))}
                value={conditions.intents}
                onChange={(v) => setCond("intents", v.length ? v : undefined)}
              />
            </Field>
            <Field label="Market">
              <Chips
                options={markets.map((m) => ({ value: m.key, label: m.label }))}
                value={conditions.markets}
                onChange={(v) => setCond("markets", v.length ? v : undefined)}
              />
            </Field>
            <Field label="Line">
              <Chips
                options={lines.map((l) => ({ value: l.id, label: l.label }))}
                value={conditions.lineIds}
                onChange={(v) => setCond("lineIds", v.length ? v : undefined)}
              />
            </Field>
            <Field label="Cold template they got">
              <Chips
                options={smsPresets.map((p) => ({ value: p.id, label: p.name }))}
                value={conditions.coldPresetIds}
                onChange={(v) => {
                  setCond("coldPresetIds", v.length ? v : undefined);
                  // Drop variants whose template was deselected.
                  const keep = presets.filter((p) => v.includes(p.id)).flatMap((p) => p.variants.map((x) => x.id));
                  const vs = (conditions.coldVariantIds ?? []).filter((id) => keep.includes(id));
                  setCond("coldVariantIds", vs.length ? vs : undefined);
                }}
              />
            </Field>
            {coldVariantOptions.length > 0 && (
              <Field label="Cold variant they got">
                <Chips
                  options={coldVariantOptions}
                  value={conditions.coldVariantIds}
                  onChange={(v) => setCond("coldVariantIds", v.length ? v : undefined)}
                />
              </Field>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
              {FACTS.map((f) => (
                <div key={f.key} className="flex items-center justify-between gap-2">
                  <span className="text-xs capitalize">{f.label}</span>
                  <TriState
                    value={conditions[f.key] as boolean | undefined}
                    onChange={(v) => setCond(f.key, v as never)}
                  />
                </div>
              ))}
            </div>
            <Field label="Weekdays" hint="In the line's time zone.">
              <Chips
                options={WEEKDAYS.map((d, i) => ({ value: i, label: d }))}
                value={conditions.weekdays}
                onChange={(v) => setCond("weekdays", v.length ? [...v].sort() : undefined)}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="From (local time)">
                <Input
                  type="time"
                  value={toTime(conditions.localMinuteFrom)}
                  onChange={(e) => setCond("localMinuteFrom", fromTime(e.target.value))}
                />
              </Field>
              <Field label="To (local time)">
                <Input
                  type="time"
                  value={toTime(conditions.localMinuteTo)}
                  onChange={(e) => setCond("localMinuteTo", fromTime(e.target.value))}
                />
              </Field>
              <Field label="Replied within (min)">
                <Input
                  type="number"
                  min={1}
                  value={conditions.maxReplyMinutes ?? ""}
                  onChange={(e) =>
                    setCond("maxReplyMinutes", e.target.value ? Math.max(1, Math.round(Number(e.target.value))) : undefined)
                  }
                />
              </Field>
            </div>
          </div>

          <div className="flex flex-col gap-3 rounded-lg border p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">Candidates</h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setCandidates((cs) => [...cs, { label: "", steps: [] }])}
              >
                <Plus />
                Candidate
              </Button>
            </div>
            {candidates.length === 0 && (
              <p className="text-xs text-muted-foreground">No candidates: this rule only hands off or stops.</p>
            )}
            {candidates.map((c, i) => (
              <CandidateEditor
                key={i}
                candidate={c}
                onChange={(next) => updateCandidate(i, next)}
                onRemove={() => setCandidates((cs) => cs.filter((_, j) => j !== i))}
                smsPresets={smsPresets}
                emailPresets={emailPresets}
              />
            ))}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center justify-between gap-2 rounded-lg border p-3">
              <span className="text-sm">
                Handoff
                <span className="block text-[11px] text-muted-foreground">Send the reply to you instead.</span>
              </span>
              <Switch checked={handoff} onCheckedChange={setHandoff} />
            </label>
            <label className="flex items-center justify-between gap-2 rounded-lg border p-3">
              <span className="text-sm">
                Stop after
                <span className="block text-[11px] text-muted-foreground">Don&apos;t check later rules.</span>
              </span>
              <Switch checked={stopAfter} onCheckedChange={setStopAfter} />
            </label>
          </div>

          <Field label="Notes">
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
          </Field>
        </div>

        <DialogFooter className="sm:justify-between">
          {rule ? (
            <Button type="button" variant="ghost" className="text-destructive" onClick={remove} disabled={pending}>
              <Trash2 />
              Delete
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="button" onClick={save} disabled={pending || !name.trim()}>
              {rule ? "Save" : "Add rule"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CandidateEditor({
  candidate,
  onChange,
  onRemove,
  smsPresets,
  emailPresets,
}: {
  candidate: ReplyCandidate;
  onChange: (c: ReplyCandidate) => void;
  onRemove: () => void;
  smsPresets: PresetOption[];
  emailPresets: PresetOption[];
}) {
  const setStep = (i: number, s: ReplyStep) =>
    onChange({ ...candidate, steps: candidate.steps.map((x, j) => (j === i ? s : x)) });
  const moveStep = (i: number, by: -1 | 1) => {
    const steps = [...candidate.steps];
    const j = i + by;
    if (j < 0 || j >= steps.length) return;
    [steps[i], steps[j]] = [steps[j], steps[i]];
    onChange({ ...candidate, steps });
  };
  const addStep = (type: ReplyStep["type"]) => {
    const step: ReplyStep =
      type === "set_status"
        ? { type, relationshipStatus: "interested" }
        : type === "wait"
          ? { type, minutes: 10 }
          : { type, presetId: (type === "text" ? smsPresets : emailPresets)[0]?.id ?? "", variantId: null };
    onChange({ ...candidate, steps: [...candidate.steps, step] });
  };

  return (
    <div className="flex flex-col gap-2 rounded-md bg-muted/40 p-3">
      <div className="flex items-center gap-2">
        <Input
          value={candidate.label}
          onChange={(e) => onChange({ ...candidate, label: e.target.value })}
          placeholder="Label, e.g. Portfolio link"
          className="h-8"
        />
        <Button type="button" variant="ghost" size="icon" className="size-8" onClick={onRemove} aria-label="Remove candidate">
          <X className="size-4" />
        </Button>
      </div>
      {candidate.steps.map((step, i) => {
        const options = step.type === "text" ? smsPresets : step.type === "email" ? emailPresets : [];
        const preset = step.type === "text" || step.type === "email" ? options.find((p) => p.id === step.presetId) : undefined;
        return (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <span className="w-12 shrink-0 text-xs text-muted-foreground">
              {i + 1}.{" "}
              {step.type === "text"
                ? "Text"
                : step.type === "email"
                  ? "Email"
                  : step.type === "wait"
                    ? "Wait"
                    : "Status"}
            </span>
            {step.type === "wait" ? (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Input
                  type="number"
                  min={1}
                  max={10080}
                  value={step.minutes}
                  onChange={(e) => {
                    const minutes = Math.max(1, Math.min(10080, Math.round(Number(e.target.value) || 1)));
                    setStep(i, { type: "wait", minutes });
                  }}
                  className="h-8 w-24"
                  aria-label="Wait minutes"
                />
                min
              </div>
            ) : step.type === "set_status" ? (
              <Select
                value={step.relationshipStatus}
                onValueChange={(v) => setStep(i, { type: "set_status", relationshipStatus: v })}
              >
                <SelectTrigger size="sm" className="min-w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AGENT_RELATIONSHIP_STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <>
                <Select
                  value={step.presetId || undefined}
                  onValueChange={(v) => setStep(i, { type: step.type, presetId: v, variantId: null })}
                >
                  <SelectTrigger size="sm" className="min-w-44">
                    <SelectValue placeholder="Template" />
                  </SelectTrigger>
                  <SelectContent>
                    {options.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {preset && preset.variants.length > 0 && (
                  <Select
                    value={step.variantId ?? ANY_VARIANT}
                    onValueChange={(v) =>
                      setStep(i, { type: step.type, presetId: step.presetId, variantId: v === ANY_VARIANT ? null : v })
                    }
                  >
                    <SelectTrigger size="sm" className="min-w-36">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY_VARIANT}>Rotate variants</SelectItem>
                      {preset.variants.map((v) => (
                        <SelectItem key={v.id} value={v.id}>
                          {v.label}
                          {v.market ? ` · ${v.market}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </>
            )}
            <div className="ml-auto flex">
              <Button type="button" variant="ghost" size="icon" className="size-7" onClick={() => moveStep(i, -1)} disabled={i === 0} aria-label="Step up">
                <ArrowUp className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                onClick={() => moveStep(i, 1)}
                disabled={i === candidate.steps.length - 1}
                aria-label="Step down"
              >
                <ArrowDown className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                onClick={() => onChange({ ...candidate, steps: candidate.steps.filter((_, j) => j !== i) })}
                aria-label="Remove step"
              >
                <X className="size-3.5" />
              </Button>
            </div>
          </div>
        );
      })}
      <div className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => addStep("text")}>
          + Text template
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => addStep("email")}>
          + Email template
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => addStep("set_status")}>
          + Set status
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => addStep("wait")}>
          + Wait
        </Button>
      </div>
    </div>
  );
}
