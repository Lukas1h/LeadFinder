import { NextResponse } from "next/server";
import { desc, gte, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, bookings, bridgeEvents, imessageMessages } from "@/db/schema";
import { requireLineChat } from "@/lib/lineChat";

/**
 * A small "what's happening" digest for the line-chat personas' proactive
 * texts (bridge/linechat/): recent bridge events, the newest agent replies,
 * and today's bookings. Deliberately tiny and read-only — titles and short
 * snippets only.
 * GET /api/linechat/v1/activity
 */

const EVENT_LIMIT = 8;
const REPLY_LIMIT = 5;
const SNIPPET_CHARS = 80;

export async function GET(req: Request) {
  const denied = requireLineChat(req);
  if (denied) return denied;

  const since = new Date(Date.now() - 12 * 60 * 60_000);
  const [events, replies, bookingRows] = await Promise.all([
    db
      .select({ title: bridgeEvents.title, at: bridgeEvents.at })
      .from(bridgeEvents)
      .where(gte(bridgeEvents.at, since))
      .orderBy(desc(bridgeEvents.at))
      .limit(EVENT_LIMIT),
    db
      .select({ name: agents.name, body: imessageMessages.body, at: imessageMessages.sentAt })
      .from(imessageMessages)
      .innerJoin(agents, sql`${agents.id} = ${imessageMessages.agentId}`)
      .where(sql`${imessageMessages.direction} = 'in' and ${imessageMessages.sentAt} >= ${since.toISOString()}::timestamptz`)
      .orderBy(desc(imessageMessages.sentAt))
      .limit(REPLY_LIMIT),
    db
      .select({
        address: bookings.address,
        jobDate: bookings.jobDate,
      })
      .from(bookings)
      .where(sql`${bookings.jobDate} >= CURRENT_DATE - 1 and ${bookings.jobDate} < CURRENT_DATE + 7`)
      .orderBy(desc(bookings.jobDate))
      .limit(5),
  ]);

  return NextResponse.json({
    events: events.map((e) => ({ title: e.title, at: e.at.toISOString() })),
    replies: replies.map((r) => ({
      name: r.name,
      body: (r.body ?? "").slice(0, SNIPPET_CHARS),
      at: r.at.toISOString(),
    })),
    bookings: bookingRows.map((b) => ({
      address: b.address,
      // job_date is a calendar date (no zone); send the YYYY-MM-DD part.
      jobDate: b.jobDate ? new Date(b.jobDate).toISOString().slice(0, 10) : null,
    })),
  });
}
