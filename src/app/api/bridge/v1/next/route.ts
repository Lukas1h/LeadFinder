import { NextResponse } from "next/server";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox } from "@/db/schema";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
import { dispatchDueRuns } from "@/lib/autoReply/dispatch";
import { coldSendDue, randomGapMs } from "@/lib/autoOutreach/pacing";
import { claimNextCold } from "@/lib/autoOutreach/pick";
import { countColdSentToday } from "@/lib/autoOutreach/status";

/** A claimed row still "sending" after this long died with its bridge. */
const BRIDGE_TIMEOUT_MS = 10 * 60 * 1000;
const BRIDGE_TIMEOUT_REASON = "bridge timeout";

interface ClaimedJob {
  id: string;
  recipient_phone: string;
  parts: string[];
  /** jsonb in Postgres; the Neon driver normally parses it, but tolerate a string. */
  attachments?: unknown;
  [key: string]: unknown;
}

function claimedAttachments(value: unknown): { name?: unknown; contentType?: unknown }[] {
  if (Array.isArray(value)) return value as { name?: unknown; contentType?: unknown }[];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as { name?: unknown; contentType?: unknown }[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The bridge asking for something to send. Manual texts go first, then (only
 * when pacing allows) one new cold text, created and claimed in this call.
 *
 * Manual rows are claimed with a single conditional UPDATE so two bridges (or
 * two pollers on one Mac) can't take the same text.
 */
export async function POST(req: Request) {
  const auth = await requireBridgeLine(req);
  if (auth instanceof Response) return auth;
  const line = auth;

  try {
    const now = new Date();

    // A row that has been "sending" for 10 minutes lost its bridge. Report it
    // failed and never resend it on its own — the message may well have gone.
    await db
      .update(imessageOutbox)
      .set({ status: "failed", error: BRIDGE_TIMEOUT_REASON })
      .where(
        and(
          eq(imessageOutbox.status, "sending"),
          lt(imessageOutbox.claimedAt, new Date(now.getTime() - BRIDGE_TIMEOUT_MS))
        )
      );

    // Auto replies whose 2-10 minute delay is up become manual outbox rows
    // now, so the claim below picks them up in this same poll.
    try {
      await dispatchDueRuns(now);
    } catch (err) {
      console.error("auto-reply dispatch failed", err);
    }

    const manual = await db.execute<ClaimedJob>(sql`
      update ${imessageOutbox}
         set status = 'sending', claimed_at = now(), attempts = attempts + 1
       where id = (
         select id from ${imessageOutbox}
          where line_id = ${line.id}::uuid and kind = 'manual' and status = 'pending'
          order by created_at
          limit 1
          for update skip locked
       )
      returning id, recipient_phone, parts, attachments`);

    const manualRow = manual.rows[0];
    if (manualRow) {
      // Files a quick action carries. The bridge downloads each one from this
      // server (never from the database directly) one at a time. `i` is the
      // row's own index, so a malformed entry can't shift the others.
      const files = claimedAttachments(manualRow.attachments);
      const origin = new URL(req.url).origin;
      const attachments = files.flatMap((file, index) =>
        typeof file?.name === "string" && file.name
          ? [{ url: `${origin}/api/bridge/v1/attachment?outbox=${manualRow.id}&i=${index}`, name: file.name }]
          : []
      );
      return NextResponse.json({
        job: {
          id: manualRow.id,
          kind: "manual",
          to: manualRow.recipient_phone,
          parts: manualRow.parts,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      });
    }

    const sentToday = await countColdSentToday(line, now);
    const due = coldSendDue(line, sentToday, now);
    if (!due.due) return NextResponse.json({ job: null });

    const claim = await claimNextCold(line);
    if (!claim) return NextResponse.json({ job: null });

    // The gap starts now, once claimed — a failed send still waits it out.
    await db
      .update(imessageLines)
      .set({ nextSendAt: new Date(now.getTime() + randomGapMs(line)) })
      .where(eq(imessageLines.id, line.id));

    // `kind` lets the bridge run its Messages-history check on cold texts.
    return NextResponse.json({ job: { ...claim, kind: "auto_cold" } });
  } catch (error) {
    console.error("bridge next failed", error);
    return NextResponse.json({ error: "next failed" }, { status: 500 });
  }
}
