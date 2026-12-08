"use server";

import { revalidatePath } from "next/cache";
import { markThreadSeen, queueManualText } from "@/lib/imessageInbox";

/** Queues a text typed in the inbox composer; the line's bridge sends it on its next poll. */
export async function sendInboxText(lineId: string, handle: string, text: string, agentId?: string): Promise<void> {
  await queueManualText(lineId, handle, text, agentId);
  revalidatePath("/inbox");
}

export async function markInboxThreadSeen(lineId: string, handle: string): Promise<void> {
  const changed = await markThreadSeen(lineId, handle);
  if (changed > 0) revalidatePath("/inbox");
}
