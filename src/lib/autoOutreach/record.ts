/**
 * Bookkeeping after the bridge confirms (or fails) an automated cold text.
 *
 * This mirrors what a normal confirmed send does — `sendMessage` plus the
 * "sent" half of `resolvePendingInteraction` — without parking a pending
 * interaction: the bridge reports the real outcome, so there is nothing to ask
 * Lukas when he comes back. Nothing here sends anything.
 */

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  imessageOutbox,
  listings,
  messagePresets,
  messageSends,
  type ImessageOutboxRow,
} from "@/db/schema";
import { touchAgentContact } from "@/app/actions";
import { recordAgentLeadSend } from "@/lib/newAgents";
import { partPicksForMessageSend } from "@/lib/template/parts";

/** The confirmed outbound text interaction every send records, shared by both branches. */
async function recordConfirmedText(input: {
  agentId: string;
  listingId: string | null;
  messageSendId: string | null;
  occurredAt: Date;
}): Promise<void> {
  await db.insert(agentInteractions).values({
    agentId: input.agentId,
    listingId: input.listingId,
    channel: "text",
    direction: "outbound",
    outcome: "sent",
    occurredAt: input.occurredAt,
    messageSendId: input.messageSendId,
    source: "app",
  });
}

function revalidateOutreachSurfaces(): void {
  revalidatePath("/");
  revalidatePath("/agents");
  revalidatePath("/messaging");
}

/**
 * Records a confirmed `auto_cold` send exactly as a manual one would be:
 * listing status/contact stamp + message_sends + a confirmed outbound text
 * interaction for a listing, `recordAgentLeadSend` + the interaction for a new
 * agent, and the message_send_id back on the outbox row. Returns that id.
 */
export async function recordColdSent(row: ImessageOutboxRow): Promise<string | null> {
  if (row.messageSendId) return row.messageSendId;
  if (row.kind !== "auto_cold") return null;

  const sentAt = row.sentAt ?? new Date();
  const body = row.parts.join("\n\n");
  let messageSendId: string | null = null;

  if (row.listingId) {
    // sendMessage: initial outreach moves the lead to contacted (or outreach
    // for a template that is about the agent, not the property) and stamps the
    // contact clock.
    const presetRows = row.presetId
      ? await db
          .select({ pitchesListing: messagePresets.pitchesListing })
          .from(messagePresets)
          .where(eq(messagePresets.id, row.presetId))
      : [];
    const sentStatus = presetRows[0]?.pitchesListing === false ? ("outreach" as const) : ("contacted" as const);

    const [lead] = await db
      .update(listings)
      .set({ contactedAt: sentAt, statusChangedAt: sentAt, status: sentStatus })
      .where(eq(listings.id, row.listingId))
      .returning({ agentPhone: listings.agentPhone, agentName: listings.agentName });

    const agentId = lead
      ? await touchAgentContact(row.listingId, lead.agentPhone, lead.agentName)
      : row.agentId;

    if (row.presetId && row.variantId) {
      const partPicks = await partPicksForMessageSend({
        presetId: row.presetId,
        variantId: row.variantId,
        agentId: agentId ?? row.agentId,
        phone: row.recipientPhone,
      });
      const [send] = await db
        .insert(messageSends)
        .values({
          listingId: row.listingId,
          agentId: agentId ?? row.agentId,
          presetId: row.presetId,
          variantId: row.variantId,
          type: "initial_outreach",
          channel: "sms",
          sentAt,
          body,
          recipientName: lead?.agentName ?? null,
          partPicks,
        })
        .returning({ id: messageSends.id });
      messageSendId = send?.id ?? null;
    }

    const interactionAgentId = agentId ?? row.agentId;
    if (interactionAgentId) {
      await recordConfirmedText({
        agentId: interactionAgentId,
        listingId: row.listingId,
        messageSendId,
        occurredAt: sentAt,
      });
    }
  } else if (row.agentId) {
    if (row.presetId && row.variantId) {
      messageSendId = await recordAgentLeadSend(row.agentId, row.presetId, row.variantId, body);
    }

    // The card's own send shape if the card is gone by now: the text still
    // went out, so it still has to be on the agent's record.
    if (!messageSendId && row.presetId && row.variantId) {
      const [agent] = await db
        .select({ name: agents.name })
        .from(agents)
        .where(eq(agents.id, row.agentId));
      const partPicks = await partPicksForMessageSend({
        presetId: row.presetId,
        variantId: row.variantId,
        agentId: row.agentId,
        phone: row.recipientPhone,
      });
      const [send] = await db
        .insert(messageSends)
        .values({
          agentId: row.agentId,
          listingId: null,
          presetId: row.presetId,
          variantId: row.variantId,
          type: "initial_outreach",
          channel: "sms",
          sentAt,
          body,
          recipientName: agent?.name ?? null,
          partPicks,
        })
        .returning({ id: messageSends.id });
      messageSendId = send?.id ?? null;
    }

    await recordConfirmedText({
      agentId: row.agentId,
      listingId: null,
      messageSendId,
      occurredAt: sentAt,
    });

    // recordAgentLeadSend doesn't touch the agent row; a confirmed normal send
    // does (resolvePendingInteraction sets lastContactedAt).
    await db.update(agents).set({ lastContactedAt: sentAt }).where(eq(agents.id, row.agentId));
  }

  if (messageSendId) {
    await db.update(imessageOutbox).set({ messageSendId }).where(eq(imessageOutbox.id, row.id));
  }

  revalidateOutreachSurfaces();
  return messageSendId;
}

/** A failed automated cold text: status and error only — no message_sends, no interaction. */
export async function recordColdFailed(row: ImessageOutboxRow, error: string): Promise<void> {
  await db
    .update(imessageOutbox)
    .set({ status: "failed", error: error.trim() || "send failed" })
    .where(eq(imessageOutbox.id, row.id));
}
