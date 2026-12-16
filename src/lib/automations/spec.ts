import { z } from "zod";
import type { FeedRenderInput } from "@/lib/feedTemplates";

/**
 * The automation spec: the JSON (shown as YAML on the dashboard) that wires
 * code-defined nodes into a graph. This file is the contract between the
 * engine (interpreter.ts, runtime.ts), the sources (sources/), the dashboard
 * (app/automations/) and anyone — Lukas or an agent — writing a spec.
 * docs/AUTOMATIONS.md explains the design.
 *
 * Rules the format itself enforces:
 * - Sends are templates only: a send names message_presets by system_key
 *   (falling back to name). Nothing in a spec can carry free text that gets
 *   sent, and there is no "run code" node.
 * - The graph is a DAG: a run walks forward from `start` until it parks on a
 *   send (approval / schedule) or a wait, or reaches an end/handoff.
 * - Any inbound text from the agent ends the run (status "replied"); that is
 *   the engine's rule, not a node, so a spec cannot opt out of it.
 *
 * Kept free of DB/Next imports so the pure interpreter and its tests
 * (scripts/automation-engine.test.mts) can use it.
 */

// ── Conditions ──────────────────────────────────────────────────────────────

/** A fact name from FACTS (facts.ts) or a source's own facts (sources/*.ts). */
export const factName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]*$/, "fact names are letters, digits, _ and .");

const factValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const factTest = z
  .object({
    fact: factName,
    op: z.enum(["eq", "neq", "in", "nin", "gt", "gte", "lt", "lte", "exists", "missing", "truthy", "falsy"]),
    value: z.union([factValue, z.array(factValue)]).optional(),
  })
  .strict();
export type FactTest = z.infer<typeof factTest>;

export type Condition = FactTest | { all: Condition[] } | { any: Condition[] } | { not: Condition };

export const condition: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    factTest,
    z.object({ all: z.array(condition).min(1) }).strict(),
    z.object({ any: z.array(condition).min(1) }).strict(),
    z.object({ not: condition }).strict(),
  ])
);

// ── Nodes ───────────────────────────────────────────────────────────────────

export const nodeId = z.string().regex(/^[a-z][a-z0-9_]*$/, "node ids are snake_case");

/**
 * One of Lukas's templates: by message_presets.system_key (or name when it
 * has none), or — `fromFact` — the template NAME a source fact holds for this
 * item (e.g. cold_queue's `officeTemplate`: the office-specific preset that
 * fits this lead's office). A fromFact whose fact is missing/empty makes the
 * send fail for that item (cold_outreach: the lead is skipped).
 */
export type TemplateRef = { template: string; fromFact?: undefined } | { fromFact: string; template?: undefined };
export const templateRef: z.ZodType<TemplateRef> = z.union([
  z.object({ template: z.string().min(1) }).strict(),
  z.object({ fromFact: factName }).strict(),
]) as z.ZodType<TemplateRef>;

/** The template name a ref points at for these facts, or null when a fromFact is empty. */
export function resolveTemplateRef(ref: TemplateRef, facts: Facts): string | null {
  if (ref.template !== undefined) return ref.template;
  const value = facts[ref.fromFact];
  return typeof value === "string" && value.trim() ? value : null;
}

const base = { label: z.string().optional(), note: z.string().optional() };

export const filterNode = z
  .object({ type: z.literal("filter"), ...base, when: condition, yes: nodeId, no: nodeId })
  .strict();

export const sendNode = z
  .object({
    type: z.literal("send"),
    ...base,
    // Rendered in order and sent as one job (each template's own messages, in
    // order). The send is recorded on the LAST template (the "pitch"); its
    // variant rotation is credited like any other send.
    messages: z.array(templateRef).min(1).max(3),
    // Follow Up feed key the outbound interaction credits (follow_up_feed),
    // so funnel/feed stats and markIgnoredAgents keep working. Required for
    // kind follow_up (validate.ts); unused by cold_outreach / first_reply.
    feed: z.string().min(1).optional(),
    next: nodeId,
  })
  .strict();

