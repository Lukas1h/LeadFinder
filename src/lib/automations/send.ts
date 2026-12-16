import type { AutomationRun } from "@/db/schema";
import { sendThreadQuickAction } from "@/lib/inboxActions";
import type { PendingSend } from "./spec";

/**
 * Queues one parked automation send into the line's outbox. The stored
 * pending send already carries the exact parts, last template's preset and the
 * variant it rendered with, so the bridge sends exactly what Lukas approved /
 * the run rendered. `automationRunId` and `followUpFeed` ride on the outbox row
 * so inbound ingest can cancel it with its run and book the confirmed send
 * against the run + Follow Up feed.
 */
export async function queuePendingSend(
  run: Pick<AutomationRun, "id" | "lineId" | "handle">,
  pending: PendingSend
): Promise<{ ok: true; outboxId: string } | { ok: false; error: string }> {
  if (!run.lineId) return { ok: false, error: "The run has no sending line." };
  if (pending.parts.length === 0) return { ok: false, error: "The send has no messages to send." };
  try {
    const sent = await sendThreadQuickAction(run.lineId, run.handle, pending.presetId, {
      variantId: pending.variantId,
      parts: pending.parts,
      automationRunId: run.id,
      followUpFeed: pending.feed,
    });
    if (sent.kind !== "text" || !sent.outboxId) {
      return { ok: false, error: "The send did not queue a text." };
    }
    return { ok: true, outboxId: sent.outboxId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not queue the text." };
  }
}
