import { NextResponse, after } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, type ImessageLine } from "@/db/schema";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
import { heartbeatBridgeEvents, recordBridgeEvents } from "@/lib/bridgeEvents";

/** Set when a line's Mac isn't signed into the Apple ID that owns the number. */
const ACCOUNT_PAUSED_REASON = "Mac not signed in as the line's number";

/**
 * A line's bridge checking in: stamps it online and records what it reported
 * (bridge version, the handles it can send from, whether Messages has the
 * right account). A signed-out Mac pauses the line, but never overwrites a
 * pause that is already there — a different reason (3 failures) is the more
 * useful one to show Lukas.
 */
export async function POST(req: Request) {
  const auth = await requireBridgeLine(req);
  if (auth instanceof Response) return auth;
  const line: ImessageLine = auth;
  const now = new Date();

  const body = (await req.json().catch(() => null)) as {
    version?: unknown;
    aliases?: unknown;
    accountOk?: unknown;
    info?: unknown;
  } | null;

  const aliases = Array.isArray(body?.aliases)
    ? body.aliases.filter((alias): alias is string => typeof alias === "string")
    : [];
  const accountOk = body?.accountOk !== false;
  const info =
    body?.info != null && typeof body.info === "object" && !Array.isArray(body.info)
      ? (body.info as Record<string, unknown>)
      : {};

  const [updated] = await db
    .update(imessageLines)
    .set({
      lastSeenAt: now,
      lastSeenInfo: {
        ...info,
        version: typeof body?.version === "string" ? body.version : null,
        aliases,
        accountOk,
      },
      ...(body?.accountOk === false
        ? { pausedReason: sql`coalesce(${imessageLines.pausedReason}, ${ACCOUNT_PAUSED_REASON})` }
        : {}),
    })
    .where(eq(imessageLines.id, line.id))
    .returning({ pausedReason: imessageLines.pausedReason });

  // Hardware history is bookkeeping, never part of the heartbeat: record it
  // after the response so the bridge is never delayed or failed by it.
  after(async () => {
    try {
      const events = heartbeatBridgeEvents(line, line.lastSeenAt, info, now);
      await recordBridgeEvents(events);
    } catch (err) {
      console.error("bridge heartbeat events failed", line.id, err);
    }
  });

  return NextResponse.json({ ok: true, paused: updated?.pausedReason != null });
}
