"use client";

import { Fragment, useState, useTransition } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { formatPhone } from "@/lib/format";
import type { SimulateResult, SpecIssue } from "@/lib/automations/spec";
import type { AutomationDetail, RunRow } from "../data";
import { saveSpecAction, simulateAction, validateSpecAction } from "../actions";
import { ApprovalList } from "./ApprovalList";
import { FlowGraph } from "./FlowGraph";
import { EngineControls } from "./EngineSwitch";
import { ModeSwitch } from "./ModeSwitch";
import { Parts, Pill, TraceTimeline, when } from "./shared";

export function AutomationView({ detail }: { detail: AutomationDetail }) {
  const original = detail.current?.yaml ?? "";
  const [yaml, setYaml] = useState(original);
  const edited = yaml !== original;
  const kind = detail.kind;
  const legacyKind =
    kind === "cold_outreach" || kind === "first_reply" ? kind : null;

  return (
    <div className="mt-3 flex flex-col gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {detail.name}
          </h1>
          {detail.description && (
            <p className="mt-1 text-sm text-muted-foreground">
              {detail.description}
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {detail.current ? `v${detail.current.version}` : "no version"}
            {detail.source ? ` · ${detail.source.label}` : ""}
          </p>
        </div>
        {legacyKind ? (
          <EngineControls detail={detail} kind={legacyKind} />
        ) : (
          <ModeSwitch automationKey={detail.key} mode={detail.mode} />
        )}
      </header>

      <Tabs defaultValue="graph">
        <TabsList>
          <TabsTrigger value="graph">Graph</TabsTrigger>
          <TabsTrigger value="yaml">YAML{edited ? " •" : ""}</TabsTrigger>
          {!legacyKind && <TabsTrigger value="simulate">Simulate</TabsTrigger>}
          <TabsTrigger value="runs">Runs</TabsTrigger>
          <TabsTrigger value="versions">Versions</TabsTrigger>
        </TabsList>
        <TabsContent value="graph" className="mt-2">
          <FlowGraph detail={detail} />
        </TabsContent>
        <TabsContent value="yaml" className="mt-2">
          <YamlTab
            automationKey={detail.key}
            yaml={yaml}
            setYaml={setYaml}
            original={original}
            live={legacyKind != null && detail.engineActive}
          />
        </TabsContent>
        {!legacyKind && (
          <TabsContent value="simulate" className="mt-2">
            <SimulateTab
              automationKey={detail.key}
              text={edited ? yaml : undefined}
            />
          </TabsContent>
        )}
        <TabsContent value="runs" className="mt-2 flex flex-col gap-6">
          {detail.approvals.length > 0 && (
            <ApprovalList approvals={detail.approvals} showAutomation={false} />
          )}
          <RunsTable
            runs={detail.recentRuns}
            title={
              kind === "cold_outreach"
                ? "Recent cold texts"
                : kind === "first_reply"
                  ? "Recent auto replies"
                  : undefined
            }
          />
          {legacyKind && (
            <p className="text-xs text-muted-foreground">
              Graph-vs-legacy equivalence is checked by scripts, not simulated
              here.
            </p>
          )}
        </TabsContent>
        <TabsContent value="versions" className="mt-2">
          <Card className="divide-y gap-0 py-0">
            {detail.versions.map((v) => (
              <div
                key={v.id}
                className="flex flex-wrap items-baseline gap-x-2 px-4 py-2.5 text-sm"
              >
                <span className="font-medium tabular-nums">v{v.version}</span>
                {v.id === detail.current?.id && <Pill value="current" />}
                <span className="text-xs text-muted-foreground">
                  {when(v.createdAt)} · {v.createdBy}
                </span>
                {v.note && (
                  <span className="w-full text-xs text-muted-foreground">
                    {v.note}
                  </span>
                )}
              </div>
            ))}
            {detail.versions.length === 0 && (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                No versions.
              </p>
            )}
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function IssueList({ issues }: { issues: SpecIssue[] }) {
  if (!issues.length) return null;
  return (
    <Card className="divide-y gap-0 py-0">
      {issues.map((i, n) => (
        <p key={n} className="px-4 py-2 text-xs">
          <span className="font-mono text-foreground">
            {i.path || "(root)"}
          </span>{" "}
          <span className="text-muted-foreground">{i.message}</span>
        </p>
      ))}
    </Card>
  );
}

function YamlTab({
  automationKey,
  yaml,
  setYaml,
  original,
  live,
}: {
  automationKey: string;
  yaml: string;
  setYaml: (s: string) => void;
  original: string;
  live: boolean;
}) {
  const [note, setNote] = useState("");
  const [issues, setIssues] = useState<SpecIssue[]>([]);
  const [checked, setChecked] = useState(false);
  const [pending, startTransition] = useTransition();

  function validate() {
    startTransition(async () => {
      const res = await validateSpecAction(automationKey, yaml);
      if (res.error && !res.issues?.length) toast.error(res.error);
      setIssues(res.issues ?? []);
      setChecked(true);
    });
  }

  function save() {
    startTransition(async () => {
      const res = await saveSpecAction(automationKey, yaml, note);
      setIssues(res.issues ?? []);
      setChecked(true);
      if (res.error || res.issues?.length)
        toast.error(res.error ?? "Spec has issues");
      else {
        toast.success(`Saved v${res.version}`);
        setNote("");
      }
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        value={yaml}
        onChange={(e) => {
          setYaml(e.target.value);
          setChecked(false);
        }}
        spellCheck={false}
        className="min-h-[480px] font-mono text-xs leading-relaxed"
      />
      {live && (
        <p className="text-xs font-medium text-foreground">
          Saving changes what goes out live.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="What changed (note for this version)"
          className="max-w-sm"
        />
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={validate}
        >
          Validate
        </Button>
        <Button
          size="sm"
          disabled={pending || yaml === original}
          onClick={save}
        >
          Save new version
        </Button>
        {yaml !== original && (
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => setYaml(original)}
          >
            Revert
          </Button>
        )}
      </div>
      {checked && issues.length === 0 && (
        <p className="text-xs text-muted-foreground">No issues.</p>
      )}
      <IssueList issues={issues} />
    </div>
  );
}

const OUTCOMES = [
  "would_send",
  "would_wait",
  "would_handoff",
  "ends",
  "skipped",
  "error",
] as const;

function SimulateTab({
  automationKey,
  text,
}: {
  automationKey: string;
  text?: string;
}) {
  const [result, setResult] = useState<SimulateResult | null>(null);
  const [issues, setIssues] = useState<SpecIssue[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [pending, startTransition] = useTransition();

  function run() {
    startTransition(async () => {
      const res = await simulateAction(automationKey, text);
      setIssues(res.issues ?? []);
      if (res.error && !res.issues?.length) toast.error(res.error);
      setResult(res.result ?? null);
      setOpen(null);
    });
  }

  const counts = result
    ? OUTCOMES.map(
        (o) => [o, result.items.filter((i) => i.outcome === o).length] as const,
      ).filter(([, n]) => n > 0)
    : [];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={pending} onClick={run}>
          {pending ? "Simulating…" : "Simulate"}
        </Button>
        <span className="text-xs text-muted-foreground">
          Dry run against today&apos;s agents
          {text != null ? " using your unsaved YAML" : ""}. Nothing is sent or
          saved.
        </span>
      </div>
      <IssueList issues={issues} />
      {result && (
        <>
          <p className="text-xs tabular-nums text-muted-foreground">
            {result.scanned} scanned ·{" "}
            {counts
              .map(([o, n]) => `${n} ${o.replace(/_/g, " ")}`)
              .join(" · ") || "no items"}
          </p>
          <Card className="divide-y gap-0 py-0">
            {result.items.map((it, i) => (
              <div key={i}>
                <button
                  type="button"
                  onClick={() => setOpen(open === i ? null : i)}
                  className="flex w-full flex-col gap-0.5 px-4 py-2.5 text-left hover:bg-muted/50"
                >
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-medium">{it.agentName}</span>
                    <span className="text-xs text-muted-foreground">
                      {it.label}
                    </span>
                    <Pill value={it.outcome} className="ml-auto" />
                  </div>
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {it.path.join(" → ")}
                  </p>
                  {it.reason && (
                    <p className="text-xs text-muted-foreground/80">
                      {it.reason}
                    </p>
                  )}
                </button>
                {open === i && (
                  <div className="max-w-md px-4 pb-3">
                    <Parts parts={it.parts} feed={it.feed} />
                  </div>
                )}
              </div>
            ))}
            {result.items.length === 0 && (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                No agents matched.
              </p>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

function RunsTable({
  runs,
  title = "Recent runs",
}: {
  runs: RunRow[];
  title?: string;
}) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section>
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <p className="mb-3 text-xs text-muted-foreground">
        The last 100. Tap one for its messages and trace.
      </p>
      <Card className="divide-y gap-0 py-0">
        {runs.map((r) => (
          <Fragment key={r.id}>
            <button
              type="button"
              onClick={() => setOpen(open === r.id ? null : r.id)}
              className="flex w-full flex-col gap-0.5 px-4 py-2.5 text-left hover:bg-muted/50"
            >
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium">
                  {r.agentName || formatPhone(r.handle) || r.handle}
                </span>
                <span className="text-xs text-muted-foreground">
                  {r.label}
                  {r.cursor ? ` · at ${r.cursor}` : ""} ·{" "}
                  {r.scheduledFor
                    ? `for ${when(r.scheduledFor)}`
                    : when(r.createdAt)}
                </span>
                <Pill value={r.status} className="ml-auto" />
              </div>
              {r.reason && (
                <p className="line-clamp-1 text-xs text-muted-foreground/80">
                  {r.reason}
                </p>
              )}
            </button>
            {open === r.id && (
              <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2">
                <Parts parts={r.parts} feed={r.feed} />
                <div className="flex flex-col gap-2">
                  <TraceTimeline trace={r.trace} />
                  {r.inboxHref && (
                    <Link
                      href={r.inboxHref}
                      className="text-xs text-muted-foreground underline-offset-2 hover:underline"
                    >
                      Open thread
                    </Link>
                  )}
                </div>
              </div>
            )}
          </Fragment>
        ))}
        {runs.length === 0 && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            No runs yet.
          </p>
        )}
      </Card>
    </section>
  );
}
