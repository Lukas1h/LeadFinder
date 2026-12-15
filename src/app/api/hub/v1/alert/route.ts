import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { phones } from "@/db/schema";
import { requireHubHost } from "@/lib/phoneHub/hubAuth";
import { notifyPhoneHub } from "@/lib/push";
import { recordBridgeEvents } from "@/lib/bridgeEvents";

/**
 * A phone hub raising (or re-raising) an alert — bridge/hub/ lib/alerts.mjs
 * POSTs `{ key, phoneId, title, body }` once per occurrence. The hub owns the
 * dedupe (same key at most once per 6 h) and the clear, so here it is just a
 * push to every subscribed device; `key` identifies the alert in the hub's own
 * state and isn't stored.
 */

/** Push text has to stay short; the hub may put a log tail in `body`. */
const TITLE_MAX = 120;
const BODY_MAX = 400;
/** Sanity cap on the opaque alert key (`wda-down:iphone-12-pro`). */
const KEY_MAX = 200;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export async function POST(req: Request) {
  const auth = await requireHubHost(req);
  if (auth instanceof Response) return auth;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  }

  const key = text(body.key);
  const title = text(body.title);
  if (!key || key.length > KEY_MAX) {
    return NextResponse.json({ error: "key is required (200 chars max)" }, { status: 400 });
  }
  if (!title) {
    return NextResponse.json({ error: "title is required" }, { status: 400 });
  }

  // phoneId is already part of the hub's title/body; just record which phone
  // (when it's one we know) on the activity event.
  await notifyPhoneHub(title.slice(0, TITLE_MAX), text(body.body).slice(0, BODY_MAX));

  try {
    const now = new Date();
    const rawPhoneId = text(body.phoneId);
    const phoneRow = rawPhoneId
      ? (
          await db
            .select({ id: phones.id, lineId: phones.lineId })
            .from(phones)
            .where(eq(phones.id, rawPhoneId))
        )[0] ?? null
      : null;
    await recordBridgeEvents([
      {
        kind: "hub_alert",
        severity: "warn",
        at: now,
        lineId: phoneRow?.lineId ?? null,
        phoneId: phoneRow?.id ?? null,
        hostId: auth.id,
        title: title.slice(0, TITLE_MAX),
        detail: text(body.body),
        data: { key },
        dedupeKey: `hub_alert:${auth.id}:${key}:${Math.floor(Date.now() / 600000)}`,
      },
    ]);
  } catch (err) {
    console.error("hub alert event failed", auth.id, key, err);
  }

  return NextResponse.json({ ok: true });
}
