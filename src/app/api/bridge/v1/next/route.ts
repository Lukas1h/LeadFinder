import { NextResponse } from "next/server";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, imessageOutbox } from "@/db/schema";
import { requireBridgeLine } from "@/lib/autoOutreach/bridgeAuth";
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
  [key: string]: unknown;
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
      returning id, recipient_phone, parts`);

    const manualRow = manual.rows[0];
    if (manualRow) {
      return NextResponse.json({
        job: { id: manualRow.id, kind: "manual", to: manualRow.recipient_phone, parts: manualRow.parts },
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
