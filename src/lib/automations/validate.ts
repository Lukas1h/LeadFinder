import { inArray, or } from "drizzle-orm";
import { db } from "@/db";
import { messagePresets, type AutomationKind } from "@/db/schema";
import { BASE_FACTS } from "./facts";
import { getSource } from "./sources";
import type { AutomationSpec, Condition, ParamDef, SpecIssue } from "./spec";
import { candidateChain, nodeEdges, parseSpec } from "./spec";

/**
 * Everything a spec can get wrong beyond its shape: unknown source, facts the
 * source/engine doesn't provide, trigger params the source doesn't know,
 * templates that are missing, disabled, archived or the wrong channel, and
 * the per-kind node rules (docs/AUTOMATIONS.md "Kind rules"). parseSpec runs
 * first (zod shape + graph rules); the checks here need the registries and the
 * message_presets table.
 */

export interface ValidateResult {
  ok: boolean;
  spec?: AutomationSpec;
  issues: SpecIssue[];
}

function matchesParamType(value: unknown, def: ParamDef): boolean {
  switch (def.type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "string[]":
      return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
}

function checkCondition(c: Condition, path: string, facts: ReadonlySet<string>, issues: SpecIssue[]): void {
  if ("fact" in c) {
    if (!facts.has(c.fact)) issues.push({ path: `${path}.fact`, message: `unknown fact "${c.fact}"` });
    return;
  }
  if ("all" in c) {
    c.all.forEach((child, i) => checkCondition(child, `${path}.all.${i}`, facts, issues));
    return;
  }
  if ("any" in c) {
    c.any.forEach((child, i) => checkCondition(child, `${path}.any.${i}`, facts, issues));
    return;
  }
  checkCondition(c.not, `${path}.not`, facts, issues);
}

type TemplateUse = { template: string; path: string };

function collectTemplates(spec: AutomationSpec): TemplateUse[] {
  const uses: TemplateUse[] = [];
  for (const [id, node] of Object.entries(spec.nodes)) {
    if (node.type !== "send") continue;
    node.messages.forEach((message, i) => {
      if (message.template !== undefined) {
        uses.push({ template: message.template, path: `nodes.${id}.messages.${i}.template` });
      }
    });
  }
  return uses;
}

/**
 * Checks every literal template reference against message_presets. Lookup is
 * by system_key first, falling back to name (an older spec may still use a
 * preset's name); only the columns needed for the checks are selected, since
 * message_presets carries attachment bytes and other large fields. Email
 * presets are only allowed for first_reply.
 */
async function checkTemplates(spec: AutomationSpec, kind: AutomationKind, issues: SpecIssue[]): Promise<void> {
  const uses = collectTemplates(spec);
  if (uses.length === 0) return;
  const names = [...new Set(uses.map((u) => u.template))];
  const rows = await db
    .select({
      systemKey: messagePresets.systemKey,
      name: messagePresets.name,
      enabled: messagePresets.enabled,
      channel: messagePresets.channel,
      archivedAt: messagePresets.archivedAt,
    })
    .from(messagePresets)
    .where(or(inArray(messagePresets.systemKey, names), inArray(messagePresets.name, names)));

  const allowedChannels = kind === "first_reply" ? new Set(["sms", "email"]) : new Set(["sms"]);
  const bySystemKey = new Map<string, (typeof rows)[number]>();
  const byName = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) {
    if (row.systemKey) bySystemKey.set(row.systemKey, row);
    const list = byName.get(row.name) ?? [];
    list.push(row);
    byName.set(row.name, list);
  }

  for (const use of uses) {
    const candidates = byName.get(use.template) ?? [];
    const row =
      bySystemKey.get(use.template) ??
      candidates.find((r) => r.enabled && !r.archivedAt && allowedChannels.has(r.channel)) ??
      candidates[0];
    if (!row) {
      issues.push({ path: use.path, message: `template "${use.template}" does not exist` });
      continue;
    }
    if (!row.enabled) {
      issues.push({ path: use.path, message: `template "${use.template}" is disabled` });
    }
    if (row.archivedAt) {
      issues.push({ path: use.path, message: `template "${use.template}" is archived` });
    }
    if (!allowedChannels.has(row.channel)) {
      issues.push({
        path: use.path,
        message:
          kind === "first_reply"
            ? `template "${use.template}" is ${row.channel}, not sms or email`
            : `template "${use.template}" is ${row.channel}, not sms`,
      });
    }
  }
}

/**
 * Nodes reachable from start without crossing a choose node's candidate edges.
 * For first_reply, sends/waits/set_status here are routing-part mistakes.
 */
