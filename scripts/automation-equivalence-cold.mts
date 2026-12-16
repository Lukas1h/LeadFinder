/**
 * Read-only cold auto-send equivalence check: for every market with an
 * imessage_lines row, builds the same cold queue claimNextCold sees (fresh,
 * up to 300 entries per market, skipping coldEligibility so more leads are
 * compared), then compares:
 *   - legacy: pick.ts's chosen option via getMessageOptions /
 *     getAgentLeadOptions + firstRealOption + render validation
 *   - graph: the seed spec in memory + coldQueueFacts + decideColdTemplate +
 *     optionForTemplate
 *
 * Nothing here writes: getMessageOptionsReadOnly / getAgentLeadOptionsReadOnly
 * skip the ensure* inserts, the queue builder runs with { readOnly: true }
 * (skips refreshLeadSections updates and ensureNewAgentPreset), and
 * rotationSendCounts is a SELECT only (variant rotation is not incremented
 * until a send is recorded).
 *
 *   npx tsx scripts/automation-equivalence-cold.mts
 */
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

const { db } = await import("@/db");
const { imessageLines } = await import("@/db/schema");
const { brokerageByAgent } = await import("@/lib/agentBrokerage");
const { buildMessageOptionsPrefetch, getMessageOptionsReadOnly } = await import("@/app/messageActions");
const { getAgentLeadOptionsReadOnly } = await import("@/lib/newAgents");
const { listColdQueue, firstColdOption, renderedFromOption } = await import("@/lib/autoOutreach/pick");
const { coldQueueFacts, decideColdTemplate, optionForTemplate } = await import("@/lib/automations/coldQueue");
const { parseSpec } = await import("@/lib/automations/spec");
// Dynamic variable path keeps tsc from requiring allowImportingTsExtensions.
const seedModulePath = "./automation-seed-cold.mts";
const { coldOutreachSpec } = (await import(seedModulePath)) as { coldOutreachSpec: unknown };

const parsedSpec = parseSpec(coldOutreachSpec);
if (!parsedSpec.ok) {
  console.error("Seed spec in memory is invalid:");
  for (const issue of parsedSpec.issues) console.error(`  - ${issue.path}: ${issue.message}`);
  process.exit(1);
}
const spec = parsedSpec.spec;
const now = new Date();

interface Outcome {
  preset: { id: string; name: string } | null;
  reason: string | null;
}

function formatPreset(preset: { id: string; name: string } | null): string {
  return preset ? `${preset.name} (${preset.id})` : "none";
}

const lines = await db.select({ marketKey: imessageLines.marketKey }).from(imessageLines);
const markets = [...new Set(lines.map((line) => line.marketKey).filter((key): key is string => Boolean(key)))].sort();

let grandTotal = 0;
let grandMatches = 0;
let grandMismatches = 0;

