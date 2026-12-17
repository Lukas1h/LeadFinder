import { NextResponse } from "next/server";
import { requireHubHost } from "@/lib/phoneHub/hubAuth";
import { completeThreadScreenshot, SCREENSHOT_IMAGE_MAX_CHARS } from "@/lib/threadScreenshot";

/**
 * The phone hub posting a thread screenshot's result (bridge/hub/
 * lib/screenshot.mjs): `{ id, phoneId, ok, imageBase64 }` on success, or
 * `{ id, phoneId, ok: false, error }` when the capture failed on the phone.
 * The PNG is stored on the request row for the web inbox to poll and show.
 */

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export async function POST(req: Request) {
  const auth = await requireHubHost(req);
  if (auth instanceof Response) return auth;
  void auth;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  }

  const id = text(body.id);
  const phoneId = text(body.phoneId) || null;
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
  if (typeof body.ok !== "boolean") return NextResponse.json({ error: "ok must be a boolean" }, { status: 400 });

  const imageBase64 = typeof body.imageBase64 === "string" ? body.imageBase64 : "";
  if (body.ok) {
    if (!imageBase64) return NextResponse.json({ error: "imageBase64 is required on success" }, { status: 400 });
    if (imageBase64.length > SCREENSHOT_IMAGE_MAX_CHARS) {
      return NextResponse.json({ error: "imageBase64 too large" }, { status: 413 });
    }
  }

  const recorded = await completeThreadScreenshot(id, {
    ok: body.ok,
    imageBase64: body.ok ? imageBase64 : null,
    error: body.ok ? null : text(body.error) || "screenshot failed on the phone",
    phoneId,
  });
  if (!recorded) return NextResponse.json({ error: "unknown screenshot id" }, { status: 404 });

  return NextResponse.json({ ok: true });
}
