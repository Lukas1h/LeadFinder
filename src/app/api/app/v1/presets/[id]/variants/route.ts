import { requireAppAuth } from "@/lib/appApiAuth";
import { createVariant } from "@/app/messaging/actions";
import { BadBody, badRequest, isUuid, notFound, optionalString, readJson, requiredString, withErrors } from "../../../helpers";

/**
 * Add a variant to a template: `label`, `body`, `moreMessages` (the texts sent
 * after the body, each its own text) and `subject` for an email. The extras'
 * limits and template validation are the web editor's (createVariant): at most
 * 10, 1600 characters each, blanks dropped, every one checked with the same
 * validateTemplate call as the body.
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { id } = await params;
  if (!isUuid(id)) return notFound();

  const body = await readJson(req);
  const moreMessages = optionalStringArray(body.moreMessages, "moreMessages");
  const result = await createVariant(id, {
    label: requiredString(body.label, "label"),
    body: requiredString(body.body, "body"),
    subject: optionalString(body.subject, "subject") ?? undefined,
    ...(moreMessages !== undefined ? { moreMessages } : {}),
  });
  if (result.error) return badRequest(result.error);
  return Response.json({ ok: true });
});

/** `string[]` or omitted; the editor's own limits and template checks run in createVariant. */
function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new BadBody(`${field} must be an array of strings`);
  }
  return value as string[];
}
