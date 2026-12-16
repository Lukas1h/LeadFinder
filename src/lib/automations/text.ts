import { parseDocument, stringify } from "yaml";

/**
 * The human-facing side of a spec: the dashboard edits YAML, while the engine
 * stores JSON. Everything here is pure and dependency-light (only `yaml`) so
 * actions, API routes and scripts can all share the same parser.
 */

/** Top-level keys in the order the dashboard reads them; anything else is kept at the end. */
const TOP_LEVEL_ORDER = ["trigger", "limits", "start", "nodes"] as const;

function orderTopLevel(spec: unknown): unknown {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return spec;
  const input = spec as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of TOP_LEVEL_ORDER) {
    if (key in input) out[key] = input[key];
  }
  for (const [key, value] of Object.entries(input)) {
    if (!(key in out)) out[key] = value;
  }
  return out;
}

/**
 * Renders a spec (parsed or raw JSON) as block-style YAML. Trigger, limits,
 * start and nodes stay in that order, and the nodes' own insertion order is
 * left untouched (parseSpec preserves it from the YAML), so a round-trip does
 * not shuffle the graph around on Lukas.
 */
export function specToYaml(spec: unknown): string {
  return stringify(orderTopLevel(spec), { lineWidth: 0 }).trimEnd() + "\n";
}

/**
 * Parses YAML or JSON text into a plain value. JSON is a subset of YAML 1.2,
 * so one parser handles both (and reports line/column positions on mistakes).
 * Shape validation is parseSpec's job; this only rejects text that isn't a
 * single YAML/JSON document.
 */
export function parseSpecText(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    return { ok: false, error: first.message };
  }
  if (doc.contents == null) {
    return { ok: false, error: "The spec is empty" };
  }
  try {
    return { ok: true, value: doc.toJS() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not parse the spec" };
  }
}
