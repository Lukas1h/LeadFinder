import { inArray, or } from "drizzle-orm";
import { db } from "@/db";
import { messagePresets } from "@/db/schema";
import { BASE_FACTS } from "./facts";
import { getSource } from "./sources";
import type { AutomationSpec, Condition, ParamDef, SpecIssue } from "./spec";
import { parseSpec } from "./spec";

/**
 * Everything a spec can get wrong beyond its shape: unknown source, facts the
 * source/engine doesn't provide, trigger params the source doesn't know, and
 * templates that are missing, disabled, archived or not SMS. parseSpec runs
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
      uses.push({ template: message.template, path: `nodes.${id}.messages.${i}.template` });
    });
  }
  return uses;
}

/**
 * Checks every template reference against message_presets. Lookup is by
 * system_key first, falling back to name (an older spec may still use a
 * preset's name); only the columns needed for the checks are selected, since
 * message_presets carries attachment bytes and other large fields.
 */
async function checkTemplates(spec: AutomationSpec, issues: SpecIssue[]): Promise<void> {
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
      candidates.find((r) => r.enabled && !r.archivedAt && r.channel === "sms") ??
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
    if (row.channel !== "sms") {
      issues.push({ path: use.path, message: `template "${use.template}" is ${row.channel}, not sms` });
    }
  }
}

export async function validateSpecFull(input: unknown): Promise<ValidateResult> {
  const parsed = parseSpec(input);
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  const spec = parsed.spec;
  const issues: SpecIssue[] = [];

  // Source, its facts and its trigger params.
  const source = getSource(spec.trigger.source);
  const factNames = new Set(BASE_FACTS.map((f) => f.name));
  if (!source) {
    issues.push({ path: "trigger.source", message: `unknown source "${spec.trigger.source}"` });
  } else {
    for (const fact of source.facts) factNames.add(fact.name);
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

  for (const [id, node] of Object.entries(spec.nodes)) {
    if (node.type === "filter") checkCondition(node.when, `nodes.${id}.when`, factNames, issues);
  }

  await checkTemplates(spec, issues);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, spec, issues: [] };
}
