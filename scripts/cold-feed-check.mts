/**
 * What the Follow up page's Cold tabs would show right now.
 *
 *   npx tsx scripts/cold-feed-check.mts
 *
 * Read-only (SELECT only). Prints, for every cold feed key in turn, how many
 * cards it has and its first three: agent id, the group (trigger) the card
 * sits under, whether its shoot is marked Showcase, the label, and the two
 * texts.
 *
 * This runs the page's own code (feeds/coldFollowUps.ts), so it checks the
 * whole path: pool → triggers → segments → templates → FeedItems.
 */

import { config } from "dotenv";

// Env first: the db module reads DATABASE_URL, so everything that touches it
// is imported dynamically below (the same pattern as the other scripts).
config({ path: ".env.local", quiet: true });

const { COLD_FEED_KEYS } = await import("../src/lib/coldFollowUp/pool");
const { ENABLED_COLD_TRIGGERS, getColdFollowUpGroups } = await import(
  "../src/app/follow-up/feeds/coldFollowUps"
);
const { getColdFollowUpCandidates } = await import("../src/lib/coldFollowUp/triggers");

const feeds = await getColdFollowUpGroups();
// A FeedItem carries the texts but not the shoot behind them, so the flag comes
// from the candidate the card was built from (same run, same clock).
const candidates = new Map(
  (await getColdFollowUpCandidates(Date.now(), ENABLED_COLD_TRIGGERS)).map((c) => [c.agent.id, c])
);

console.log(`Enabled cold triggers: ${ENABLED_COLD_TRIGGERS.join(", ") || "(none)"}`);
console.log(`Cold feed keys: ${COLD_FEED_KEYS.join(", ")}`);
for (const key of COLD_FEED_KEYS) {
  const groups = feeds[key];
  const items = groups.flatMap((group) => group.items.map((item) => ({ group: group.title, item })));
  const shape = groups.length === 0 ? "empty" : groups.map((g) => `"${g.title}": ${g.items.length}`).join(", ");
  console.log(`\n${key} — ${items.length} item(s) (${shape})`);
  for (const { group, item } of items.slice(0, 3)) {
    const shoot = candidates.get(item.agent.id)?.shoot;
    console.log(`\n  agent ${item.agent.id}`);
    console.log(`  group     ${group}`);
    console.log(`  showcase  ${shoot ? (shoot.showcase ? "yes" : "no") : "—"}`);
    console.log(`  label     ${item.label}`);
    const messages = item.messages?.length ? item.messages : [item.suggestion, ...(item.secondText ? [item.secondText] : [])];
    messages.forEach((message, index) => {
      console.log(`  text ${index + 1}    ${message}`);
    });
  }
}

process.exit(0);
