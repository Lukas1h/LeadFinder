import type { Condition, FactTest, Facts } from "./spec";

/**
 * Evaluates a condition tree against an agent's facts. Pure and total: a spec
 * is user-authored (and hand-edited as YAML), so every malformed or missing
 * input must resolve to a boolean rather than throw at dispatch time.
 *
 * Missing-fact semantics (docs/AUTOMATIONS.md): a fact key that is absent or
 * null makes every positive op false; only `missing`, `neq`, `nin` and
 * `falsy` are true. That way "not declined" doesn't reject agents we've never
 * classified, and `in`/`nin` can be used as set filters safely.
 */
export function evalCondition(c: Condition, facts: Facts): boolean {
  if ("all" in c) return c.all.every((sub) => evalCondition(sub, facts));
  if ("any" in c) return c.any.some((sub) => evalCondition(sub, facts));
  if ("not" in c) return !evalCondition(c.not, facts);
  return evalTest(c, facts);
}

function isMissing(facts: Facts, name: string): boolean {
  return !Object.prototype.hasOwnProperty.call(facts, name) || facts[name] === null;
}

function evalTest(t: FactTest, facts: Facts): boolean {
  const raw = facts[t.fact];
  const missing = isMissing(facts, t.fact);

  if (missing) {
    return t.op === "missing" || t.op === "neq" || t.op === "nin" || t.op === "falsy";
  }

  switch (t.op) {
    case "exists":
      // Present and non-null (null was folded into "missing" above).
      return true;
    case "missing":
      return false;
    case "truthy":
      return Boolean(raw);
    case "falsy":
      return !raw;
    case "eq":
      return raw === t.value;
    case "neq":
      return raw !== t.value;
    case "in":
      return Array.isArray(t.value) && t.value.includes(raw);
    case "nin":
      return Array.isArray(t.value) && !t.value.includes(raw);
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      // Ordering only makes sense on numbers; a string/boolean fact never matches.
      if (typeof raw !== "number" || typeof t.value !== "number") return false;
      switch (t.op) {
        case "gt":
          return raw > t.value;
        case "gte":
          return raw >= t.value;
        case "lt":
          return raw < t.value;
        case "lte":
          return raw <= t.value;
      }
    }
  }
}

/** One-line human summary of a condition, for node labels and reports. */
export function describeCondition(c: Condition): string {
  if ("all" in c) return `all of (${c.all.map(describeCondition).join("; ")})`;
  if ("any" in c) return `any of (${c.any.map(describeCondition).join("; ")})`;
  if ("not" in c) return `not (${describeCondition(c.not)})`;
  const fact = c.fact;
  switch (c.op) {
    case "exists":
    case "missing":
    case "truthy":
    case "falsy":
      return `${fact} ${c.op}`;
    default:
      break;
  }
  if (Array.isArray(c.value)) {
    const list = c.value.map(formatValue).join(", ");
    return c.op === "in" || c.op === "nin" ? `${fact} ${c.op} ${list}` : `${fact} ${c.op} [${list}]`;
  }
  if (c.value === undefined) return `${fact} ${c.op}`;
  return `${fact} ${c.op} ${formatValue(c.value)}`;
}

function formatValue(v: string | number | boolean | null): string {
  return v === null ? "null" : String(v);
}
