/**
 * Prints simulate() output for an automation (or a spec file), read-only.
 *
 *   npx tsx scripts/automation-simulate.mts <key>
 *   npx tsx scripts/automation-simulate.mts <key> spec.yaml
 *
 * Nothing is written, no message is queued and no agent is enrolled.
 */
import { readFileSync } from "node:fs";
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

const [key, file] = process.argv.slice(2);
if (!key) {
  console.error("usage: npx tsx scripts/automation-simulate.mts <key> [spec.yaml]");
  process.exit(1);
}

const { simulate } = await import("@/lib/automations/simulate");
const { parseSpecText } = await import("@/lib/automations/text");
const { validateSpecFull } = await import("@/lib/automations/validate");

let input: unknown;
if (file) {
  const text = readFileSync(file, "utf8");
  const parsed = parseSpecText(text);
  if (!parsed.ok) {
    console.error(`YAML: ${parsed.error}`);
    process.exit(1);
  }
  input = parsed.value;
} else {
  const { getAutomationByKey } = await import("@/lib/automations/store");
  const record = await getAutomationByKey(key);
  if (!record) {
    console.error(`No automation "${key}"`);
    process.exit(1);
  }
  if (!record.current) {
    console.error(`Automation "${key}" has no saved version yet`);
    process.exit(1);
  }
  input = record.current.spec;
}

const validated = await validateSpecFull(input);
if (!validated.ok || !validated.spec) {
  console.error("Invalid spec:");
  for (const issue of validated.issues) console.error(`  - ${issue.path}: ${issue.message}`);
  process.exit(1);
}

const result = await simulate(validated.spec, {});
console.log(JSON.stringify(result, null, 2));