function reachableWithoutChoose(spec: AutomationSpec): Set<string> {
  const seen = new Set<string>();
  const stack = [spec.start];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = spec.nodes[id];
    if (!node || node.type === "choose") continue;
    for (const edge of nodeEdges(node)) stack.push(edge.to);
  }
  return seen;
}

function checkKindNodes(spec: AutomationSpec, kind: AutomationKind, issues: SpecIssue[]): void {
  if (kind === "cold_outreach") {
    for (const [id, node] of Object.entries(spec.nodes)) {
      if (node.type !== "filter" && node.type !== "send" && node.type !== "end") {
        issues.push({
          path: `nodes.${id}`,
          message: `cold_outreach automations may only use filter, send and end nodes (got ${node.type})`,
        });
      }
    }
    return;
  }

  if (kind === "first_reply") {
    for (const [id, node] of Object.entries(spec.nodes)) {
      if (node.type !== "choose") continue;
      node.candidates.forEach((candidate, index) => {
        try {
          candidateChain(spec, candidate.next);
        } catch (err) {
          issues.push({
            path: `nodes.${id}.candidates.${index}`,
            message: err instanceof Error ? err.message : "Invalid candidate chain",
          });
        }
      });
    }
    const reachable = reachableWithoutChoose(spec);
    for (const id of reachable) {
      const node = spec.nodes[id];
      if (!node) continue;
      if (node.type === "send" || node.type === "wait" || node.type === "set_status") {
        issues.push({
          path: `nodes.${id}`,
          message: `first_reply: ${node.type} nodes may only appear inside a choose candidate chain`,
        });
      }
    }
    return;
  }

  // follow_up: no choose nodes.
  for (const [id, node] of Object.entries(spec.nodes)) {
    if (node.type === "choose") {
      issues.push({ path: `nodes.${id}`, message: "choose nodes are only valid in first_reply automations" });
    }
  }
}

export async function validateSpecFull(
  input: unknown,
  kind: AutomationKind = "follow_up"
): Promise<ValidateResult> {
  const parsed = parseSpec(input);
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  const spec = parsed.spec;
  const issues: SpecIssue[] = [];

  checkKindNodes(spec, kind, issues);

  // Source, its facts and its trigger params.
  const source = getSource(spec.trigger.source);
  const factNames = new Set(BASE_FACTS.map((f) => f.name));
  const sourceFactNames = new Set<string>();
  if (!source) {
    issues.push({ path: "trigger.source", message: `unknown source "${spec.trigger.source}"` });
  } else {
    for (const fact of source.facts) {
      factNames.add(fact.name);
      sourceFactNames.add(fact.name);
    }
    const paramDefs = new Map(source.params.map((p) => [p.name, p]));
    for (const [name, value] of Object.entries(spec.trigger.params ?? {})) {
      const def = paramDefs.get(name);
      if (!def) {
        issues.push({ path: `trigger.params.${name}`, message: `unknown param "${name}" for ${source.key}` });
      } else if (!matchesParamType(value, def)) {
        issues.push({
          path: `trigger.params.${name}`,
          message: `param "${name}" must be ${def.type}`,
        });
      }
    }
  }

  if (kind === "cold_outreach" && spec.trigger.source !== "cold_queue") {
    issues.push({ path: "trigger.source", message: `cold_outreach automations must use source "cold_queue"` });
  }
  if (kind === "first_reply" && spec.trigger.source !== "first_reply") {
    issues.push({ path: "trigger.source", message: `first_reply automations must use source "first_reply"` });
  }

  for (const [id, node] of Object.entries(spec.nodes)) {
    if (node.type === "filter") checkCondition(node.when, `nodes.${id}.when`, factNames, issues);
    if (node.type === "send") {
      if (kind === "follow_up" && !node.feed) {
        issues.push({ path: `nodes.${id}.feed`, message: "follow_up sends need a feed" });
      }
      if ((kind === "cold_outreach" || kind === "first_reply") && node.messages.length !== 1) {
        issues.push({
          path: `nodes.${id}.messages`,
          message: `${kind} sends need exactly one template`,
        });
      }
      node.messages.forEach((message, i) => {
        if (message.fromFact !== undefined && source && !sourceFactNames.has(message.fromFact)) {
          issues.push({
            path: `nodes.${id}.messages.${i}.fromFact`,
            message: `unknown source fact "${message.fromFact}"`,
          });
        }
      });
    }
  }

  await checkTemplates(spec, kind, issues);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, spec, issues: [] };
}
