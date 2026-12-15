"use server";

import { revalidatePath } from "next/cache";
import { clearPause, setAutoSend } from "@/lib/autoOutreach/status";
import { resumeHeldLine } from "@/lib/autoOutreach/healthDb";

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

/** "Keep sending" on the held-for-today banner. */
export async function resumeHeldAction(lineId: string): Promise<void> {
  await resumeHeldLine(lineId);
  revalidatePath("/");
}
