import { randomUUID } from "node:crypto";
import { asc, eq, max } from "drizzle-orm";
import { db } from "@/db";
import {
  automationVersions,
  automations,
  AUTOMATION_KINDS,
  AUTOMATION_MODES,
  type Automation,
  type AutomationKind,
  type AutomationMode,
  type AutomationVersion,
} from "@/db/schema";
import type { SpecIssue } from "./spec";
import { validateSpecFull } from "./validate";

/**
 * The only writes to automations/automation_versions. Specs are immutable
 * versions; a save appends the next version and moves the automation's
 * current pointer to it. Every input goes through validateSpecFull first so an
 * invalid spec is never persisted (runs pin a version forever).
 *
 * Mode changes live here for server actions only — the agent API must never
 * import setMode (only Lukas flips a mode, docs/AUTOMATIONS.md rule 4).
 */

export type CreatedBy = "lukas" | "agent" | "seed";

export interface AutomationRecord {
  automation: Automation;
  current: AutomationVersion | null;
}

export interface SaveVersionResult {
  error?: string;
  issues?: SpecIssue[];
  version?: number;
}

const KEY_RE = /^[a-z][a-z0-9-]*$/;

function normalizeNote(note: string | null | undefined): string | null {
  const trimmed = note?.trim();
  return trimmed ? trimmed : null;
}

/** Every automation with its current version (small tables; one join). */
export async function listAutomations(): Promise<AutomationRecord[]> {
  const rows = await db
    .select({ automation: automations, current: automationVersions })
    .from(automations)
    .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
    .orderBy(asc(automations.createdAt), asc(automations.key));
  return rows.map((row) => ({ automation: row.automation, current: row.current ?? null }));
}

export async function getAutomationByKey(key: string): Promise<AutomationRecord | null> {
  const rows = await db
    .select({ automation: automations, current: automationVersions })
    .from(automations)
    .leftJoin(automationVersions, eq(automationVersions.id, automations.currentVersionId))
    .where(eq(automations.key, key))
    .limit(1);
  const row = rows[0];
  return row ? { automation: row.automation, current: row.current ?? null } : null;
}

/**
 * Validates and saves a new immutable version, then points the automation's
 * current version at it. Returns the validation issues instead of writing
 * anything when the spec is invalid.
 */
export async function saveVersion(
  key: string,
  specInput: unknown,
  opts: { note?: string | null; createdBy: CreatedBy }
): Promise<SaveVersionResult> {
  if (!KEY_RE.test(key)) return { error: "Invalid automation key" };
  if (!(["lukas", "agent", "seed"] as const).includes(opts.createdBy)) {
    return { error: "Invalid createdBy" };
  }

  // The kind determines the validation rules, so read it before validating.
  const existing = await db
    .select({ id: automations.id, kind: automations.kind })
    .from(automations)
    .where(eq(automations.key, key))
    .limit(1);
  if (existing.length === 0) return { error: "Automation not found" };
  const automationId = existing[0].id;
  const kind = existing[0].kind as AutomationKind;

  const validated = await validateSpecFull(specInput, kind);
  if (!validated.ok || !validated.spec) {
    return {
      error: validated.issues[0]?.message ?? "The spec is invalid",
      issues: validated.issues,
    };
  }

  const [latest] = await db
    .select({ version: max(automationVersions.version) })
    .from(automationVersions)
    .where(eq(automationVersions.automationId, automationId));
  const next = (latest?.version ?? 0) + 1;
  const versionId = randomUUID();

  try {
    await db.batch([
      db.insert(automationVersions).values({
        id: versionId,
        automationId,
        version: next,
        spec: validated.spec as unknown as Record<string, unknown>,
        note: normalizeNote(opts.note),
        createdBy: opts.createdBy,
      }),
      db
        .update(automations)
        .set({ currentVersionId: versionId, updatedAt: new Date() })
        .where(eq(automations.id, automationId)),
    ]);
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not save the version" };
  }
  return { version: next };
}

/**
 * Creates an automation plus its first version. New rows start `off` — only
 * Lukas's mode switch can change that, so any other mode is rejected here.
 */
export async function createAutomation(input: {
  key: string;
  name: string;
  description?: string | null;
  spec: unknown;
  kind?: AutomationKind;
  mode?: AutomationMode;
  createdBy?: CreatedBy;
}): Promise<{ error?: string; issues?: SpecIssue[]; automationId?: string }> {
  const key = input.key.trim();
  if (!KEY_RE.test(key)) return { error: "Key must be a lowercase slug (letters, digits, dashes)" };
  const name = input.name.trim();
  if (!name) return { error: "Name is required" };
  const kind = input.kind ?? "follow_up";
  if (!(AUTOMATION_KINDS as readonly string[]).includes(kind)) return { error: "Invalid automation kind" };
  const mode = input.mode ?? "off";
  if (mode !== "off") return { error: "New automations must start off" };
  const createdBy = input.createdBy ?? "seed";

  const existing = await db
    .select({ id: automations.id })
    .from(automations)
    .where(eq(automations.key, key))
    .limit(1);
  if (existing.length > 0) return { error: `Automation "${key}" already exists` };

  const validated = await validateSpecFull(input.spec, kind);
  if (!validated.ok || !validated.spec) {
    return {
      error: validated.issues[0]?.message ?? "The spec is invalid",
      issues: validated.issues,
    };
  }

  const automationId = randomUUID();
  const versionId = randomUUID();
  try {
    // No FK sits on current_version_id, so both rows can go in one batch.
    await db.batch([
      db.insert(automations).values({
        id: automationId,
        key,
        name,
        description: normalizeNote(input.description),
        mode: "off",
        kind,
        currentVersionId: versionId,
      }),
      db.insert(automationVersions).values({
        id: versionId,
        automationId,
        version: 1,
        spec: validated.spec as unknown as Record<string, unknown>,
        note: null,
        createdBy,
      }),
    ]);
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not create the automation" };
  }
  return { automationId };
}

/** Mode changes are for server actions only (never API routes or scripts). */
export async function setMode(key: string, mode: AutomationMode): Promise<{ error?: string }> {
  if (!KEY_RE.test(key)) return { error: "Invalid automation key" };
  if (!(AUTOMATION_MODES as readonly string[]).includes(mode)) return { error: "Invalid mode" };
  const updated = await db
    .update(automations)
    .set({ mode, updatedAt: new Date() })
    .where(eq(automations.key, key))
    .returning({ key: automations.key });
  if (updated.length === 0) return { error: "Automation not found" };
  return {};
}

/**
 * Phase 2 switch: whether the graph (true) or the legacy runtime (false)
 * decides for a cold_outreach / first_reply automation. Server-action only;
 * follow_up automations use `mode` instead.
 */
export async function setEngineActive(key: string, on: boolean): Promise<{ error?: string }> {
  if (!KEY_RE.test(key)) return { error: "Invalid automation key" };
  if (typeof on !== "boolean") return { error: "Invalid switch value" };
  const [existing] = await db
    .select({ id: automations.id, kind: automations.kind })
    .from(automations)
    .where(eq(automations.key, key))
    .limit(1);
  if (!existing) return { error: "Automation not found" };
  if (existing.kind !== "cold_outreach" && existing.kind !== "first_reply") {
    return { error: "Only cold outreach and auto-reply automations have an engine switch" };
  }
  await db
    .update(automations)
    .set({ engineActive: on, updatedAt: new Date() })
    .where(eq(automations.id, existing.id));
  return {};
}
