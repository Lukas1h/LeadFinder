import { sql } from "drizzle-orm";
import { db } from "@/db";

/** Messages a line-chat reply or opener may see: this line ↔ this number only. */
export const LINECHAT_THREAD_MESSAGES = 12;

/**
 * The last 12 texts between one line and one number, oldest first, without
 * deliverability-check codes (they'd only confuse the model).
 */
export async function recentThread(
  lineId: string,
  handle: string
): Promise<{ direction: string; body: string | null; sentAt: string }[]> {
  const rows = await db.execute<{ direction: string; body: string | null; sent_at: Date }>(sql`
    select m.direction, m.body, m.sent_at from imessage_messages m
     where m.line_id = ${lineId}::uuid and m.handle = ${handle}
       and not exists (select 1 from deliverability_checks c
                        where (c.to_line_id = m.line_id or c.from_line_id = m.line_id)
                          and m.body like '%' || c.token || '%')
     order by m.sent_at desc limit ${LINECHAT_THREAD_MESSAGES}`);
  return rows.rows
    .reverse()
    .map((row) => ({ direction: row.direction, body: row.body, sentAt: new Date(row.sent_at).toISOString() }));
}
