// One-off (2026-11-15): the SMS templates the cold follow-up Follow Up tabs
// read by system_key (lib/feedTemplates.ts FEED_TEMPLATE_NAMES; the display
// names lost their prefixes on 2026-12-09). Starting copy only, for Lukas to
// rewrite on the Messaging page. Category outreach_follow_up. Skips any that exist.
//
// Dry run by default: `npx tsx scripts/create-cold-followup-presets.mts`
// Save:               `npx tsx scripts/create-cold-followup-presets.mts --write`
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
const { neon } = await import("@neondatabase/serverless");
const q = neon(process.env.DATABASE_URL!);

const PRESETS: { systemKey: string; name: string; body: string }[] = [
  { systemKey: "Cold follow-up: new listing", name: "New listing", body: "Hi {{firstName}}, it's Lukas again, the real estate photographer. Saw your new listing on {{street}}, congrats!" },
  { systemKey: "Cold follow-up: shot one near you", name: "Shot one near you", body: "Hi {{firstName}}, it's Lukas again. I just shot a listing near your {{street}} property." },
  { systemKey: "Cold follow-up: in the area", name: "In the area", body: "Hi {{firstName}}, it's Lukas again. I was in the {{city}} area and shot a listing the other day." },
  { systemKey: "Cold pitch: samples", name: "Samples", body: "Would it be okay if I sent over a few samples of my work?" },
  { systemKey: "Cold pitch: video (high end)", name: "Video (high end)", body: "Quick question, does your photographer do video too? I do walkthrough videos and could send you one I just made." },
  { systemKey: "Cold pitch: turnaround", name: "Turnaround", body: "Quick question, how fast does your photographer get photos back to you? I deliver by the next morning and could send you a few from my last shoot." },
  { systemKey: "Cold pitch: soft", name: "Soft", body: "No pressure at all, just wanted to put myself back on your radar. Could I send you a few pics from a recent shoot?" },
];

const existing = new Set(
  ((await q`select system_key from message_presets where system_key = any(${PRESETS.map((p) => p.systemKey)}) and archived_at is null`) as { system_key: string }[]).map((r) => r.system_key)
);
const todo = PRESETS.filter((p) => !existing.has(p.systemKey));
for (const p of PRESETS) console.log(existing.has(p.systemKey) ? "exists " : "create ", p.name);

if (process.argv.includes("--write")) {
  for (const p of todo) {
    const [preset] = (await q`insert into message_presets (name, system_key, category, type, channel) values (${p.name}, ${p.systemKey}, 'outreach_follow_up', 'follow_up', 'sms') returning id`) as { id: string }[];
    await q`insert into message_preset_variants (preset_id, label, body) values (${preset.id}, 'A', ${p.body})`;
    console.log("created", p.name);
  }
}
process.exit(0);
