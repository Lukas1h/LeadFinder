"use server";

import { revalidatePath } from "next/cache";
import { sendThreadQuickAction, type ThreadQuickActionSend } from "@/lib/inboxActions";
import { InboxError, markThreadSeen, queueManualText } from "@/lib/imessageInbox";

/** Queues a text typed in the inbox composer; the line's bridge sends it on its next poll. */
export async function sendInboxText(
  lineId: string,
  handle: string,
  text: string,
  agentId?: string,
  followUpFeed?: string | null
): Promise<void> {
  await queueManualText(lineId, handle, text, agentId, [], { followUpFeed });
  revalidatePath("/inbox");
}

/**
 * The reply automation's send button: an email quick action sends for real; a
 * text/Portfolio link queues through the line's bridge. Errors come back as a
 * message rather than throwing, so the confirm UI can show them.
 */
export async function sendInboxQuickAction(
  lineId: string,
  handle: string,
  presetId: string,
  email?: string
): Promise<{ error: string } | (ThreadQuickActionSend & { error?: undefined })> {
  try {
    const result = await sendThreadQuickAction(lineId, handle, presetId, { email });
    revalidatePath("/inbox");
    return result;
  } catch (err) {
    if (err instanceof InboxError) return { error: err.message };
    throw err;
  }
}

export async function markInboxThreadSeen(lineId: string, handle: string): Promise<void> {
  const changed = await markThreadSeen(lineId, handle);
  if (changed > 0) revalidatePath("/inbox");
}
