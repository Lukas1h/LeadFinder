// Tests for src/lib/template and the legacy-compatible renderer in
// src/lib/messageTemplate.ts. Run: npx tsx scripts/template-engine.test.mts
import assert from "node:assert/strict";
import { renderTemplate, renderStrict, validateTemplate, previewByMarket, sampleContext, buildTemplateContext, renderedTextError } from "../src/lib/template/index";
import {
  PHOTOS_SLOT,
  renderMessageBody,
  renderSubject,
  tryRenderMessageBody,
  tryRenderSubject,
} from "../src/lib/messageTemplate";
import { DEFAULT_PORTFOLIO_PRICES } from "../src/lib/portfolioPrices";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};
const MARKETS = ["home", "portland", "sacramento", "central_coast"];

t("variables and defaults", () => {
  assert.deepEqual(renderTemplate("Hey {{firstName|there}}, {{street}}", { firstName: "Sarah", street: "Oak St" }), { ok: true, text: "Hey Sarah, Oak St" });
  assert.deepEqual(renderTemplate("Hey {{firstName|there}}!", { firstName: null }), { ok: true, text: "Hey there!" });
  assert.deepEqual(renderTemplate("Hey {{firstName|there}}!", { firstName: "  " }), { ok: true, text: "Hey there!" });
  assert.deepEqual(renderTemplate("Hey {{firstName|}}!", {}), { ok: true, text: "Hey !" });
  // Stock fallbacks live in the registry, not in each call site.
  assert.deepEqual(
    renderTemplate("{{firstName}}|{{street}}|{{streetLower}}|{{city}}|{{office}}|{{officeClient}}", {}),
    { ok: true, text: "there|your property|your property|your area|your office|someone in your office" }
  );
});

t("money formatting", () => {
  assert.deepEqual(renderTemplate("{{photoPrice}}", { photoPrice: 324 }), { ok: true, text: "$324" });
  assert.deepEqual(renderTemplate("{{bundlePrice}}", { bundlePrice: 324.5 }), { ok: true, text: "$324.5" });
});

t("market conditionals", () => {
  const tpl = `I shoot {{area}}.{{#if market == "portland"}} Call (971).{{else if market in ["sacramento", "central_coast"]}} Call CA.{{else}} Call 541.{{/if}}`;
  const r = (market: string) => renderTemplate(tpl, { area: "here", market });
  assert.deepEqual(r("portland"), { ok: true, text: "I shoot here. Call (971)." });
  assert.deepEqual(r("sacramento"), { ok: true, text: "I shoot here. Call CA." });
  assert.deepEqual(r("home"), { ok: true, text: "I shoot here. Call 541." });
});

t("variant, truthiness, unless, nesting", () => {
  const tpl = `{{#if variant == "E"}}e{{/if}}{{#unless street}}no street{{else}}{{street}}{{/unless}}{{#if street}}{{#if market != "portland"}}!{{/if}}{{/if}}`;
  assert.deepEqual(renderTemplate(tpl, { variant: "E", street: "Oak", market: "home" }), { ok: true, text: "eOak!" });
  assert.deepEqual(renderTemplate(tpl, { variant: "A" }), { ok: true, text: "no street" });
});

t("missing variable fails closed", () => {
  // firstName has a registry default; portfolioLink does not.
  assert.deepEqual(renderTemplate("Hey {{firstName}}", {}), { ok: true, text: "Hey there" });
  const r = renderTemplate("Hey {{portfolioLink}}", {});
  assert.equal(r.ok, false);
  assert.throws(() => renderStrict("Hey {{portfolioLink}}", { portfolioLink: undefined }), /Missing value/);
  // A skipped branch's missing variable is fine.
  assert.equal(renderTemplate(`{{#if street}}{{street}}{{/if}}ok`, {}).ok, true);
});

t("leaks are refused", () => {
  assert.equal(renderTemplate("Hi {{firstName}}", { firstName: "{{x}}" }).ok, false);
  assert.equal(renderTemplate("Hi {{firstName}}", { firstName: "undefined" }).ok, false);
  assert.equal(renderTemplate("Hi {{portfolioLink}}", { portfolioLink: Number.NaN as unknown as string }).ok, false);
  assert.equal(renderedTextError("a {{b}}"), "Text contains {{, }}, undefined or NaN");
  assert.equal(renderedTextError("all good"), null);
});

