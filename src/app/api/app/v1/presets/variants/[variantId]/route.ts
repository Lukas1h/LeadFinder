import { eq } from "drizzle-orm";
import { db } from "@/db";
import { messagePresetVariants } from "@/db/schema";
import { requireAppAuth } from "@/lib/appApiAuth";
import { toggleVariant, updateVariant } from "@/app/messaging/actions";
import { BadBody, badRequest, isUuid, notFound, optionalString, readJson, requiredString, withErrors } from "../../../helpers";

/**
 * Edit one variant's wording: `label`, `body`, `moreMessages` (the texts sent
 * after the body, each its own text; omit to leave them as they are, send `[]`
 * to clear them) and `subject` for an email. Sending `moreMessages` alone keeps
 * the variant's wording. `enabled` alone switches it in or out of the rotation.
 *
 * The extras' limits and template validation are the web editor's
 * (updateVariant): at most 10, 1600 characters each, blanks dropped, every one
 * checked with the same validateTemplate call as the body.
 */
export const PATCH = withErrors(async (req: Request, { params }: { params: Promise<{ variantId: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { variantId } = await params;
  if (!isUuid(variantId)) return notFound();

  const body = await readJson(req);
  const moreMessages = optionalStringArray(body.moreMessages, "moreMessages");
  if (body.body !== undefined || body.label !== undefined || moreMessages !== undefined) {
    let label: string;
    let text: string;
    let subject: string | undefined;
    if (body.label !== undefined || body.body !== undefined) {
      label = requiredString(body.label, "label");
      text = requiredString(body.body, "body");
      subject = optionalString(body.subject, "subject") ?? undefined;
    } else {
      // Only the extra texts changed: keep the wording they follow.
      const [variant] = await db
        .select({
          label: messagePresetVariants.label,
          body: messagePresetVariants.body,
          subject: messagePresetVariants.subject,
        })
        .from(messagePresetVariants)
        .where(eq(messagePresetVariants.id, variantId));
      if (!variant) return notFound();
      label = variant.label;
      text = variant.body;
      subject = variant.subject ?? undefined;
    }

    const result = await updateVariant(variantId, {
      label,
      body: text,
      subject,
      ...(moreMessages !== undefined ? { moreMessages } : {}),
    });
    if (result.error) return badRequest(result.error);
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw new BadBody("enabled must be true or false");
    await toggleVariant(variantId, body.enabled);
  }
  return Response.json({ ok: true });
});

/** `string[]` or omitted; the editor's own limits and template checks run in updateVariant. */
function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new BadBody(`${field} must be an array of strings`);
  }
  return value as string[];
}
