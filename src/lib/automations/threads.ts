import { sql } from "drizzle-orm";
import { db } from "@/db";
import type { AutomatedThread } from "./spec";

/**
 * The automated conversation each agent can be texted in (Lukas's rule 2):
 * the line + handle of their earliest `auto_cold` text that actually went out
 * (`imessage_outbox.status = "sent"`).
 *
 * Why status "sent": `claimNextCold` (lib/autoOutreach/pick.ts) inserts an
 * auto_cold row directly as "sending" and hands it to the bridge; the bridge
 * result route (`app/api/bridge/v1/result/route.ts`) conditionally flips that
 * row to "sent" only when the phone confirmed it went out (a timeout-glitched
 * row's late "sent" counts too) and then calls `recordColdSent`
 * (lib/autoOutreach/record.ts), which books the send. Failed/cancelled rows
 * never count, and an agent with no sent auto_cold row is never touched by an
 * automation (the manual 541/971 cohorts stay Lukas's).
 *
 * One DISTINCT ON query over the requested ids; an agent with no qualifying
 * row is simply absent from the map. Empty input skips the query entirely.
 */
export async function automatedThreadsFor(agentIds: string[]): Promise<Map<string, AutomatedThread>> {
  const threads = new Map<string, AutomatedThread>();
  const unique = [...new Set(agentIds)];
  if (unique.length === 0) return threads;

  const result = await db.execute<{
    agent_id: string;
    line_id: string;
    recipient_phone: string;
    market_key: string | null;
  }>(sql`
    select distinct on (o.agent_id)
      o.agent_id,
      o.line_id,
      o.recipient_phone,
      l.market_key
    from imessage_outbox o
    inner join imessage_lines l on l.id = o.line_id
    where o.kind = 'auto_cold'
      and o.status = 'sent'
      and o.agent_id in (${sql.join(unique.map((id) => sql`${id}::uuid`), sql`, `)})
    order by o.agent_id, o.created_at asc, o.id asc
  `);

  for (const row of result.rows) {
    threads.set(row.agent_id, {
      lineId: row.line_id,
      handle: row.recipient_phone,
      marketKey: row.market_key,
    });
  }
  return threads;
}