t("validation errors", () => {
  assert.match(validateTemplate("{{nope}}").join(), /Unknown variable "nope"/);
  assert.match(validateTemplate("{{#if street}}x").join(), /Unclosed/);
  assert.match(validateTemplate("x{{/if}}").join(), /no open block/);
  assert.match(validateTemplate("{{#if street}}x{{/unless}}").join(), /closes/);
  assert.match(validateTemplate("{{#if market = 'x'}}y{{/if}}").join(), /Bad condition/);
  assert.match(validateTemplate("a {{ b").join(), /Stray/);
  assert.match(validateTemplate("a }} b").join(), /Stray/);
  assert.match(validateTemplate(`{{#if market == "boise"}}x{{/if}}`, { marketKeys: MARKETS }).join(), /Unknown market "boise"/);
  assert.match(validateTemplate(`{{#if channel == "fax"}}x{{/if}}`).join(), /isn't a value/);
  assert.match(validateTemplate("{{portfolioLink}}", { available: ["firstName"] }).join(), /isn't available/);
  assert.match(validateTemplate("{{else}}").join(), /outside/);
  assert.deepEqual(validateTemplate(`Hey {{firstName|there}} {{#if market == "portland"}}p{{else}}o{{/if}}`, { marketKeys: MARKETS }), []);
  assert.equal(renderTemplate("{{nope}}", {}).ok, false);
});

t("current DB template bodies stay valid", () => {
  for (const body of [
    "Hey {{firstName}}, I'm Lukas! I do some real estate photography {{area}}. I saw your listing on {{street}}.",
    "saw {{streetLower}}, {{city}} {{officeClient}} {{office}} {{photoPrice}} {{dronePrice}} {{portfolioLink}} {{photos}} {{recentWork}}",
    "Hey {{firstName}}, I do photography {{area}} as well as most of the state.",
  ]) assert.deepEqual(validateTemplate(body), []);
});

t("per-market preview", () => {
  const p = previewByMarket(`{{#if market == "portland"}}P{{else}}X{{/if}} {{area}}`, MARKETS, sampleContext);
  assert.deepEqual(p.portland, { ok: true, text: "P in the Portland area" });
  assert.deepEqual(p.sacramento, { ok: true, text: "X in the Portland area" });
});

t("legacy renderMessageBody output is unchanged", () => {
  const market = {
    areaPhrase: "here in Eugene",
    prices: { ...DEFAULT_PORTFOLIO_PRICES, photo: 324 },
    stateName: "Oregon",
    coversState: true,
  };
  assert.equal(
    renderMessageBody("Hey {{firstName}}, {{street}} in {{city}} ({{streetLower}}) {{photoPrice}}", "Sarah Nantucket", "827 N Nantucket Ave", "Eugene", null, market),
    "Hey Sarah, Nantucket in Eugene (nantucket) $324"
  );
  assert.equal(
    renderMessageBody("Hey {{firstName}}, your listing on {{street}}.", null, null),
    "Hey there, your listing on your property."
  );
  assert.equal(renderMessageBody("I work {{officeClient}} and {{office}}.", "Sarah", null, null, null), "I work someone in your office and your office.");
  // The old special phrase: coversState drops the claim only out of state.
  assert.equal(renderMessageBody("I shoot {{area}} as well as most of the state.", "Sarah", null, null, null, market), "I shoot here in Eugene as well as most of the state.");
  assert.equal(
    renderMessageBody("I shoot {{area}} as well as most of the state.", "Sarah", null, null, null, { ...market, stateName: "California", coversState: false }),
    "I shoot here in Eugene."
  );
  assert.equal(
    renderMessageBody("I shoot {{area}} as well as most of the state.", "Sarah", null, null, null),
    "I shoot around most of Oregon."
  );
  assert.equal(renderMessageBody("Hey {{firstName|friend}}!", null, null), "Hey friend!");
  assert.equal(renderSubject("Backup photos for {{firstName}}", null), "Backup photos for there");
});

t("legacy compatibility extras come from the context builder", () => {
  const ctx = buildTemplateContext({
    agent: { name: "Sarah Nantucket", brokerage: "Keller Williams Realty LLC", homeCity: "Eugene" },
    listing: { address: "827 N Nantucket Ave", city: "Eugene" },
    market: "portland",
    variant: "E",
    channel: "email",
    leadSection: "photo",
    portfolioLink: "https://lukashahn.media/p/sarah",
    recentWork: "I just shot one on Oak St.",
  });
  assert.equal(ctx.firstName, "Sarah");
  assert.equal(ctx.street, "Nantucket");
  assert.equal(ctx.office, "Keller Williams Realty");
  assert.equal(ctx.market, "portland");
  assert.equal(ctx.variant, "E");
  assert.equal(ctx.photos, PHOTOS_SLOT);
  assert.deepEqual(
    renderTemplate("{{firstName}} {{street}} {{office}} {{variant}} {{portfolioLink}} {{recentWork}} {{photos}}", ctx),
    { ok: true, text: `Sarah Nantucket Keller Williams Realty E https://lukashahn.media/p/sarah I just shot one on Oak St. ${PHOTOS_SLOT}` }
  );
  // {{photos}} is email-only; a text with it fails closed rather than sending a marker.
  const sms = tryRenderMessageBody("Here: {{photos}}", "Sarah", null, null, null, null, { channel: "sms" });
  assert.equal("error" in sms, true);
});

t("tryRender returns the send error; strict render throws", () => {
  const missing = tryRenderMessageBody("Hey {{portfolioLink}}", "Sarah", null);
  assert.equal("error" in missing, true);
  assert.match("error" in missing ? missing.error : "", /Missing value for "portfolioLink"/);
  assert.throws(() => renderMessageBody("Hey {{portfolioLink}}", "Sarah", null), /Template render refused/);
  const badSubject = tryRenderSubject("Hi {{nope}}", "Sarah");
  assert.equal("error" in badSubject, true);
  assert.throws(() => renderSubject("Hi {{nope}}", "Sarah"), /Template render refused/);
  // A value containing a leak refuses the send.
  const leak = tryRenderMessageBody("Hi {{firstName}}", "{{x}}", null);
  assert.equal("error" in leak, true);
});

console.log(`\n${passed} tests passed`);
