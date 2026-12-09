/**
 * Fill empty agents.brokerage from each agent's most recent listing's
 * broker_name, so the agent row is the one source of truth
 * (lib/agentBrokerage.ts keeps the listing fallback only as a safety net).
 *
 *   npx tsx --env-file=.env.local scripts/backfill-agent-brokerage.mts          # dry run
 *   npx tsx --env-file=.env.local scripts/backfill-agent-brokerage.mts --write  # apply
 *
 * Never overwrites a brokerage that's already typed; those that disagree with
 * their latest listing are only listed, for Lukas to review. Dry run by
 * default: prints counts and a sample, writes nothing.
 */

const write = process.argv.includes("--write");
const { sql } = await import("drizzle-orm");
const { db } = await import("@/db");

const latest = sql`
  select distinct on (agent_id) agent_id, btrim(broker_name) as broker_name
  from listings
  where agent_id is not null and nullif(btrim(broker_name), '') is not null
  order by agent_id, found_at desc
`;

const fill = await db.execute(sql`
  select a.id, a.name, lb.broker_name
  from agents a
  join (${latest}) lb on lb.agent_id = a.id
  where nullif(btrim(a.brokerage), '') is null
`);
const fillRows = fill.rows as { id: string; name: string | null; broker_name: string }[];

const mismatch = await db.execute(sql`
  select a.id, a.name, a.brokerage, lb.broker_name
  from agents a
  join (${latest}) lb on lb.agent_id = a.id
  where nullif(btrim(a.brokerage), '') is not null
    and lower(btrim(a.brokerage)) <> lower(lb.broker_name)
`);
const mismatchRows = mismatch.rows as { id: string; name: string | null; brokerage: string; broker_name: string }[];

console.log(`Agents with an empty brokerage and a listing broker: ${fillRows.length}`);
for (const r of fillRows.slice(0, 15)) console.log(`  ${r.name ?? r.id} → ${r.broker_name}`);
if (fillRows.length > 15) console.log(`  … and ${fillRows.length - 15} more`);

console.log(`\nTyped brokerage differs from latest listing (left alone, review): ${mismatchRows.length}`);
for (const r of mismatchRows) console.log(`  ${r.name ?? r.id}: "${r.brokerage}" vs listing "${r.broker_name}"`);

if (!write) {
  console.log("\nDry run: nothing written. Re-run with --write to fill the empty ones.");
  process.exit(0);
}

// One statement; the `is null` guard keeps a brokerage typed in the meantime.
const updated = await db.execute(sql`
  update agents a
  set brokerage = lb.broker_name
  from (${latest}) lb
  where lb.agent_id = a.id
    and nullif(btrim(a.brokerage), '') is null
`);
console.log(`\nUpdated ${updated.rowCount ?? "?"} agents.`);
process.exit(0);
