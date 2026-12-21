/**
 * Read-only template health check. Validates every live variant (body, subject
 * and each of its extra messages) with the engine, then renders each against a
 * sample agent/listing in every market.
 *
 *   npx tsx --env-file=.env.local scripts/check-templates.mts
 *
 * Selects text columns only — never attachment/bytea payloads. Writes nothing.
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { and, asc, eq, isNull } = await import("drizzle-orm");
const { db } = await import("../src/db");
const { messagePresetVariants, messagePresets, markets: marketsTable } = await import("../src/db/schema");
const { DEFAULT_DRIVE, MarketIndex } = await import("../src/lib/markets");
const { validateTemplate } = await import("../src/lib/template");
const { buildTemplateContext } = await import("../src/lib/template/context");
const { renderTemplate } = await import("../src/lib/template/render");
const { tryRenderSubject } = await import("../src/lib/messageTemplate");
const { expandParts, loadPartsIndex } = await import("../src/lib/template/parts");

// Expand {{> part}} tags with one fixed seed before validating/rendering, so
// the check covers the text a send actually renders.
const partsIndex = await loadPartsIndex();
const PART_CHECK_SEED = "check-templates";

// Read only the market columns the templates need, rather than every column:
// this script must keep working while another worker's schema change is waiting
// for a db:push.
const marketRows = await db
  .select({
    key: marketsTable.key,
    label: marketsTable.label,
    state: marketsTable.state,
    prices: marketsTable.prices,
    areaPhrase: marketsTable.areaPhrase,
    kind: marketsTable.kind,
    status: marketsTable.status,
    sortOrder: marketsTable.sortOrder,
  })
  .from(marketsTable)
  .orderBy(asc(marketsTable.sortOrder));
const defs = marketRows.map(
  (m, index) =>
    ({
      key: m.key,
      label: m.label,
      kind: m.kind,
      status: m.status,
      sortOrder: m.sortOrder ?? index,
      state: m.state,
      states: [],
      timeZone: "America/Los_Angeles",
      base: null,
      cities: {},
      pointArea: null,
      areaCodes: [],
      drive: DEFAULT_DRIVE,
      areaPhrase: m.areaPhrase,
      townPhrases: {},
      portfolioArea: null,
      pageLocation: null,
      vcard: null,
      jobsPerWeek: 0,
      prices: m.prices ?? {},
      listingsStreetOnly: false,
      testimonialNameOnly: false,
      launchedAt: null,
      killedAt: null,
      notes: null,
      shooters: [],
    }) as unknown as ConstructorParameters<typeof MarketIndex>[0][number]
);
const mk = new MarketIndex(defs);
const marketKeys = mk.keys;
const markets = marketKeys.filter((key) => key !== "unassigned");

const rows = await db
  .select({
    id: messagePresetVariants.id,
    presetId: messagePresetVariants.presetId,
    presetName: messagePresets.name,
    channel: messagePresets.channel,
    label: messagePresetVariants.label,
    market: messagePresetVariants.market,
    subject: messagePresetVariants.subject,
    body: messagePresetVariants.body,
    moreMessages: messagePresetVariants.moreMessages,
  })
  .from(messagePresetVariants)
  .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
  .where(and(isNull(messagePresetVariants.archivedAt), isNull(messagePresets.archivedAt)))
  .orderBy(messagePresets.name, messagePresetVariants.label);

const AGENT = {
  name: "Sarah Nantucket",
  phone: "+15415551234",
  brokerage: "Keller Williams Realty LLC",
  homeCity: "Eugene",
  licenseState: "OR",
};
const LISTING = {
  address: "827 N Nantucket Ave",
  city: "Eugene",
  state: "OR",
  agentName: AGENT.name,
};

let checks = 0;
const failures: string[] = [];
function fail(row: (typeof rows)[number], market: string, field: string, error: string) {
  failures.push(`${row.presetName} / ${row.label} (${row.id}) [${market}] ${field}: ${error}`);
}

for (const row of rows) {
  const extraMessages = row.moreMessages ?? [];
  const fields: { name: string; text: string | null }[] = [
    { name: "body", text: row.body },
    { name: "subject", text: row.subject },
    ...extraMessages.map((message, index) => ({ name: `message ${index + 2}`, text: message })),
  ];
  const expandedFields = fields.map((field) => {
    if (!field.text) return { ...field, expanded: null as string | null, expandError: null as string | null };
    const expanded = expandParts([field.text], partsIndex, PART_CHECK_SEED);
    return {
      ...field,
      expanded: expanded.ok ? expanded.texts[0] : null,
      expandError: expanded.ok ? null : expanded.errors.join("; "),
    };
  });
  const expandedText = (name: string) => expandedFields.find((field) => field.name === name)?.expanded ?? null;
  for (const field of expandedFields) {
    if (!field.text) continue;
    if (field.expandError) {
      fail(row, row.market ?? "-", `${field.name} parts`, field.expandError);
      continue;
    }
    checks++;
    for (const error of validateTemplate(field.expanded ?? "", { marketKeys })) {
      fail(row, row.market ?? "-", `${field.name} validation`, error);
    }
  }

  for (const market of markets) {
    // The full context (not tryRenderMessageBody, which can't carry the feed-only
    // facts): the drone/near-shoot templates need {{town}} / {{distance}}, and
    // every message is rendered exactly as a send would.
    const renderBody = (text: string) => {
      const ctx = buildTemplateContext({
        agent: { name: AGENT.name, brokerage: AGENT.brokerage },
        listing: { address: LISTING.address, city: LISTING.city, state: LISTING.state },
        officeClient: "Kelly",
        market,
        markets: mk,
        variant: row.label,
        channel: row.channel,
        leadSection: "photo",
        featuredShoot: false,
        portfolioLink: "https://lukashahn.media/p/sample",
        recentWork:
          "Here's Oak street in Eugene we just finished, if you'd like to check it out: https://gallery.lukashahn.media/sample",
        office: AGENT.brokerage,
        town: "Eugene",
        distance: "a few blocks from",
        visitWhen: "on Thursday",
      });
      const r = renderTemplate(text.replaceAll("{{area}} as well as most of the state", "{{areaWholeState}}"), ctx);
      return r.ok ? { text: r.text } : { error: r.errors.join("; ") };
    };
    const extras = {
      markets: mk,
      marketKey: market,
      variant: row.label,
      channel: row.channel,
      leadSection: "photo",
      featuredShoot: false,
      portfolioLink: "https://lukashahn.media/p/sample",
      recentWork: "Here's Oak street in Eugene we just finished, if you'd like to check it out: https://gallery.lukashahn.media/sample",
      office: AGENT.brokerage,
    };
    const bodyText = expandedText("body");
    if (bodyText != null) {
      const body = renderBody(bodyText);
      checks++;
      if ("error" in body) fail(row, market, "body render", body.error ?? "render failed");
    }

    if (row.subject) {
      const subjectText = expandedText("subject");
      if (subjectText != null) {
        const subject = tryRenderSubject(subjectText, AGENT.name, extras);
        checks++;
        if ("error" in subject) fail(row, market, "subject render", subject.error);
      }
    }
    for (const [index, message] of extraMessages.entries()) {
      if (!message.trim()) continue;
      const messageText = expandedText(`message ${index + 2}`);
      if (messageText == null) continue;
      const rendered = renderBody(messageText);
      checks++;
      if ("error" in rendered) fail(row, market, `message ${index + 2} render`, rendered.error ?? "render failed");
    }
  }
}

const presets = new Set(rows.map((row) => row.presetId)).size;
console.log(`Templates: ${presets} presets, ${rows.length} live variants (archived variants excluded)`);
console.log(`Markets: ${markets.join(", ")}`);
console.log(`Checks: ${checks} (validation + render per market)`);
if (failures.length === 0) {
  console.log("\nAll live templates validate and render.");
} else {
  console.log(`\n${failures.length} failure${failures.length === 1 ? "" : "s"}:`);
  for (const failure of failures) console.log(`- ${failure}`);
  process.exitCode = 1;
}
