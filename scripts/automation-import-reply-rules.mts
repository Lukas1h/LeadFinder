/**
 * Imports the legacy reply_rules into the first_reply automation graph.
 *
 *   npx tsx scripts/automation-import-reply-rules.mts --print   # read-only: YAML + validation
 *   npx tsx scripts/automation-import-reply-rules.mts --create  # insert automations row (idempotent)
 *
 * The pure conversion lives in src/lib/automations/firstReply.ts
 * (replyRulesToSpec) so the equivalence test and this script share it.
 * --create stores automation key 'auto-replies', name 'Auto replies', kind
 * 'first_reply', mode 'off', engine_active false, version 1, created_by 'seed';
 * re-running skips when the key already exists. --create is never run by
 * workers (no DB writes while building).
 */
import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import { replyRulesToSpec, type ImportPreset, type ImportRule } from "../src/lib/automations/firstReply";

const AUTO_REPLIES_KEY = "auto-replies";
const AUTO_REPLIES_NAME = "Auto replies";
const AUTO_REPLIES_DESCRIPTION =
  "Routes an agent's first reply to an automated cold text to candidate template chains or Lukas. Imported from reply_rules; the legacy auto-reply pipeline decides with the graph when engine_active is on.";

interface LoadedRuleData {
  rules: ImportRule[];
  presets: ImportPreset[];
}

async function loadReplyRulesReadOnly(): Promise<LoadedRuleData> {
  const { and, asc, eq, inArray } = await import("drizzle-orm");
  const { db } = await import("@/db");
  const { messagePresets, replyRules } = await import("@/db/schema");

  const rules = await db
    .select({
      id: replyRules.id,
      name: replyRules.name,
      position: replyRules.position,
      enabled: replyRules.enabled,
      flowStep: replyRules.flowStep,
      conditions: replyRules.conditions,
      candidates: replyRules.candidates,
      handoff: replyRules.handoff,
      stopAfter: replyRules.stopAfter,
      createdAt: replyRules.createdAt,
    })
    .from(replyRules)
    .where(and(eq(replyRules.enabled, true), eq(replyRules.flowStep, "first_reply")))
    .orderBy(asc(replyRules.position), asc(replyRules.createdAt));

  const presetIds = new Set<string>();
  for (const rule of rules) {
    for (const candidate of rule.candidates ?? []) {
      for (const step of candidate.steps ?? []) {
        if ((step.type === "text" || step.type === "email") && step.presetId) presetIds.add(step.presetId);
      }
    }
  }
  const presets =
    presetIds.size > 0
      ? await db
          .select({
            id: messagePresets.id,
            name: messagePresets.name,
            systemKey: messagePresets.systemKey,
            channel: messagePresets.channel,
          })
          .from(messagePresets)
          .where(inArray(messagePresets.id, [...presetIds]))
      : [];

  return { rules, presets };
}

async function runPrint(): Promise<void> {
  const { rules, presets } = await loadReplyRulesReadOnly();
  const spec = replyRulesToSpec(rules, presets);
  const { specToYaml } = await import("@/lib/automations/text");
  const { validateSpecFull } = await import("@/lib/automations/validate");
  console.log(specToYaml(spec).trimEnd());
  const result = await validateSpecFull(spec, "first_reply");
  if (result.ok) {
    console.log("\nvalidation: ok");
  } else {
    console.log(`\nvalidation: ${result.issues.length} issue(s)`);
    for (const issue of result.issues) console.log(`  - ${issue.path}: ${issue.message}`);
    process.exitCode = 1;
  }
}

async function runCreate(): Promise<void> {
  const { rules, presets } = await loadReplyRulesReadOnly();
  const spec = replyRulesToSpec(rules, presets);
  const { validateSpecFull } = await import("@/lib/automations/validate");
  const validated = await validateSpecFull(spec, "first_reply");
  if (!validated.ok || !validated.spec) {
    console.error("spec is invalid; nothing written");
    for (const issue of validated.issues) console.error(`  - ${issue.path}: ${issue.message}`);
    process.exitCode = 1;
    return;
  }

  const { eq } = await import("drizzle-orm");
  const { db } = await import("@/db");
  const { automationVersions, automations } = await import("@/db/schema");

  const existing = await db
    .select({ id: automations.id, key: automations.key, kind: automations.kind })
    .from(automations)
    .where(eq(automations.key, AUTO_REPLIES_KEY))
    .limit(1);
  if (existing.length > 0) {
    console.log(`skip     ${AUTO_REPLIES_KEY} (already exists, kind ${existing[0].kind})`);
    return;
  }

  const automationId = randomUUID();
  const versionId = randomUUID();
  const now = new Date();
  try {
    await db.batch([
      db.insert(automations).values({
        id: automationId,
        key: AUTO_REPLIES_KEY,
        name: AUTO_REPLIES_NAME,
        description: AUTO_REPLIES_DESCRIPTION,
        mode: "off",
        kind: "first_reply",
        engineActive: false,
        currentVersionId: versionId,
        createdAt: now,
        updatedAt: now,
      }),
      db.insert(automationVersions).values({
        id: versionId,
        automationId,
        version: 1,
        spec: validated.spec as unknown as Record<string, unknown>,
        note: "Imported from reply_rules",
        createdBy: "seed",
        createdAt: now,
      }),
    ]);
  } catch (err) {
    console.error(`failed to create ${AUTO_REPLIES_KEY}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`created  ${AUTO_REPLIES_KEY} (kind first_reply, mode off, engine_active false, v1, createdBy seed)`);
}

const invokedDirectly = !!process.argv[1] && process.argv[1].endsWith("automation-import-reply-rules.mts");

if (invokedDirectly) {
  config({ path: ".env.local", quiet: true });
  const args = process.argv.slice(2);
  if (args.includes("--print")) {
    await runPrint();
  } else if (args.includes("--create")) {
    await runCreate();
  } else {
    console.error("usage: npx tsx scripts/automation-import-reply-rules.mts --print | --create");
    process.exitCode = 1;
  }
}
