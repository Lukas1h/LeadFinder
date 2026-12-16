/**
 * Seeds the three initial automations (docs/AUTOMATIONS.md "Seeds") with mode
 * `off` and createdBy `seed`. Idempotent: existing keys are skipped untouched.
 *
 *   npx tsx scripts/automation-seed.mts --print   # read-only: YAML + validation
 *   npx tsx scripts/automation-seed.mts           # creates missing seeds
 *
 * Nothing here enrolls, sends or changes an automation's mode. Run --print
 * first; the write path is only for when Lukas asks for the seeds to exist.
 */
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

const { FEED_TEMPLATE_NAMES: C } = await import("@/lib/feedTemplates");
const { specToYaml } = await import("@/lib/automations/text");
const { validateSpecFull } = await import("@/lib/automations/validate");

/**
 * 1. Cold follow-up — branches on the trigger (near_shoot / in_area /
 * new_listing), then on `showcase` for the two shoot triggers. Showcase gets
 * the showcase pitch; everything else gets the soft pitch. The samples /
 * video / turnaround pitches are deliberately left out (0–5% reply, 2026-12-16).
 */
const coldFollowUpSpec = {
  trigger: { source: "cold_follow_up", everyMinutes: 60 },
  limits: { maxEnrollPerDay: 15, quietDays: 21, once: "agent" as const, markets: [] },
  start: "trigger_near",
  nodes: {
    trigger_near: {
      type: "filter" as const,
      when: { fact: "trigger", op: "eq" as const, value: "near_shoot" },
      yes: "showcase_near",
      no: "trigger_in_area",
    },
    trigger_in_area: {
      type: "filter" as const,
      when: { fact: "trigger", op: "eq" as const, value: "in_area" },
      yes: "showcase_in_area",
      no: "trigger_new_listing",
    },
    trigger_new_listing: {
      type: "filter" as const,
      when: { fact: "trigger", op: "eq" as const, value: "new_listing" },
      yes: "send_new_listing",
      no: "done",
    },
    showcase_near: {
      type: "filter" as const,
      when: { fact: "showcase", op: "truthy" as const },
      yes: "send_near_showcase",
      no: "send_near_soft",
    },
    showcase_in_area: {
      type: "filter" as const,
      when: { fact: "showcase", op: "truthy" as const },
      yes: "send_in_area_showcase",
      no: "send_in_area_soft",
    },
    send_near_showcase: {
      type: "send" as const,
      messages: [{ template: C.coldNearShoot }, { template: C.coldShowcase }],
      feed: "cold_showcase",
      next: "done",
    },
    send_near_soft: {
      type: "send" as const,
      messages: [{ template: C.coldNearShoot }, { template: C.coldSoft }],
      feed: "cold_soft",
      next: "done",
    },
    send_in_area_showcase: {
      type: "send" as const,
      messages: [{ template: C.coldInArea }, { template: C.coldShowcase }],
      feed: "cold_showcase",
      next: "done",
    },
    send_in_area_soft: {
      type: "send" as const,
      messages: [{ template: C.coldInArea }, { template: C.coldSoft }],
      feed: "cold_soft",
      next: "done",
    },
    send_new_listing: {
      type: "send" as const,
      messages: [{ template: C.coldNewListing }, { template: C.coldSoft }],
      feed: "cold_soft",
      next: "done",
    },
    done: { type: "end" as const },
  },
};

/**
 * 2. Portfolio link nudge — one text per source item: bounced link, opened
 * with no reply, or never opened.
 */
