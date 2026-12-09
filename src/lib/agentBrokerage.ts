import { db } from "@/db";
import { sql } from "drizzle-orm";

/**
 * An agent's brokerage — the one place it's resolved.
 *
 * `agents.brokerage` is the source of truth (typed by hand, or filled from
 * their listings by scripts/backfill-agent-brokerage.mts). When it's empty,
 * the agent's most recent listing's `broker_name` stands in; that fallback
 * lives only here, so every caller (iPhone agent list and caller ID, inbox,
 * follow-up feeds, client offices) shows the same office.
 *
 * A listing card's own `brokerName` is the listing's office, not the
 * agent's, and is still read straight off the listing.
 *
 * Server-only (it queries the DB).
 */

/** Typed brokerage, trimmed; null when blank. */
function typed(brokerage: string | null | undefined): string | null {
  const t = brokerage?.trim();
  return t ? t : null;
}

/** Every agent's brokerage: the agent's own field, else their latest listing's broker name. */
export async function brokerageByAgent(): Promise<Map<string, string>> {
  // DISTINCT ON needs its expressions to match the leftmost ORDER BY, which
  // the query builder can't express, so this one is raw.
  const result = await db.execute(sql`
    select a.id as agent_id,
           coalesce(nullif(btrim(a.brokerage), ''), lb.broker_name) as brokerage
    from agents a
    left join (
      select distinct on (agent_id) agent_id, broker_name
      from listings
      where agent_id is not null and broker_name is not null
      order by agent_id, found_at desc
    ) lb on lb.agent_id = a.id
    where coalesce(nullif(btrim(a.brokerage), ''), lb.broker_name) is not null
  `);

  const byAgent = new Map<string, string>();
  for (const row of result.rows as { agent_id: string; brokerage: string }[]) {
    byAgent.set(row.agent_id, row.brokerage);
  }
  return byAgent;
}

/**
 * One agent's brokerage. Pass the agent row's `brokerage` when you already
 * have it to skip the agents lookup; the listing fallback only runs when it's blank.
 */
export async function brokerageForAgent(agentId: string, agentBrokerage?: string | null): Promise<string | null> {
  if (agentBrokerage !== undefined) {
    const own = typed(agentBrokerage);
    if (own) return own;
  }
  const result = await db.execute(sql`
    select coalesce(
      ${agentBrokerage !== undefined ? sql`null` : sql`(select nullif(btrim(brokerage), '') from agents where id = ${agentId})`},
      (select broker_name from listings
        where agent_id = ${agentId} and broker_name is not null
        order by found_at desc limit 1)
    ) as brokerage
  `);
  const row = (result.rows as { brokerage: string | null }[])[0];
  return row?.brokerage ?? null;
}
