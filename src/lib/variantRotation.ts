import { sql } from "drizzle-orm";
import { db } from "@/db";

/**
 * Sends per variant for the A/B rotation (least-sent goes next, ties by
 * label). Only sends since the newest enabled variant in the variant's group
 * (same template, same market) was added count, so a variant added to a
 * running test alternates with the old ones from day one instead of taking
 * every send until it catches up on their history (Lukas, 2026-12-01: Portland
 * E against Portland A's 74 sends). The A/B stats still count every send.
 */
export async function rotationSendCounts(): Promise<Map<string, number>> {
  const result = await db.execute(sql`
    with g as (
      select preset_id, coalesce(market, '') as m, max(created_at) as since
      from message_preset_variants
      where enabled
      group by 1, 2
    )
    select s.variant_id, count(*)::int as n
    from message_sends s
    join message_preset_variants v on v.id = s.variant_id
    join g on g.preset_id = v.preset_id and g.m = coalesce(v.market, '')
    where s.sent_at >= g.since
    group by 1
  `);
  return new Map((result.rows as { variant_id: string; n: number }[]).map((r) => [r.variant_id, Number(r.n)]));
}
