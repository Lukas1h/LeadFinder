import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agents, type AgentRelationshipStatus } from "@/db/schema";
import { setAgentRelationshipStatus } from "@/lib/agentIdentity";

/**
 * Step 3 of the reply pipeline, and the flow's relationship-status
 * bookkeeping:
 *
 * - STOP / hostile / not-interested-with-stop never gets a reply. The
 *   bookkeeping is exactly the inbox's existing auto-decline
 *   (lib/imessageInbox.ts autoDeclineInboundReply), so the agent is marked
 *   declined the same way the Declined button would, with the same
 *   interaction note and without downgrading a past client.
 * - In an `approve`/`live` market the flow owns the status: ingest no longer
 *   warms a cold agent, and the chosen candidate's `set_status` steps set it.
 *   When the flow ends without setting one (no run, flagged, failed, shadow,
 *   dismissed, interrupted by another text, or sent with no status step),
 *   `warmIfStillCold` applies the plain reply-means-warm rule — but only if
 *   the agent is still cold/ignored at that moment, so it can never undo a
 *   `set_status` step or a decline.
 *
 * Imported lazily where that keeps the ingest ↔ auto-reply module graph acyclic.
 */

export interface DoNotContactInput {
  agentId: string;
  agentName: string | null;
  relationshipStatus: AgentRelationshipStatus;
  handle: string;
  sentAt: Date;
  body: string | null;
  /** The joined first-reply burst, for the "Auto-declined: …" note. */
  burstText: string;
}

export async function markDoNotContact(input: DoNotContactInput): Promise<void> {
  const { autoDeclineInboundReply } = await import("@/lib/imessageInbox");
  await autoDeclineInboundReply(input);
}

/**
 * The fallback warm: a cold/ignored agent answered, but nothing in the flow
 * set their status. Re-reads the status first, so a step's `set_status`
 * (warm, interested, worked_once, declined, …) or the STOP path always wins.
 * Returns whether it changed anything.
 */
export async function warmIfStillCold(agentId: string): Promise<boolean> {
  const [agent] = await db
    .select({ status: agents.relationshipStatus })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!agent) return false;
  if (agent.status !== "cold" && agent.status !== "ignored") return false;
  await setAgentRelationshipStatus(agentId, "warm");
  return true;
}