export const waitNode = z
  .object({
    type: z.literal("wait"),
    ...base,
    days: z.number().min(0).max(90).optional(),
    hours: z.number().min(0).max(24 * 90).optional(),
    minutes: z.number().min(0).max(24 * 60).optional(),
    next: nodeId,
  })
  .strict()
  .refine((n) => (n.days ?? 0) + (n.hours ?? 0) + (n.minutes ?? 0) > 0, "a wait needs days, hours or minutes");

/** A wait node's length in ms. */
export function waitMs(n: { days?: number; hours?: number; minutes?: number }): number {
  return (n.days ?? 0) * 86_400_000 + (n.hours ?? 0) * 3_600_000 + (n.minutes ?? 0) * 60_000;
}

export const setStatusNode = z
  .object({
    type: z.literal("set_status"),
    ...base,
    status: z.enum(["cold", "warm", "interested", "declined", "ignored"]),
    next: nodeId,
  })
  .strict();

/** Ends the run and flags it for Lukas (push + Automations page). */
export const handoffNode = z.object({ type: z.literal("handoff"), ...base, reason: z.string().min(1) }).strict();

export const endNode = z.object({ type: z.literal("end"), ...base }).strict();

/**
 * first_reply only. Each candidate is a chain of nodes (send / wait /
 * set_status, ending in end) starting at `next`. Every chain is rendered and
 * the AI picks the one that reads as the most natural reply — or none, which
 * flags the run for Lukas. The AI never writes text; it only picks.
 */
export const chooseNode = z
  .object({
    type: z.literal("choose"),
    ...base,
    candidates: z.array(z.object({ label: z.string().min(1), next: nodeId }).strict()).min(1).max(5),
  })
  .strict();

export const automationNode = z.union([filterNode, sendNode, waitNode, setStatusNode, handoffNode, endNode, chooseNode]);
export type AutomationNode = z.infer<typeof automationNode>;
export type NodeType = AutomationNode["type"];

// ── Trigger / limits / spec ─────────────────────────────────────────────────

export const trigger = z
  .object({
    // A key of SOURCES (sources/index.ts).
    source: z.string().min(1),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
    // How often the source is scanned for new agents (sending itself is paced
    // by the line's window). Minimum 15.
    everyMinutes: z.number().int().min(15).max(24 * 60).default(60),
  })
  .strict();

export const limits = z
  .object({
    // New runs this automation may start per day (all markets).
    maxEnrollPerDay: z.number().int().min(1).max(200).default(10),
    // Skip an agent who got ANY outbound text/call/email in the last N days
    // (any line, any channel). The engine also enforces a hard floor of 3.
    quietDays: z.number().int().min(3).max(365).default(7),
    // "agent": once per agent ever; "item": once per source item (dedupeKey,
    // e.g. one congrats per sold listing).
    once: z.enum(["agent", "item"]).default("item"),
    // Market keys this automation is limited to; empty = every market with an automated line.
    markets: z.array(z.string()).default([]),
  })
  .strict();

export const automationSpec = z
  .object({
    trigger,
    limits: limits.default({ maxEnrollPerDay: 10, quietDays: 7, once: "item", markets: [] }),
    start: nodeId,
    nodes: z.record(nodeId, automationNode),
  })
  .strict();

export type AutomationSpec = z.infer<typeof automationSpec>;
export type AutomationSpecInput = z.input<typeof automationSpec>;

// ── Validation beyond the shape ─────────────────────────────────────────────

export interface SpecIssue {
  path: string;
  message: string;
}

/** Every node id a node points to. */
export function nodeEdges(node: AutomationNode): { label: string; to: string }[] {
  switch (node.type) {
    case "filter":
      return [
        { label: "yes", to: node.yes },
        { label: "no", to: node.no },
      ];
    case "send":
    case "wait":
    case "set_status":
      return [{ label: "next", to: node.next }];
    case "choose":
      return node.candidates.map((c, i) => ({ label: c.label || `option ${i + 1}`, to: c.next }));
    case "handoff":
    case "end":
      return [];
  }
}

