import type { AgentRelationshipStatus } from "@/db/schema";

/**
 * Step 3 of the reply pipeline: STOP / hostile / not-interested-with-stop never
 * gets a reply. The bookkeeping is exactly the inbox's existing auto-decline
 * (lib/imessageInbox.ts autoDeclineInboundReply), so the agent is marked
 * declined the same way the Declined button would, with the same interaction
 * note and without downgrading a past client.
 *
 * Imported lazily to keep the ingest ↔ auto-reply module graph acyclic.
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
