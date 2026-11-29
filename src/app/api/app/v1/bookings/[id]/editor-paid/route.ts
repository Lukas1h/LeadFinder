import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { getBookingWithDetails } from "@/app/booked/actions";
import { setEditorPaid } from "@/lib/shooters";
import { getMarkets } from "@/lib/marketsData";
import { bookingJson } from "../../../serialize";
import { badRequest, isUuid, notFound, readJson, withErrors } from "../../../helpers";

/**
 * "Paid" for the photo editor. Body `{ paid: true }` (via "expense", the
 * default) logs the editor's cost as a Subcontractors expense on the job,
 * like shooter-paid. `{ paid: true, via: "balance", amountCents: 402,
 * editorName?: "Pixlmob", reference?: "<order id>" }` records a payment from
 * the prepaid Pixlmob balance: the exact cost and time, no expense (the
 * top-ups are the expenses); repeating it is safe. `{ paid: false }` undoes
 * either. Paying needs a cost above $0 — else a 400.
 */
export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { id } = await params;
  if (!isUuid(id)) return notFound();

  const body = await readJson(req);
  if (typeof body.paid !== "boolean") return badRequest("paid must be true or false");
  const via = body.via ?? "expense";
  if (via !== "expense" && via !== "balance") return badRequest('via must be "expense" or "balance"');
  if (body.amountCents !== undefined && (typeof body.amountCents !== "number" || !Number.isInteger(body.amountCents) || body.amountCents <= 0)) {
    return badRequest("amountCents must be a positive whole number");
  }
  if (body.editorName !== undefined && body.editorName !== null && typeof body.editorName !== "string") return badRequest("editorName must be a string");
  if (body.reference !== undefined && body.reference !== null && typeof body.reference !== "string") return badRequest("reference must be a string");

  const result = await setEditorPaid(id, body.paid, {
    via,
    amountCents: body.amountCents as number | undefined,
    editorName: body.editorName as string | null | undefined,
    reference: body.reference as string | null | undefined,
  });
  if (result.error) return badRequest(result.error);

  const [fresh, mk] = await Promise.all([getBookingWithDetails(id), getMarkets()]);
  return NextResponse.json({ ok: true, booking: fresh ? bookingJson(fresh, mk) : null });
});
