"use server";

import { revalidatePath } from "next/cache";
import { clearPause, setAutoSend } from "@/lib/autoOutreach/status";

/** The Leads tab's automatic-texting switch for one iMessage line. */
export async function setAutoSendAction(lineId: string, on: boolean): Promise<void> {
  await setAutoSend(lineId, on);
  revalidatePath("/");
}

/** "Resume" on the paused banner. */
export async function clearPauseAction(lineId: string): Promise<void> {
  await clearPause(lineId);
  revalidatePath("/");
}