/**
 * A choose candidate's chain from `fromNode`: every send / wait / set_status
 * node in order until an end. Throws on any other node type (validate.ts
 * rejects such specs) or a chain longer than 20.
 */
export function candidateChain(spec: AutomationSpec, fromNode: string): { id: string; node: AutomationNode }[] {
  const out: { id: string; node: AutomationNode }[] = [];
  let current = fromNode;
  for (let i = 0; i < 20; i++) {
    const node = spec.nodes[current];
    if (!node) throw new Error(`candidate chain: no node "${current}"`);
    if (node.type === "end") return out;
    if (node.type !== "send" && node.type !== "wait" && node.type !== "set_status") {
      throw new Error(`candidate chain: "${current}" is a ${node.type}; chains may only hold send, wait and set_status`);
    }
    out.push({ id: current, node });
    current = node.next;
  }
  throw new Error(`candidate chain from "${fromNode}" is longer than 20 nodes`);
}

/**
 * Parses and checks a spec: shape (zod), then graph rules — `start` and every
 * edge point at existing nodes, no cycles, no unreachable nodes, at least one
 * send. Known sources/facts/templates are checked by the caller that has the
 * registries/DB (validate.ts); this stays pure.
 */
export function parseSpec(input: unknown): { ok: true; spec: AutomationSpec } | { ok: false; issues: SpecIssue[] } {
  const parsed = automationSpec.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    };
  }
  const spec = parsed.data;
  const issues: SpecIssue[] = [];
  const ids = new Set(Object.keys(spec.nodes));
  if (!ids.has(spec.start)) issues.push({ path: "start", message: `no node "${spec.start}"` });
  for (const [id, node] of Object.entries(spec.nodes)) {
    for (const edge of nodeEdges(node)) {
      if (!ids.has(edge.to)) issues.push({ path: `nodes.${id}.${edge.label}`, message: `no node "${edge.to}"` });
    }
  }
  if (issues.length > 0) return { ok: false, issues };

  // Cycles (DFS with colours) and reachability.
  const colour = new Map<string, 0 | 1 | 2>();
  const visit = (id: string, path: string[]): void => {
    const c = colour.get(id) ?? 0;
    if (c === 1) {
      issues.push({ path: `nodes.${id}`, message: `cycle: ${[...path, id].join(" → ")}` });
      return;
    }
    if (c === 2) return;
    colour.set(id, 1);
    for (const edge of nodeEdges(spec.nodes[id])) visit(edge.to, [...path, id]);
    colour.set(id, 2);
  };
  visit(spec.start, []);
  for (const id of ids) {
    if (!colour.has(id)) issues.push({ path: `nodes.${id}`, message: "unreachable from start" });
  }
  if (!Object.values(spec.nodes).some((n) => n.type === "send")) {
    issues.push({ path: "nodes", message: "an automation needs at least one send node" });
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, spec };
}

/** Every template a spec can send, for the DB-side check and the UI. */
export function specTemplates(spec: AutomationSpec): string[] {
  const out = new Set<string>();
  for (const node of Object.values(spec.nodes)) {
    if (node.type === "send") for (const m of node.messages) if (m.template !== undefined) out.add(m.template);
  }
  return [...out];
}

/** Every fact a spec's conditions read, for the registry check and the UI. */
export function specFacts(spec: AutomationSpec): string[] {
  const out = new Set<string>();
  const walk = (c: Condition): void => {
    if ("fact" in c) out.add(c.fact);
    else if ("all" in c) c.all.forEach(walk);
    else if ("any" in c) c.any.forEach(walk);
    else walk(c.not);
  };
  for (const node of Object.values(spec.nodes)) if (node.type === "filter") walk(node.when);
  return [...out];
}

// ── Shapes shared by engine, sources and UI ─────────────────────────────────

/** A fact value as conditions see it. */
export type FactValue = string | number | boolean | null;
export type Facts = Record<string, FactValue>;

