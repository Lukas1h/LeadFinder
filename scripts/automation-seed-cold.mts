/**
 * Seeds the cold_outreach graph ("Cold outreach", key "cold-outreach") that
 * reproduces today's cold auto-send template choice (pick.ts's legacy
 * getMessageOptions / pickRecommendedPreset / firstRealOption path).
 *
 *   npx tsx scripts/automation-seed-cold.mts --print   # read-only: YAML + validation
 *   npx tsx scripts/automation-seed-cold.mts --create  # creates it if missing (mode off, engine off)
 *
 * Nothing here enrolls, sends, flips engine_active or changes a mode. The
 * created automation starts mode "off", engine_active false, version 1,
 * createdBy "seed". Idempotent: an existing key is skipped untouched.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

const { specToYaml } = await import("@/lib/automations/text");
const { validateSpecFull } = await import("@/lib/automations/validate");

/**
 * Today's choice, in the same precedence the legacy code applies:
 *
 * 1. Same-office template (exact office for listings, brand match for new
 *    agents) — `officeTemplate` is the preset name the legacy code would pick,
 *    so the send uses fromFact.
 * 2. Known agent: pickRecommendedPreset recommends AI Draft, but pick.ts
 *    filters that placeholder out (no text, sentinel variant) and takes the
 *    first real offered template, which today is Backup Option.
 * 3. Near a recent shoot (not Texted before / Unlikely): Near your shoots.
 * 4. Newly licensed agent without an office match: New agent.
 * 5. Section criteria: Backup Option targets photo/video/backup (and is the
 *    first-real fallback for Unlikely's AI recommendation); Coming Soon is the
 *    first matching section template for Texted before (Backup Option doesn't
 *    target texted; Coming Soon wins the 0-criteria tie with Bad Photos).
 *
 * Blank is protected and never chosen by pick.ts; AI Draft is never sent.
 */
export const coldOutreachSpec = {
  trigger: { source: "cold_queue", everyMinutes: 60 },
  limits: { maxEnrollPerDay: 10, quietDays: 7, once: "item" as const, markets: [] },
  start: "office_match",
  nodes: {
    office_match: {
      type: "filter" as const,
      label: "Same-office template applies?",
      note: "Exact office client for a listing; brand match for a new agent. Sends the officeTemplate fact (null when none or Texted before).",
      when: { fact: "officeTemplate", op: "exists" as const },
      yes: "send_office_template",
      no: "is_known_agent",
    },
    send_office_template: {
      type: "send" as const,
      label: "Send the same-office template",
      messages: [{ fromFact: "officeTemplate" }],
      next: "done",
    },
    is_known_agent: {
      type: "filter" as const,
      label: "Known agent? (AI Draft is recommended but pick.ts can't send it)",
      when: { fact: "knownAgent", op: "truthy" as const },
      yes: "send_known_agent_fallback",
      no: "near_shoot",
    },
    send_known_agent_fallback: {
      type: "send" as const,
      label: "Known agent → first real fallback (Backup Option)",
      note: "The AI Draft option has no text and a sentinel variant, so pick.ts's firstRealOption falls back to the first offered non-blank template.",
      messages: [{ template: "Backup Option" }],
      next: "done",
    },
    near_shoot: {
      type: "filter" as const,
      label: "Near a recent shoot? (not Texted before / Unlikely)",
      when: {
        all: [
          { fact: "nearShoot", op: "truthy" as const },
          { fact: "leadSection", op: "nin" as const, value: ["texted", "unlikely"] },
        ],
      },
      yes: "send_near_shoots",
      no: "is_new_agent",
    },
    send_near_shoots: {
      type: "send" as const,
      label: "Near your shoots",
      messages: [{ template: "Near your shoots" }],
      next: "done",
    },
    is_new_agent: {
      type: "filter" as const,
      label: "Newly licensed agent card? (no office match)",
      when: { fact: "entryKind", op: "eq" as const, value: "new_agent" },
      yes: "send_new_agent",
      no: "is_texted_section",
    },
    send_new_agent: {
      type: "send" as const,
      label: "New agent (generic)",
      messages: [{ template: "New agent" }],
      next: "done",
    },
    is_texted_section: {
      type: "filter" as const,
      label: "Texted before section?",
      note: "Backup Option only targets photo/video/backup; Coming Soon (no criteria) is the first matching template there. Unlikely uses Backup Option via the AI-draft fallback.",
      when: { fact: "leadSection", op: "eq" as const, value: "texted" },
      yes: "send_coming_soon",
      no: "send_backup_option",
    },
    send_coming_soon: {
      type: "send" as const,
      label: "Coming Soon",
      messages: [{ template: "Coming Soon" }],
      next: "done",
    },
    send_backup_option: {
      type: "send" as const,
      label: "Backup Option",
      messages: [{ template: "Backup Option" }],
      next: "done",
    },
    done: {
      type: "end" as const,
      label: "Done",
    },
  },
};

async function main(): Promise<void> {
  const flag = process.argv.includes("--print") ? "print" : process.argv.includes("--create") ? "create" : null;

  if (!flag) {
    console.error("usage: npx tsx scripts/automation-seed-cold.mts --print | --create");
    process.exit(1);
  }

  if (flag === "print") {
    console.log(`\n# cold-outreach — Cold outreach\n`);
    console.log(specToYaml(coldOutreachSpec).trimEnd());
    console.log("");
    const result = await validateSpecFull(coldOutreachSpec, "cold_outreach");
    if (result.ok) {
      console.log("validation: ok");
    } else {
      console.log(`validation: ${result.issues.length} issue(s)`);
      for (const issue of result.issues) console.log(`  - ${issue.path}: ${issue.message}`);
      process.exitCode = 1;
    }
  } else {
    const { listAutomations, createAutomation } = await import("@/lib/automations/store");
    const existing = new Set((await listAutomations()).map((record) => record.automation.key));
    if (existing.has("cold-outreach")) {
      console.log("skip     cold-outreach (already exists)");
    } else {
      const result = await createAutomation({
        key: "cold-outreach",
        name: "Cold outreach",
        description:
          "Decides each cold auto-send queue lead's template (or skip), mirroring the legacy getMessageOptions / pickRecommendedPreset / firstRealOption choice. Queue order, eligibility, pacing and sending stay in lib/autoOutreach.",
        spec: coldOutreachSpec,
        kind: "cold_outreach",
        mode: "off",
        createdBy: "seed",
      });
      if (result.error) {
        console.error(`failed   cold-outreach: ${result.error}`);
        for (const issue of result.issues ?? []) console.error(`  - ${issue.path}: ${issue.message}`);
        process.exitCode = 1;
      } else {
        console.log("created  cold-outreach (kind cold_outreach, mode off, engine_active false, v1)");
      }
    }
  }
}

const isDirectRun = process.argv[1] != null && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) await main();
