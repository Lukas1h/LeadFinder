/**
 * Parser for the template syntax:
 *   {{name}}  {{name|default text}}
 *   {{#if cond}} … {{else if cond}} … {{else}} … {{/if}}
 *   {{#unless cond}} … {{else}} … {{/unless}}
 * cond: `name`, `!name`, `name == "x"`, `name != "x"`, `name in ["x", "y"]`.
 */
export type Condition =
  | { kind: "truthy"; name: string; negate: boolean }
  | { kind: "eq"; name: string; value: string; negate: boolean }
  | { kind: "in"; name: string; values: string[] };

export type Node =
  | { type: "text"; text: string }
  | { type: "var"; name: string; fallback: string | null; pos: number }
  | { type: "if"; branches: { cond: Condition; body: Node[] }[]; otherwise: Node[] | null; pos: number };

export interface ParseError {
  message: string;
  pos: number;
}

const NAME = "[A-Za-z][A-Za-z0-9_]*";
const STR = `"([^"]*)"`;

export function parseCondition(src: string): Condition | null {
  const s = src.trim();
  let m = new RegExp(`^(!?)(${NAME})$`).exec(s);
  if (m) return { kind: "truthy", name: m[2], negate: m[1] === "!" };
  m = new RegExp(`^(${NAME})\\s*(==|!=)\\s*${STR}$`).exec(s);
  if (m) return { kind: "eq", name: m[1], value: m[3], negate: m[2] === "!=" };
  m = new RegExp(`^(${NAME})\\s+in\\s+\\[(.*)\\]$`).exec(s);
  if (m) {
    const items = m[2].split(",").map((x) => x.trim());
    const values: string[] = [];
    for (const item of items) {
      const q = new RegExp(`^${STR}$`).exec(item);
      if (!q) return null;
      values.push(q[1]);
    }
    return values.length ? { kind: "in", name: m[1], values } : null;
  }
  return null;
}

interface Frame {
  tag: "if" | "unless";
  node: Extract<Node, { type: "if" }>;
  current: Node[];
  sawElse: boolean;
}

export function parse(template: string): { nodes: Node[]; errors: ParseError[] } {
  const errors: ParseError[] = [];
  const root: Node[] = [];
  const stack: Frame[] = [];
  const out = () => (stack.length ? stack[stack.length - 1].current : root);
  const re = /\{\{([\s\S]*?)\}\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const pushText = (text: string, pos: number) => {
    if (!text) return;
    if (text.includes("{{") || text.includes("}}")) errors.push({ message: "Stray {{ or }}", pos });
    out().push({ type: "text", text });
  };
  while ((m = re.exec(template))) {
    pushText(template.slice(last, m.index), last);
    last = re.lastIndex;
    const raw = m[1].trim();
    const pos = m.index;
    if (raw.startsWith("#if ") || raw.startsWith("#unless ")) {
      const unless = raw.startsWith("#unless ");
      const cond = parseCondition(raw.slice(unless ? 8 : 4));
      if (!cond) errors.push({ message: `Bad condition: ${raw}`, pos });
      const c: Condition = cond ?? { kind: "truthy", name: "", negate: false };
      const effective: Condition = unless
        ? c.kind === "in"
          ? { kind: "truthy", name: "__never__", negate: true } // validate rejects `unless … in`
          : { ...c, negate: !c.negate }
        : c;
      if (unless && c.kind === "in") errors.push({ message: "#unless cannot use `in`; use #if with else", pos });
      const node: Extract<Node, { type: "if" }> = { type: "if", branches: [{ cond: effective, body: [] }], otherwise: null, pos };
      out().push(node);
      stack.push({ tag: unless ? "unless" : "if", node, current: node.branches[0].body, sawElse: false });
    } else if (raw.startsWith("else if ")) {
      const top = stack[stack.length - 1];
      const cond = parseCondition(raw.slice(8));
      if (!top || top.tag !== "if" || top.sawElse) errors.push({ message: "{{else if}} outside an {{#if}} or after {{else}}", pos });
      else if (!cond) errors.push({ message: `Bad condition: ${raw}`, pos });
      else {
        const branch = { cond, body: [] as Node[] };
        top.node.branches.push(branch);
        top.current = branch.body;
      }
    } else if (raw === "else") {
      const top = stack[stack.length - 1];
      if (!top || top.sawElse) errors.push({ message: "{{else}} outside a block or repeated", pos });
      else {
        top.sawElse = true;
        top.node.otherwise = [];
        top.current = top.node.otherwise;
      }
    } else if (raw === "/if" || raw === "/unless") {
      const top = stack.pop();
      if (!top) errors.push({ message: `{{${raw}}} with no open block`, pos });
      else if (`/${top.tag}` !== raw) errors.push({ message: `{{${raw}}} closes a {{#${top.tag}}}`, pos });
    } else {
      const v = new RegExp(`^(${NAME})(?:\\s*\\|([\\s\\S]*))?$`).exec(raw);
      if (!v) errors.push({ message: `Bad tag: {{${m[1]}}}`, pos });
      else out().push({ type: "var", name: v[1], fallback: v[2] !== undefined ? v[2] : null, pos });
    }
  }
  pushText(template.slice(last), last);
  for (const f of stack) errors.push({ message: `Unclosed {{#${f.tag}}}`, pos: f.node.pos });
  return { nodes: root, errors };
}