/**
 * The serializable part of a template render (FeedRenderInput without the
 * agent/listing rows and market indexes, which the runtime reloads by id at
 * send time). Every send node renders every template against the same extras.
 */
export type RenderExtras = Omit<FeedRenderInput, "agent" | "listing" | "markets" | "marketContext">;

/** One agent a source found. */
export interface SourceItem {
  agentId: string;
  listingId: string | null;
  /** Unique per (automation, item): e.g. "agent:<id>" or "listing:<id>:sold". */
  dedupeKey: string;
  /** One line for the dashboard: "Sold 12 Oak St · Dec 10". */
  label: string;
  facts: Facts;
  /** What the templates render with besides the agent and listing rows. */
  renderExtras: RenderExtras;
}

/** A run's frozen context (automation_runs.context). */
export interface RunContext {
  source: string;
  label: string;
  facts: Facts;
  renderExtras: RenderExtras;
}

/** The rendered send a run is parked on (automation_runs.pending). */
export interface PendingSend {
  node: string;
  feed: string;
  /** Every message, in order, exactly as it will be sent. */
  parts: string[];
  /** The preset/variant the send is recorded on (the last template). */
  presetId: string;
  variantId: string;
  /** Each template's preset/variant, for the trace. */
  templates: { template: string; presetId: string; variantId: string }[];
}

export type TraceOutcome = "enter" | "yes" | "no" | "rendered" | "approved" | "sent" | "waited" | "status" | "skip" | "error" | "end";

export interface TraceEntry {
  node: string;
  at: string; // ISO
  outcome: TraceOutcome;
  note?: string;
}

/** A fact conditions can read: engine-wide (BASE_FACTS, facts.ts) or a source's own. */
export interface FactDef {
  name: string;
  type: "string" | "number" | "boolean";
  description: string;
  /** For string facts with a fixed set of values (shown as a dropdown). */
  values?: string[];
}

/** A source's trigger param, for validation and the dashboard. */
export interface ParamDef {
  name: string;
  type: "string" | "number" | "boolean" | "string[]";
  description: string;
  default?: string | number | boolean | string[];
}

/**
 * Where an automation's agents come from (sources/*.ts, registered in
 * sources/index.ts). `load` returns every candidate it sees right now; the
 * runtime then drops anyone outside an automated conversation, deduped,
 * already in a run, or contacted inside quietDays — a source does not need to.
 */
export interface AutomationSource {
  key: string;
  label: string;
  description: string;
  facts: FactDef[];
  params: ParamDef[];
  load(params: Record<string, unknown>, now: Date): Promise<SourceItem[]>;
}

/**
 * The conversation an automation texts into: the line + handle of the
 * agent's first automated cold text (an `auto_cold` imessage_outbox row with
 * status "sent"). Agents without one are never touched by an automation
 * (Lukas, 2026-12-16: automated follow-ups only follow automated texts).
 */
export interface AutomatedThread {
  lineId: string;
  handle: string;
  marketKey: string | null;
}

/** Where a walk through the graph stopped (interpreter.ts walk()). */
export type WalkStop =
  | { kind: "send"; node: string }
  | { kind: "wait"; node: string; ms: number }
  | { kind: "handoff"; node: string; reason: string }
  | { kind: "choose"; node: string; candidates: { label: string; next: string }[] }
  | { kind: "end"; node: string };

export interface WalkResult {
  stop: WalkStop;
  /** set_status nodes passed on the way, in order — applied by the runtime (never in shadow). */
  statusChanges: { node: string; status: string }[];
  trace: TraceEntry[];
}

/** One agent in a dry run (simulate.ts). */
export interface SimulateItem {
  agentId: string;
  agentName: string;
  label: string;
  outcome: "would_send" | "would_wait" | "would_handoff" | "ends" | "skipped" | "error";
  reason: string | null;
  /** Node ids walked, in order. */
  path: string[];
  parts: string[] | null;
  feed: string | null;
}

export interface SimulateResult {
  scanned: number;
  items: SimulateItem[];
}
