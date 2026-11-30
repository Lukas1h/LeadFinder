"use server";

// Server actions behind the Leads page's "Newly licensed" cards (src/lib/newAgents.ts).

import { revalidatePath } from "next/cache";
import { startPendingInteraction } from "@/app/agents/interactionActions";
import { passNewAgent, recordNewAgentSend } from "@/lib/newAgents";

/**
 * A card's Text tap: records the send (recordNewAgentSend) and parks the
 * outbound text as a pending interaction linked to it (startPendingInteraction
 * with messageSendId), exactly like any other Text hand-off. Then revalidates "/".
 */
export async function startNewAgentText(agentId: string, variantId: string | null): Promise<void> {
  // null is fine (no card any more, or the template has no variant): the
  // interaction alone still says he texted, same as the cold-card path.
  const messageSendId = variantId ? await recordNewAgentSend(agentId, variantId) : null;
  await startPendingInteraction({ agentId, channel: "text", messageSendId });
  revalidatePath("/");
}

/** A card's Pass: passNewAgent, then revalidates "/". */
export async function passNewAgentCard(agentId: string): Promise<void> {
  await passNewAgent(agentId);
  revalidatePath("/");
}
