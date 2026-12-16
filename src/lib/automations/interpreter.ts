import { describeCondition, evalCondition } from "./conditions";
import type { AutomationNode, AutomationSpec, Facts, TraceEntry, WalkResult } from "./spec";

/** Hard ceiling on nodes evaluated in one walk — a DAG can be long, but a bad spec must not hang. */
const MAX_STEPS = 100;

/**
 * Walks a spec forward from `fromNode` (evaluating that node itself):
 * filters branch on facts, set_status nodes are collected and skipped over,
 * and the walk stops on the first send / wait / handoff / end. Pure: no DB
 * reads, no clock of its own — `now` only timestamps the trace.
 */
export function walk(spec: AutomationSpec, fromNode: string, facts: Facts, now: Date): WalkResult {
  const trace: TraceEntry[] = [];
  const statusChanges: { node: string; status: string }[] = [];
  const at = now.toISOString();
  let current = fromNode;
  let steps = 0;

  for (;;) {
    steps += 1;
    if (steps > MAX_STEPS) {
      throw new Error(`walk exceeded ${MAX_STEPS} steps starting from "${fromNode}"`);
    }
    const node: AutomationNode | undefined = spec.nodes[current];
    if (!node) {
      throw new Error(`walk: no node "${current}"`);
    }

    switch (node.type) {
      case "filter": {
        const passed = evalCondition(node.when, facts);
        trace.push({ node: current, at, outcome: passed ? "yes" : "no" });
        current = passed ? node.yes : node.no;
        continue;
      }
      case "set_status": {
        statusChanges.push({ node: current, status: node.status });
        trace.push({ node: current, at, outcome: "status", note: node.status });
        current = node.next;
        continue;
      }
      case "send": {
        trace.push({ node: current, at, outcome: "enter" });
        return { stop: { kind: "send", node: current }, statusChanges, trace };
      }
      case "wait": {
        trace.push({ node: current, at, outcome: "enter" });
        const ms = (node.days ?? 0) * 86_400_000 + (node.hours ?? 0) * 3_600_000;
        return { stop: { kind: "wait", node: current, ms }, statusChanges, trace };
      }
      case "handoff": {
        trace.push({ node: current, at, outcome: "enter" });
        return { stop: { kind: "handoff", node: current, reason: node.reason }, statusChanges, trace };
      }
      case "end": {
        trace.push({ node: current, at, outcome: "end" });
        return { stop: { kind: "end", node: current }, statusChanges, trace };
      }
    }
  }
}

/** One-line human summary of a node, used by the dashboard and reports. */
export function describeNode(node: AutomationNode): string {
  switch (node.type) {
    case "filter":
      return `${describeCondition(node.when)}?`;
    case "send": {
      const templates = node.messages.map((m) => `"${m.template}"`).join(" + ");
      return `Send ${templates} → ${node.feed}`;
    }
    case "wait":
      return `Wait ${describeWait(node.days ?? 0, node.hours ?? 0)}`;
    case "set_status":
      return `Set status ${node.status}`;
    case "handoff":
      return `Hand off: ${node.reason}`;
    case "end":
      return "End";
  }
}

function describeWait(days: number, hours: number): string {
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} ${days === 1 ? "day" : "days"}`);
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  return parts.join(" ") || "0 hours";
}
