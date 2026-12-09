"use server";

// Server actions behind the Leads page's listing-less agent cards ("Newly
// licensed", src/lib/newAgents.ts): the same contact dialog as a listing
// lead, pointed at the agent instead.

import { revalidatePath } from "next/cache";
import { startPendingInteraction } from "@/app/agents/interactionActions";
import { getAgentLeadOptions, passNewAgent, recordAgentLeadSend, type AgentLeadOption } from "@/lib/newAgents";

/** The dialog's templates for this agent (section templates, then Blank). */
export async function getAgentLeadMessageOptions(agentId: string): Promise<{ presets: AgentLeadOption[] }> {
  return { presets: await getAgentLeadOptions(agentId) };
}

/**
 * The dialog's Send: records the send with the words actually sent, and parks
 * the outbound text as a pending interaction linked to it, like any other
 * Messages hand-off. Then revalidates "/".
 */
export async function sendAgentLeadMessage(
  agentId: string,
  presetId: string,
  variantId: string,
  text: string
): Promise<void> {
  const messageSendId = await recordAgentLeadSend(agentId, presetId, variantId, text);
  // The engine refused it (or the card is gone): record nothing, start no interaction.
  if (!messageSendId) return;
  await startPendingInteraction({ agentId, channel: "text", messageSendId });
  revalidatePath("/");
}

/** The dialog's Call: a pending call on the agent. */
export async function startAgentLeadCall(agentId: string): Promise<void> {
  await startPendingInteraction({ agentId, channel: "call" });
}

/** A card's Pass: passNewAgent, then revalidates "/". */
export async function passNewAgentCard(agentId: string): Promise<void> {
  await passNewAgent(agentId);
  revalidatePath("/");
}
