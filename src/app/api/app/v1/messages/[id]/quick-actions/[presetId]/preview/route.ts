import { requireAppAuth } from "@/lib/appApiAuth";
import { previewQuickActionEmail } from "@/app/messaging/replyActions";
import { badRequest, isUuid, notFound, optionalString, readJson, withErrors } from "../../../../../helpers";

/**
 * The email an email quick action would send, exactly as it will read. Sends
 * and makes nothing. Body: optional `email` (the address to show; blank =
 * the one on file) and `portfolioLinkId` (the Create portfolio step's link,
 * validated; {{portfolioLink}} still resolves to their newest existing one).
 * An agent with no portfolio link gets a 400 "No portfolio link for …,
 * make one first" instead of a body. Returns
 * `{ to, subject, body, variantId, attachments, inlinePhotos }`; pass
 * `variantId` back to POST .. so the send is this wording.
 */
export const POST = withErrors(
  async (req: Request, { params }: { params: Promise<{ id: string; presetId: string }> }) => {
    const denied = requireAppAuth(req);
    if (denied) return denied;
    const { id, presetId } = await params;
    if (!isUuid(id) || !isUuid(presetId)) return notFound();

    const body = await readJson(req);
    const portfolioLinkId = optionalString(body.portfolioLinkId, "portfolioLinkId");
    if (portfolioLinkId && !isUuid(portfolioLinkId)) return badRequest("portfolioLinkId must be a uuid");
    const result = await previewQuickActionEmail(id, presetId, {
      email: optionalString(body.email, "email"),
      portfolioLinkId,
    });
    if (result.error || !result.preview) return badRequest(result.error ?? "Couldn't render it");
    return Response.json(result.preview);
  }
);
