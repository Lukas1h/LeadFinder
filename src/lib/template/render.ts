import { parse, type Condition, type Node } from "./parse";
import { VARIABLES, isVariableName, type TemplateContext, type TemplateValue } from "./variables";
import { validateTemplate, type ValidateOptions } from "./validate";

export type RenderResult = { ok: true; text: string } | { ok: false; errors: string[] };

const LEAK = /\{\{|\}\}|\bundefined\b|\bNaN\b|\[object Object\]/;

function present(v: TemplateValue): boolean {
  return v !== null && v !== undefined && v !== false && !(typeof v === "string" && v.trim() === "") && !(typeof v === "number" && Number.isNaN(v));
}

function format(name: string, v: TemplateValue): string {
  if (isVariableName(name) && VARIABLES[name].type === "money" && typeof v === "number") {
    return `$${v.toLocaleString("en-US")}`;
  }
  return String(v);
}

/** Any forbidden leftover in text that is already rendered (no tags should remain). */
export function renderedTextError(text: string): string | null {
  return LEAK.test(text) ? "Text contains {{, }}, undefined or NaN" : null;
}

function test(c: Condition, ctx: TemplateContext): boolean {
  if (c.name === "__never__") return false;
  const v = isVariableName(c.name) ? ctx[c.name] : undefined;
  if (c.kind === "truthy") return present(v) !== c.negate;
  if (c.kind === "eq") return (present(v) && String(v) === c.value) !== c.negate;
  return present(v) && c.values.includes(String(v));
}

/**
 * Fail-closed render: validates, fills, and refuses (ok: false) if a used
 * variable has no value and no default, or anything like {{, }}, undefined
 * or NaN would end up in the text. Callers must not send on ok: false.
 */
export function renderTemplate(template: string, ctx: TemplateContext, opts: ValidateOptions = {}): RenderResult {
  const invalid = validateTemplate(template, opts);
  if (invalid.length) return { ok: false, errors: invalid };
  const { nodes } = parse(template);
  const errors: string[] = [];
  const emit = (list: Node[]): string => {
    let s = "";
    for (const n of list) {
      if (n.type === "text") s += n.text;
      else if (n.type === "var") {
        const v = isVariableName(n.name) ? ctx[n.name] : undefined;
        if (present(v)) {
          const text = format(n.name, v);
          if (LEAK.test(text)) errors.push(`Value of "${n.name}" contains a forbidden token`);
          s += text;
        } else if (n.fallback !== null) s += n.fallback;
        else if (isVariableName(n.name)) {
          const spec = VARIABLES[n.name];
          if ("default" in spec) s += spec.default;
          else errors.push(`Missing value for "${n.name}" (no default)`);
        } else errors.push(`Missing value for "${n.name}" (no default)`);
      } else {
        const hit = n.branches.find((b) => test(b.cond, ctx));
        s += emit(hit ? hit.body : n.otherwise ?? []);
      }
    }
    return s;
  };
  const text = emit(nodes);
  if (errors.length) return { ok: false, errors };
  if (LEAK.test(text)) return { ok: false, errors: ["Rendered text contains {{, }}, undefined or NaN"] };
  return { ok: true, text };
}

/** renderTemplate that throws instead — for send paths that must stop. */
export function renderStrict(template: string, ctx: TemplateContext, opts: ValidateOptions = {}): string {
  const r = renderTemplate(template, ctx, opts);
  if (!r.ok) throw new Error(`Template render refused: ${r.errors.join("; ")}`);
  return r.text;
}

/** One render per market, for the variant form's per-market preview. */
export function previewByMarket(
  template: string,
  markets: readonly string[],
  makeContext: (market: string) => TemplateContext,
  opts: ValidateOptions = {}
): Record<string, RenderResult> {
  const out: Record<string, RenderResult> = {};
  for (const m of markets) out[m] = renderTemplate(template, makeContext(m), { marketKeys: markets, ...opts });
  return out;
}