const linkNudgeSpec = {
  trigger: { source: "link_nudge", everyMinutes: 60 },
  limits: { maxEnrollPerDay: 10, quietDays: 3, once: "item" as const, markets: [] },
  start: "is_bounced",
  nodes: {
    is_bounced: {
      type: "filter" as const,
      when: { fact: "engagement", op: "eq" as const, value: "bounced" },
      yes: "send_bounced",
      no: "was_opened",
    },
    was_opened: {
      type: "filter" as const,
      when: { fact: "opened", op: "truthy" as const },
      yes: "send_opened_no_reply",
      no: "send_unopened",
    },
    send_bounced: {
      type: "send" as const,
      messages: [{ template: C.openedBounced }],
      feed: "opened_bounced",
      next: "done",
    },
    send_opened_no_reply: {
      type: "send" as const,
      messages: [{ template: C.openedNoReply }],
      feed: "opened_no_reply",
      next: "done",
    },
    send_unopened: {
      type: "send" as const,
      messages: [{ template: C.unopened }],
      feed: "unopened",
      next: "done",
    },
    done: { type: "end" as const },
  },
};

/**
 * 3. Congrats on a sale — sold listings within 14 days, only for agents Lukas
 * already has a warm relationship with; everyone else reaches `done` without
 * a send.
 */
const congratsSpec = {
  trigger: {
    source: "listing_news",
    params: { kinds: ["sold"], withinDays: 14 },
    everyMinutes: 60,
  },
  limits: { maxEnrollPerDay: 10, quietDays: 14, once: "item" as const, markets: [] },
  start: "is_known",
  nodes: {
    is_known: {
      type: "filter" as const,
      when: {
        fact: "relationshipStatus",
        op: "in" as const,
        value: ["warm", "interested", "worked_once", "regular"],
      },
      yes: "send_congrats",
      no: "done",
    },
    send_congrats: {
      type: "send" as const,
      messages: [{ template: C.news }],
      feed: "congrats",
      next: "done",
    },
    done: { type: "end" as const },
  },
};

const seeds = [
  {
    key: "cold-follow-up",
    name: "Cold follow-up",
    description:
      "Follows up an automated cold text when there's a nearby shoot, a job in their area, or a new listing. Showcase shoots get the showcase pitch; everything else gets the soft pitch.",
    spec: coldFollowUpSpec,
  },
  {
    key: "link-nudge",
    name: "Portfolio link nudge",
    description: "Nudges an automated cold thread whose portfolio link bounced, was opened without a reply, or was never opened.",
    spec: linkNudgeSpec,
  },
  {
    key: "congrats",
    name: "Congrats on a sale",
    description: "Congratulates warm agents on a listing that just sold (within 14 days).",
    spec: congratsSpec,
  },
];

const printOnly = process.argv.includes("--print");

if (printOnly) {
  let anyInvalid = false;
  for (const seed of seeds) {
    console.log(`\n# ${seed.key} — ${seed.name}\n`);
    console.log(specToYaml(seed.spec).trimEnd());
    console.log("");
    const result = await validateSpecFull(seed.spec);
    if (result.ok) {
      console.log(`validation: ok`);
    } else {
      anyInvalid = true;
      console.log(`validation: ${result.issues.length} issue(s)`);
      for (const issue of result.issues) console.log(`  - ${issue.path}: ${issue.message}`);
    }
  }
  console.log("");
  if (anyInvalid) process.exitCode = 1;
} else {
  const { listAutomations, createAutomation } = await import("@/lib/automations/store");
  const existing = new Set((await listAutomations()).map((record) => record.automation.key));
  let failed = false;
  for (const seed of seeds) {
    if (existing.has(seed.key)) {
      console.log(`skip     ${seed.key} (already exists)`);
      continue;
    }
    const result = await createAutomation({
      key: seed.key,
      name: seed.name,
      description: seed.description,
      spec: seed.spec,
      mode: "off",
      createdBy: "seed",
    });
    if (result.error) {
      failed = true;
      console.error(`failed   ${seed.key}: ${result.error}`);
      for (const issue of result.issues ?? []) console.error(`  - ${issue.path}: ${issue.message}`);
    } else {
      console.log(`created  ${seed.key} (mode off, v1)`);
    }
  }
  if (failed) process.exitCode = 1;
}
