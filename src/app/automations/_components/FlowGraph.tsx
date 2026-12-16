"use client";

import "@xyflow/react/dist/style.css";
import { useMemo, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import * as dagre from "@dagrejs/dagre";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import {
  nodeEdges,
  specFacts,
  type AutomationNode,
  type Condition,
  type FactDef,
  type TemplateRef,
} from "@/lib/automations/spec";
import { describeNode } from "@/lib/automations/interpreter";
import { describeCondition } from "@/lib/automations/conditions";
import type { AutomationDetail } from "../data";

const W = 220;
const H = 64;
const TRIGGER_ID = "__trigger";

type Kind = AutomationNode["type"] | "trigger";
type StepData = {
  kind: Kind;
  id: string;
  title: string;
  subtitle: string;
  parked: number;
};
type StepNode = Node<StepData, "step">;

/** Restrained per-type styling: shape and border weight, not colour. */
const KIND_STYLE: Record<Kind, string> = {
  trigger: "rounded-full border-dashed bg-muted/40",
  filter: "rounded-md border-dashed",
  send: "rounded-md border-foreground/60 border-2",
  wait: "rounded-md bg-muted/40",
  set_status: "rounded-md",
  handoff: "rounded-md border-amber-500/50",
  end: "rounded-full bg-muted text-muted-foreground",
  choose: "rounded-md border-double border-[3px] border-foreground/50",
};

const refText = (m: TemplateRef) =>
  m.fromFact !== undefined ? `template from ${m.fromFact}` : m.template;

function waitText(n: {
  days?: number;
  hours?: number;
  minutes?: number;
}): string {
  return [
    n.days ? `${n.days}d` : "",
    n.hours ? `${n.hours}h` : "",
    n.minutes ? `${n.minutes}m` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function StepNodeView({ data, selected }: NodeProps<StepNode>) {
  return (
    <div
      className={cn(
        "relative flex h-[64px] w-[220px] flex-col justify-center border bg-card px-3 text-left shadow-xs",
        KIND_STYLE[data.kind],
        selected && "ring-2 ring-ring/50",
      )}
    >
      {data.kind !== "trigger" && (
        <Handle type="target" position={Position.Top} className="!opacity-0" />
      )}
      <div className="flex items-center gap-1.5">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
          {data.kind === "choose" ? "Choose" : data.kind.replace("_", " ")}
        </span>
        <span className="truncate font-mono text-[10px] text-muted-foreground/70">
          {data.id === TRIGGER_ID ? "" : data.id}
        </span>
      </div>
      <p className="truncate text-xs font-medium text-foreground">
        {data.title}
      </p>
      {data.subtitle && (
        <p className="truncate text-[11px] text-muted-foreground">
          {data.subtitle}
        </p>
      )}
      {data.parked > 0 && (
        <span className="absolute -right-2 -top-2 rounded-full border bg-background px-1.5 text-[10px] tabular-nums text-foreground">
          {data.parked}
        </span>
      )}
      {data.kind !== "end" && data.kind !== "handoff" && (
        <Handle
          type="source"
          position={Position.Bottom}
          className="!opacity-0"
        />
      )}
    </div>
  );
}

const nodeTypes = { step: StepNodeView };

function nodeTitle(
  id: string,
  n: AutomationNode,
): { title: string; subtitle: string } {
  const title = n.label ?? id;
  switch (n.type) {
    case "send":
      return { title, subtitle: n.messages.map(refText).join(" + ") };
    case "wait":
      return { title, subtitle: waitText(n) };
    case "choose":
      return { title, subtitle: `AI picks 1 of ${n.candidates.length}` };
    case "set_status":
      return { title, subtitle: `→ ${n.status}` };
    case "handoff":
      return { title, subtitle: n.reason };
    default:
      return { title, subtitle: "" };
  }
}

function conditionFacts(c: Condition, out = new Set<string>()): Set<string> {
  if ("fact" in c) out.add(c.fact);
  else if ("all" in c) c.all.forEach((x) => conditionFacts(x, out));
  else if ("any" in c) c.any.forEach((x) => conditionFacts(x, out));
  else conditionFacts(c.not, out);
  return out;
}

export function FlowGraph({ detail }: { detail: AutomationDetail }) {
  const spec = detail.current?.spec;
  const [selected, setSelected] = useState<string | null>(null);

  const parked = useMemo(() => {
    const seen = new Map<string, string | null>();
    for (const r of [...detail.approvals, ...detail.recentRuns]) {
      if (["awaiting_approval", "scheduled", "waiting"].includes(r.status))
        seen.set(r.id, r.cursor);
    }
    const counts: Record<string, number> = {};
    for (const cursor of seen.values())
      if (cursor) counts[cursor] = (counts[cursor] ?? 0) + 1;
    return counts;
  }, [detail.approvals, detail.recentRuns]);

  const { nodes, edges } = useMemo(() => {
    if (!spec) return { nodes: [] as StepNode[], edges: [] as Edge[] };
    const l = spec.limits;
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: "TB", nodesep: 40, ranksep: 56 });
    g.setDefaultEdgeLabel(() => ({}));

    const raw: StepNode[] = [
      {
        id: TRIGGER_ID,
        type: "step",
        position: { x: 0, y: 0 },
        data: {
          kind: "trigger",
          id: TRIGGER_ID,
          title: detail.source?.label ?? spec.trigger.source,
          subtitle: `${l.maxEnrollPerDay}/day · quiet ${l.quietDays}d · once per ${l.once}`,
          parked: 0,
        },
      },
    ];
    const rawEdges: Edge[] = [
      {
        id: `${TRIGGER_ID}->${spec.start}`,
        source: TRIGGER_ID,
        target: spec.start,
        markerEnd: { type: MarkerType.ArrowClosed },
      },
    ];
    for (const [id, n] of Object.entries(spec.nodes)) {
      raw.push({
        id,
        type: "step",
        position: { x: 0, y: 0 },
        data: {
          kind: n.type,
          id,
          ...nodeTitle(id, n),
          parked: parked[id] ?? 0,
        },
      });
      for (const e of nodeEdges(n)) {
        rawEdges.push({
          id: `${id}-${e.label}->${e.to}`,
          source: id,
          target: e.to,
          label: e.label === "next" ? undefined : e.label,
          labelStyle: { fontSize: 11, fill: "var(--muted-foreground)" },
          labelBgStyle: { fill: "var(--background)" },
          markerEnd: { type: MarkerType.ArrowClosed },
        });
      }
    }
    for (const n of raw) g.setNode(n.id, { width: W, height: H });
    for (const e of rawEdges)
      if (spec.nodes[e.target] || e.target === TRIGGER_ID)
        g.setEdge(e.source, e.target);
    dagre.layout(g);
    const positioned = raw.map((n) => {
      const p = g.node(n.id);
      return p ? { ...n, position: { x: p.x - W / 2, y: p.y - H / 2 } } : n;
    });
    return { nodes: positioned, edges: rawEdges };
  }, [spec, detail.source, parked]);

  if (!spec)
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        No version saved yet.
      </p>
    );

  return (
    <>
      <div className="h-[520px] w-full overflow-hidden rounded-xl border bg-background">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          fitView
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, n) => setSelected(n.id)}
          onPaneClick={() => setSelected(null)}
        >
          <Background gap={20} size={1} />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      <Sheet
        open={selected != null}
        onOpenChange={(o) => !o && setSelected(null)}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          {selected && (
            <NodeDetail
              id={selected}
              detail={detail}
              parked={parked[selected] ?? 0}
            />
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

function NodeDetail({
  id,
  detail,
  parked,
}: {
  id: string;
  detail: AutomationDetail;
  parked: number;
}) {
  const spec = detail.current!.spec;
  const allFacts: FactDef[] = [
    ...detail.baseFacts,
    ...(detail.source?.facts ?? []),
  ];

  if (id === TRIGGER_ID) {
    const used = new Set(specFacts(spec));
    return (
      <>
        <SheetHeader>
          <SheetTitle>
            Trigger: {detail.source?.label ?? spec.trigger.source}
          </SheetTitle>
          <SheetDescription>{detail.source?.description}</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-6 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">Scans every</dt>
            <dd>{spec.trigger.everyMinutes} min</dd>
            <dt className="text-muted-foreground">Max per day</dt>
            <dd>{spec.limits.maxEnrollPerDay}</dd>
            <dt className="text-muted-foreground">Quiet days</dt>
            <dd>{spec.limits.quietDays}</dd>
            <dt className="text-muted-foreground">Once per</dt>
            <dd>{spec.limits.once}</dd>
            <dt className="text-muted-foreground">Markets</dt>
            <dd>
              {spec.limits.markets.length
                ? spec.limits.markets.join(", ")
                : "all with an automated line"}
            </dd>
            {Object.entries(spec.trigger.params ?? {}).map(([k, v]) => (
              <FragmentRow
                key={k}
                k={k}
                v={Array.isArray(v) ? v.join(", ") : String(v)}
              />
            ))}
          </dl>
          <FactList
            title="Facts used"
            facts={allFacts.filter((f) => used.has(f.name))}
          />
        </div>
      </>
    );
  }

  const node = spec.nodes[id];
  if (!node) return null;
  return (
    <>
      <SheetHeader>
        <SheetTitle>{node.label ?? id}</SheetTitle>
        <SheetDescription>
          <span className="font-mono">{id}</span> ·{" "}
          {node.type.replace("_", " ")}
          {parked > 0 ? ` · ${parked} parked here` : ""}
        </SheetDescription>
      </SheetHeader>
      <div className="flex flex-col gap-4 px-4 pb-6 text-sm">
        <p>{describeNode(node)}</p>
        {node.note && (
          <p className="text-xs text-muted-foreground">{node.note}</p>
        )}
        {node.type === "filter" && (
          <>
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Condition
              </h3>
              <p className="font-mono text-xs">
                {describeCondition(node.when)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                yes → {node.yes} · no → {node.no}
              </p>
            </div>
            <FactList
              title="Facts"
              facts={(() => {
                const used = conditionFacts(node.when);
                return allFacts.filter((f) => used.has(f.name));
              })()}
            />
          </>
        )}
        {node.type === "send" && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Templates
            </h3>
            <ol className="list-decimal pl-5 text-xs">
              {node.messages.map((m, i) => (
                <li key={i}>{refText(m)}</li>
              ))}
            </ol>
            {node.feed && (
              <p className="mt-2 text-xs text-muted-foreground">
                Feed: {node.feed}
              </p>
            )}
          </div>
        )}
        {node.type === "wait" && (
          <p className="text-xs text-muted-foreground">
            Waits {waitText(node)}.
          </p>
        )}
        {node.type === "choose" && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Candidates
            </h3>
            <ul className="flex flex-col gap-1 text-xs">
              {node.candidates.map((c, i) => (
                <li key={i}>
                  {c.label}{" "}
                  <span className="font-mono text-muted-foreground">
                    → {c.next}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-muted-foreground">
              Each candidate&apos;s templates are rendered; the AI picks the
              most natural one or flags you. It never writes text.
            </p>
          </div>
        )}
      </div>
    </>
  );
}

function FragmentRow({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{k}</dt>
      <dd>{v}</dd>
    </>
  );
}

function FactList({ title, facts }: { title: string; facts: FactDef[] }) {
  if (!facts.length) return null;
  return (
    <div>
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      <ul className="flex flex-col gap-1.5">
        {facts.map((f) => (
          <li key={f.name} className="text-xs">
            <span className="font-mono text-foreground">{f.name}</span>{" "}
            <span className="text-muted-foreground">
              ({f.type}) {f.description}
              {f.values?.length ? ` · ${f.values.join(", ")}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
