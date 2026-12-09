// Tests for src/lib/template (not wired in yet). Run: npx tsx scripts/template-engine.test.mts
import assert from "node:assert/strict";
import { renderTemplate, renderStrict, validateTemplate, previewByMarket, sampleContext } from "../src/lib/template/index";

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
});

t("money formatting", () => {
  assert.deepEqual(renderTemplate("{{photoPrice}}", { photoPrice: 324 }), { ok: true, text: "$324" });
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
  const r = renderTemplate("Hey {{firstName}}", {});
  assert.equal(r.ok, false);
  assert.throws(() => renderStrict("Hey {{firstName}}", { firstName: undefined }), /Missing value/);
  // A skipped branch's missing variable is fine.
  assert.equal(renderTemplate(`{{#if street}}{{street}}{{/if}}ok`, {}).ok, true);
});

t("leaks are refused", () => {
  assert.equal(renderTemplate("Hi {{firstName}}", { firstName: "{{x}}" }).ok, false);
  assert.equal(renderTemplate("Hi {{firstName}}", { firstName: "undefined" }).ok, false);
  assert.equal(renderTemplate("Hi {{firstName}}", { firstName: Number.NaN as unknown as string }).ok, false);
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
  ]) assert.deepEqual(validateTemplate(body), []);
});

t("per-market preview", () => {
  const p = previewByMarket(`{{#if market == "portland"}}P{{else}}X{{/if}} {{area}}`, MARKETS, sampleContext);
  assert.deepEqual(p.portland, { ok: true, text: "P in the Portland area" });
  assert.deepEqual(p.sacramento, { ok: true, text: "X in the Portland area" });
});

console.log(`\n${passed} tests passed`);
