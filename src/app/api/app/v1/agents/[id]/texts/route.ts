import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { resolvePendingInteraction, startPendingInteraction } from "@/app/agents/interactionActions";
import { recordAgentLeadSend, recordNewAgentSend } from "@/lib/newAgents";
import { isUuid, notFound, optionalString, withErrors } from "../../../helpers";

/**
 * Record a text sent to an agent directly (no listing behind it) — the app's
 * equivalent of the agent row's Text button.
 *
 * Confirms on the spot for the same reason /listings/:id/texts does: the
 * native composer told us it was sent, so there's no "did it go?" prompt to
 * park it for. startPendingInteraction still writes the outbound interaction,
 * so the text shows up in the timeline exactly as the web's does.
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { id } = await params;
  if (!isUuid(id)) return notFound();

  // A text started from a Follow up tab says which (`followUpFeed`), for that tab's reply rate (follow-up/feeds/stats.ts).
  //
  // A "Newly licensed" card's text says which of the template's variants it
  // sent (`newAgentVariantId`), so the send is recorded with its attribution
  // (see recordNewAgentSend) before the interaction points at it.
  //
  // The contact sheet on a listing-less agent lead sends the template it used
  // and the words that went out (`presetId`, `variantId`, `text`), recorded by
  // recordAgentLeadSend exactly as /listings/:id/texts records a listing's.
  const body = (await req.json().catch(() => null)) as
    | { followUpFeed?: unknown; newAgentVariantId?: unknown; presetId?: unknown; variantId?: unknown; text?: unknown }
    | null;
  const followUpFeed = optionalString(body?.followUpFeed, "followUpFeed");
  const newAgentVariantId = optionalString(body?.newAgentVariantId, "newAgentVariantId");
  const presetId = optionalString(body?.presetId, "presetId");
  const variantId = optionalString(body?.variantId, "variantId");
  const text = optionalString(body?.text, "text");
  const messageSendId =
    presetId && variantId && text
      ? await recordAgentLeadSend(id, presetId, variantId, text)
      : newAgentVariantId
        ? await recordNewAgentSend(id, newAgentVariantId)
        : null;
  if (presetId && variantId && text && !messageSendId) {
    return NextResponse.json({ error: "That text couldn't be recorded — its template doesn't render." }, { status: 400 });
  }

  const interactionId = await startPendingInteraction({ agentId: id, channel: "text", followUpFeed, messageSendId });
  if (interactionId) await resolvePendingInteraction(interactionId, "sent");

  return NextResponse.json({ ok: true, interactionId });
});
