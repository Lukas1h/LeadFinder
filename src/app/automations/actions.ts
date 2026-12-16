"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { AUTOMATION_MODES, type AutomationKind, type AutomationMode } from "@/db/schema";
import { approveRun, dismissRun } from "@/lib/automations/runtime";
import { simulate } from "@/lib/automations/simulate";
import type { AutomationSpec, SimulateResult, SpecIssue } from "@/lib/automations/spec";
import { getAutomationByKey, saveVersion, setEngineActive, setMode } from "@/lib/automations/store";
import { parseSpecText } from "@/lib/automations/text";
import { validateSpecFull } from "@/lib/automations/validate";

/**
 * Writes for the Automations page. Spec saves append a validated version,
 * mode changes are Lukas-only from this page (never an API), and approve /
 * dismiss are the one-tap decisions on prepared sends. Nothing here enrolls or
 * sends anything by itself — the runtime does that on its next pass.
 */

function firstError(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join(".") || "form"}: ${issue.message}` : "Check the form";
}

function revalidate(key?: string) {
  revalidatePath("/automations");
  if (key) revalidatePath(`/automations/${encodeURIComponent(key)}`);
}

const keySchema = z.string().trim().min(1).max(100);

/** Resolves either YAML/JSON text or a stored/raw spec into a validated spec. */
async function specFromTextOrValue(
  text: string | null | undefined,
  value?: unknown,
  kind: AutomationKind = "follow_up"
): Promise<{ ok: true; spec: AutomationSpec } | { ok: false; error: string; issues?: SpecIssue[] }> {
  let input: unknown = value;
  if (text != null && text.trim().length > 0) {
    const parsed = parseSpecText(text);
    if (!parsed.ok) return { ok: false, error: `YAML: ${parsed.error}` };
    input = parsed.value;
  }
  if (input === undefined) return { ok: false, error: "A spec is required" };
  const validated = await validateSpecFull(input, kind);
  if (!validated.ok || !validated.spec) {
    return {
      ok: false,
      error: validated.issues[0]?.message ?? "The spec is invalid",
      issues: validated.issues,
    };
  }
  return { ok: true, spec: validated.spec };
}

export async function saveSpecAction(
  key: string,
  text: string,
  note?: string | null
): Promise<{ error?: string; issues?: SpecIssue[]; version?: number }> {
  const parsed = z
    .object({
      key: keySchema,
      text: z.string().min(1, "The spec is empty"),
      note: z.string().max(500).nullable().optional(),
    })
    .safeParse({ key, text, note });
  if (!parsed.success) return { error: firstError(parsed.error) };

  const textParsed = parseSpecText(parsed.data.text);
  if (!textParsed.ok) return { error: `YAML: ${textParsed.error}` };

  const result = await saveVersion(parsed.data.key, textParsed.value, {
    note: parsed.data.note ?? null,
    createdBy: "lukas",
  });
  if (result.error || result.issues) {
    return { error: result.error, issues: result.issues, version: result.version };
  }
  revalidate(parsed.data.key);
  return { version: result.version };
}

export async function setModeAction(key: string, mode: AutomationMode): Promise<{ error?: string }> {
  const parsed = z
    .object({ key: keySchema, mode: z.enum(AUTOMATION_MODES) })
    .safeParse({ key, mode });
  if (!parsed.success) return { error: firstError(parsed.error) };
  const result = await setMode(parsed.data.key, parsed.data.mode);
  if (result.error) return result;
  revalidate(parsed.data.key);
  return {};
}

/** Phase 2: puts the graph in control of cold_outreach / first_reply (Lukas-only). */
export async function setEngineActiveAction(key: string, on: boolean): Promise<{ error?: string }> {
  const parsed = z
    .object({ key: keySchema, on: z.boolean() })
    .safeParse({ key, on });
  if (!parsed.success) return { error: firstError(parsed.error) };
  const result = await setEngineActive(parsed.data.key, parsed.data.on);
  if (result.error) return result;
  revalidate(parsed.data.key);
  return {};
}

/** Checks YAML/JSON against the automation's kind rules without saving or simulating. */
export async function validateSpecAction(
  key: string,
  text: string
): Promise<{ error?: string; issues?: SpecIssue[] }> {
  const parsed = z.object({ key: keySchema, text: z.string().min(1, "The spec is empty") }).safeParse({ key, text });
  if (!parsed.success) return { error: firstError(parsed.error) };
  const record = await getAutomationByKey(parsed.data.key);
  if (!record) return { error: "Automation not found" };
  const textParsed = parseSpecText(parsed.data.text);
  if (!textParsed.ok) return { error: `YAML: ${textParsed.error}` };
  const kind = (record.automation.kind as AutomationKind | undefined) ?? "follow_up";
  const validated = await validateSpecFull(textParsed.value, kind);
  return validated.ok ? { issues: [] } : { issues: validated.issues };
}

export async function simulateAction(
  key: string,
  text?: string | null
): Promise<{ error?: string; issues?: SpecIssue[]; result?: SimulateResult }> {
  const parsed = z
    .object({ key: keySchema, text: z.string().nullable().optional() })
    .safeParse({ key, text });
  if (!parsed.success) return { error: firstError(parsed.error) };

  const record = await getAutomationByKey(parsed.data.key);
  let specInput: unknown;
  if (parsed.data.text != null && parsed.data.text.trim().length > 0) {
    specInput = parsed.data.text;
  } else {
    if (!record) return { error: "Automation not found" };
    if (!record.current) return { error: "This automation has no saved version yet" };
    specInput = record.current.spec;
  }
  const kind = (record?.automation.kind as AutomationKind | undefined) ?? "follow_up";

  const resolved = await specFromTextOrValue(
    typeof specInput === "string" ? specInput : undefined,
    typeof specInput === "string" ? undefined : specInput,
    kind
  );
  if (!resolved.ok) return { error: resolved.error, issues: resolved.issues };

  // Simulate is follow-up-only. Legacy kinds still use this action to
  // validate YAML from the dashboard, so validate and return no dry-run.
  if (kind !== "follow_up") return { issues: [] };

  try {
    const result = await simulate(resolved.spec, {});
    return { result };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Simulation failed" };
  }
}

export async function approveRunAction(id: string): Promise<{ error?: string }> {
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) return { error: "Bad run id" };
  const result = await approveRun(parsed.data);
  if (result.error) return result;
  revalidatePath("/automations");
  revalidatePath("/inbox");
  return {};
}

export async function dismissRunAction(id: string): Promise<{ error?: string }> {
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) return { error: "Bad run id" };
  const result = await dismissRun(parsed.data);
  if (result.error) return result;
  revalidatePath("/automations");
  revalidatePath("/inbox");
  return {};
}
