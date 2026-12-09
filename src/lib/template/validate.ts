import { parse, type Condition, type Node } from "./parse";
import { VARIABLES, isVariableName } from "./variables";

export interface ValidateOptions {
  /** Real markets.key values; a market literal outside them is an error. */
  marketKeys?: readonly string[];
  /** Variables this template's purpose can provide; using any other is an error. Default: all. */
  available?: readonly string[];
}

/** Save-time check: [] means the template is valid. */
export function validateTemplate(template: string, opts: ValidateOptions = {}): string[] {
  const { nodes, errors } = parse(template);
  const out = errors.map((e) => `${e.message} (at ${e.pos})`);
  const checkName = (name: string, pos: number) => {
    if (!isVariableName(name)) out.push(`Unknown variable "${name}" (at ${pos})`);
    else if (opts.available && !opts.available.includes(name)) out.push(`"${name}" isn't available in this template (at ${pos})`);
  };
  const checkLiteral = (name: string, value: string, pos: number) => {
    if (name === "market" && opts.marketKeys && !opts.marketKeys.includes(value)) out.push(`Unknown market "${value}" (at ${pos})`);
    if (!isVariableName(name)) return;
    const spec = VARIABLES[name] as { values?: readonly string[] };
    if (spec.values && !spec.values.includes(value)) out.push(`"${value}" isn't a value of ${name} (at ${pos})`);
  };
  const checkCond = (c: Condition, pos: number) => {
    if (c.name === "__never__") return;
    checkName(c.name, pos);
    if (c.kind === "eq") checkLiteral(c.name, c.value, pos);
    if (c.kind === "in") for (const v of c.values) checkLiteral(c.name, v, pos);
  };
  const walk = (list: Node[]) => {
    for (const n of list) {
      if (n.type === "var") checkName(n.name, n.pos);
      else if (n.type === "if") {
        for (const b of n.branches) {
          checkCond(b.cond, n.pos);
          walk(b.body);
        }
        if (n.otherwise) walk(n.otherwise);
      }
    }
  };
  if (errors.length === 0) walk(nodes);
  return out;
}
