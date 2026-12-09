/**
 * Read-only template health check. Validates every live variant (and every
 * template's second text) with the engine, then renders each against a sample
 * agent/listing in every market.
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
const { tryRenderMessageBody, tryRenderSubject } = await import("../src/lib/messageTemplate");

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
    secondMessage: messagePresets.secondMessage,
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
  const fields: { name: string; text: string | null }[] = [
    { name: "body", text: row.body },
    { name: "subject", text: row.subject },
    { name: "second text", text: row.secondMessage },
  ];
  for (const field of fields) {
    if (!field.text) continue;
    checks++;
    for (const error of validateTemplate(field.text, { marketKeys })) {
      fail(row, row.market ?? "-", `${field.name} validation`, error);
    }
  }

  for (const market of markets) {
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
    const body = tryRenderMessageBody(row.body, AGENT.name, LISTING.address, LISTING.city, "Kelly", null, extras);
    checks++;
    if ("error" in body) fail(row, market, "body render", body.error);

    if (row.subject) {
      const subject = tryRenderSubject(row.subject, AGENT.name, extras);
      checks++;
      if ("error" in subject) fail(row, market, "subject render", subject.error);
    }
    if (row.secondMessage) {
      const second = tryRenderMessageBody(row.secondMessage, AGENT.name, LISTING.address, LISTING.city, "Kelly", null, extras);
      checks++;
      if ("error" in second) fail(row, market, "second text render", second.error);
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
