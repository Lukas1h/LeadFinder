import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { ACTIVE_AUTOMATION_RUN_STATUSES, automationRuns } from "@/db/schema";

/**
 * Agents with a run parked in an active state across any automation
 * (`awaiting_approval | scheduled | waiting`, schema.ts). The runtime also
 * enforces one active run per agent with a partial unique index; the Follow Up
 * feeds use this set to hide anyone already in an automation so Lukas isn't
 * asked to text them by hand while a follow-up is queued.
 */
export async function agentsInActiveAutomation(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ agentId: automationRuns.agentId })
    .from(automationRuns)
    .where(inArray(automationRuns.status, [...ACTIVE_AUTOMATION_RUN_STATUSES]));
  return new Set(rows.map((row) => row.agentId));
}
