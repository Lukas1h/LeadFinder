import type { ReplyCandidate, ReplyRuleConditions } from "@/db/schema";
import type { LineOption, PresetOption } from "./data";

/** Plain-English summaries of a rule, shared by the list and the dialog. Pure. */

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const FACTS: { key: keyof ReplyRuleConditions & string; label: string }[] = [
  { key: "bigBrokerage", label: "big brokerage" },
  { key: "hasActiveListing", label: "has an active listing" },
  { key: "newAgent", label: "new agent" },
  { key: "hasPortfolioLink", label: "has a portfolio link" },
  { key: "hasEmail", label: "we have their email" },
  { key: "messageHasEmail", label: "reply contains an email" },
];

export function minuteLabel(m: number): string {
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, "0");
  const ampm = h < 12 ? "am" : "pm";
  return `${h % 12 === 0 ? 12 : h % 12}:${mm}${ampm}`;
}

const or = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);

export function summarizeConditions(
  c: ReplyRuleConditions,
  ctx: { markets: Record<string, string>; lines: LineOption[]; presets: PresetOption[] }
): string {
  const parts: string[] = [];
  if (c.intents?.length) parts.push(`intent is ${or(c.intents)}`);
  if (c.markets?.length) parts.push(`market is ${or(c.markets.map((k) => ctx.markets[k] ?? k))}`);
  if (c.lineIds?.length) parts.push(`line is ${or(c.lineIds.map((id) => ctx.lines.find((l) => l.id === id)?.label ?? "?"))}`);
  if (c.coldPresetIds?.length)
    parts.push(`cold text was ${or(c.coldPresetIds.map((id) => ctx.presets.find((p) => p.id === id)?.name ?? "?"))}`);
  if (c.coldVariantIds?.length) {
    const labels = c.coldVariantIds.map(
      (id) => ctx.presets.flatMap((p) => p.variants).find((v) => v.id === id)?.label ?? "?"
    );
    parts.push(`cold variant was ${or(labels)}`);
  }
  for (const f of FACTS) {
    const v = c[f.key];
    if (v === true) parts.push(f.label);
    else if (v === false) parts.push(`not ${f.label}`);
  }
  if (c.weekdays?.length) parts.push(`on ${c.weekdays.map((d) => WEEKDAYS[d]).join("/")}`);
  if (c.localMinuteFrom != null || c.localMinuteTo != null)
    parts.push(
      `between ${minuteLabel(c.localMinuteFrom ?? 0)} and ${minuteLabel(c.localMinuteTo ?? 1439)}`
    );
  if (c.maxReplyMinutes != null) parts.push(`reply within ${c.maxReplyMinutes} min`);
  return parts.length ? `If ${parts.join(" and ")}` : "Always";
}

export function stepLabel(step: ReplyCandidate["steps"][number], presets: PresetOption[]): string {
  if (step.type === "wait") return `wait ${step.minutes} min`;
  if (step.type === "set_status") return `Status → ${step.relationshipStatus}`;
  const p = presets.find((x) => x.id === step.presetId);
  const v = step.variantId ? p?.variants.find((x) => x.id === step.variantId) : null;
  return `${p?.name ?? "(missing template)"}${v ? ` (${v.label})` : ""}`;
}

export function summarizeCandidate(c: ReplyCandidate, presets: PresetOption[]): string {
  return c.steps.map((s) => stepLabel(s, presets)).join(" → ");
}
