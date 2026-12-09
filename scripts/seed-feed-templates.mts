// The Follow up feeds' SMS templates (2026-12-08). Every feed reads its preset
// by system key from message_presets/message_preset_variants (type follow_up,
// channel sms); this creates the ones that don't exist yet, with today's copy
// in variant A. Dry run by default, and idempotent by system key: an existing
// preset is never modified, even after its name has been edited on the
// Messaging page.
//
// Dry run:  npx tsx scripts/seed-feed-templates.mts
// Write:    npx tsx scripts/seed-feed-templates.mts --write
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { FEED_TEMPLATE_COPY } = await import("../src/lib/feedTemplates");
const { neon } = await import("@neondatabase/serverless");
const q = neon(process.env.DATABASE_URL!);

// FEED_TEMPLATE_COPY.name is the stable system_key (the old preset name).
const keys = [...new Set(FEED_TEMPLATE_COPY.map((t) => t.name))];
const rows = (await q`
  select system_key, name, archived_at is not null as archived
  from message_presets
  where system_key = any(${keys}) or name = any(${keys})
`) as { system_key: string | null; name: string; archived: boolean }[];
const existing = new Map(rows.map((r) => [r.system_key ?? r.name, r.archived]));

const write = process.argv.includes("--write");
let created = 0;
let skipped = 0;

for (const t of FEED_TEMPLATE_COPY) {
  const archived = existing.get(t.name);
  if (archived !== undefined) {
    skipped++;
    console.log(`${archived ? "archived" : "exists "}  ${JSON.stringify(t.name)} — left untouched`);
    continue;
  }
  if (t.existing) {
    skipped++;
    console.log(`list     ${JSON.stringify(t.name)} — already a DB preset; not created (${t.feed})`);
    continue;
  }
  if (!write) {
    console.log(`\ncreate   ${JSON.stringify(t.name)}  (${t.feed})`);
    console.log("         " + t.body);
    continue;
  }
  const [preset] = (await q`
    insert into message_presets (name, type, category, channel, quick_action_only, system_key)
    values (${t.name}, 'follow_up', 'follow_up', 'sms', false, ${t.name})
    returning id
  `) as { id: string }[];
  await q`
    insert into message_preset_variants (preset_id, label, body)
    values (${preset.id}, 'A', ${t.body})
  `;
  created++;
  console.log(`created  ${JSON.stringify(t.name)}  (${t.feed})`);
}

console.log(
  write
    ? `\n${created} created, ${skipped} left alone.`
    : `\nDry run: ${skipped} left alone; ${FEED_TEMPLATE_COPY.filter((t) => !t.existing && !existing.has(t.name)).length} would be created. Re-run with --write to create them.`
);
process.exit(0);