for (const marketKey of markets) {
  const entries = await listColdQueue(marketKey, 300, { readOnly: true });
  const listingIds = entries
    .filter((entry) => entry.kind === "listing" && entry.listingId)
    .map((entry) => entry.listingId as string);
  const messageOptionsPrefetch = await buildMessageOptionsPrefetch("initial_outreach", listingIds);
  const agentLeadPrefetch = {
    mk: messageOptionsPrefetch.mk,
    offices: messageOptionsPrefetch.offices,
    rotation: messageOptionsPrefetch.rotation,
    rows: messageOptionsPrefetch.rows,
  };
  const brokerages = await brokerageByAgent();
  const context = { messageOptionsPrefetch, agentLeadPrefetch, brokerages };

  let matches = 0;
  let mismatches = 0;
  const legacyCounts = new Map<string, number>();

  console.log(`\nMarket ${marketKey}: ${entries.length} entries`);

  for (const [index, entry] of entries.entries()) {
    const isListing = entry.kind === "listing" && entry.listingId != null;
    let options: Awaited<ReturnType<typeof getMessageOptionsReadOnly>>["presets"] | Awaited<ReturnType<typeof getAgentLeadOptionsReadOnly>>;
    let optionsError: string | null = null;
    try {
      options = isListing
        ? (await getMessageOptionsReadOnly(entry.listingId as string, "initial_outreach", messageOptionsPrefetch)).presets
        : await getAgentLeadOptionsReadOnly(entry.agentId, agentLeadPrefetch);
    } catch (err) {
      options = [];
      optionsError = err instanceof Error ? err.message : String(err);
    }

    let legacy: Outcome;
    if (optionsError) {
      legacy = { preset: null, reason: `options load failed: ${optionsError}` };
    } else {
      const option = firstColdOption(options, isListing ? "listing" : "new_agent");
      if (!option) {
        legacy = { preset: null, reason: "no real option (Blank/AI/empty only)" };
      } else {
        const rendered = renderedFromOption(option);
        legacy = rendered
          ? { preset: { id: option.presetId, name: option.presetName }, reason: null }
          : { preset: null, reason: `chosen option errored: ${option.error ?? "invalid rendered text"}` };
      }
    }
    if (legacy.preset) {
      const key = `${legacy.preset.name}`;
      legacyCounts.set(key, (legacyCounts.get(key) ?? 0) + 1);
    } else {
      legacyCounts.set("(none)", (legacyCounts.get("(none)") ?? 0) + 1);
    }

    let graph: Outcome;
    let facts: Awaited<ReturnType<typeof coldQueueFacts>> | null = null;
    try {
      facts = await coldQueueFacts(entry, context);
      const decision = decideColdTemplate(spec, facts, now);
      if ("skip" in decision) {
        graph = { preset: null, reason: `graph skip at node "${decision.skip}"` };
      } else if (optionsError) {
        graph = { preset: null, reason: `graph chose "${decision.template}" but options failed to load: ${optionsError}` };
      } else {
        const option = optionForTemplate(options, decision.template);
        if (!option) {
          graph = { preset: null, reason: `graph template "${decision.template}" matches no offered option` };
        } else {
          const rendered = renderedFromOption(option);
          graph = rendered
            ? { preset: { id: option.presetId, name: option.presetName }, reason: null }
            : {
                preset: null,
                reason: `graph template "${decision.template}" failed render: ${option.error ?? "invalid rendered text"}`,
              };
        }
      }
    } catch (err) {
      graph = { preset: null, reason: `graph error: ${err instanceof Error ? err.message : String(err)}` };
    }

    const same =
      legacy.preset?.id === graph.preset?.id && legacy.preset?.name === graph.preset?.name;
    if (same) {
      matches++;
    } else {
      mismatches++;
      console.log(
        `  MISMATCH [${index}] ${entry.kind} ${entry.agentName} agent=${entry.agentId}${entry.listingId ? ` listing=${entry.listingId}` : ""} badge=${entry.badge}`
      );
      if (facts) {
        console.log(
          `    facts: leadSection=${String(facts.leadSection)} nearShoot=${String(facts.nearShoot)} knownAgent=${String(facts.knownAgent)} officeTemplate=${JSON.stringify(facts.officeTemplate)} score=${String(facts.score)} price=${String(facts.price)} ageDays=${String(facts.ageDays)} photoCount=${String(facts.photoCount)} isComingSoon=${String(facts.isComingSoon)} sitting=${String(facts.sitting)} market=${String(facts.market)} bigBrokerage=${String(facts.bigBrokerage)}`
        );
      }
      console.log(`    legacy: ${formatPreset(legacy.preset)}${legacy.reason ? ` — ${legacy.reason}` : ""}`);
      console.log(`    graph:  ${formatPreset(graph.preset)}${graph.reason ? ` — ${graph.reason}` : ""}`);
    }
  }

  const counts = [...legacyCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => `${name}: ${count}`)
    .join(", ");
  console.log(
    `Market ${marketKey}: total=${entries.length} matches=${matches} mismatches=${mismatches}${counts ? ` · legacy [${counts}]` : ""}`
  );
  grandTotal += entries.length;
  grandMatches += matches;
  grandMismatches += mismatches;
}

console.log(`\nOverall: total=${grandTotal} matches=${grandMatches} mismatches=${grandMismatches}`);
if (grandMismatches > 0) process.exitCode = 1;
