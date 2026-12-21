// Tests for src/lib/template/parts.ts (pure part expansion). No DB.
// Run: npx tsx src/lib/template/parts.test.mts
import assert from "node:assert/strict";
import {
  expandParts,
  expandPartsForSeed,
  partNamesIn,
  partPicksOrNull,
  partSeed,
  pickPartVersion,
  validatePartReferences,
  type PartsIndex,
} from "./parts";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};
const tAsync = async (name: string, fn: () => Promise<void>) => {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
};

function index(): PartsIndex {
  return new Map([
    [
      "greeting",
      {
        id: "part-greeting",
        name: "greeting",
        versions: [
          { id: "greet-a", label: "Hey", body: "Hey {{firstName}}!", weight: 1 },
          { id: "greet-b", label: "Hi", body: "Hi {{firstName}},", weight: 1 },
          { id: "greet-c", label: "Yo", body: "Yo {{firstName}}!", weight: 1 },
        ],
      },
    ],
    [
      "empty",
      {
        id: "part-empty",
        name: "empty",
        versions: [{ id: "empty-a", label: "Nothing", body: "", weight: 1 }],
      },
    ],
    [
      "nested",
      {
        id: "part-nested",
        name: "nested",
        versions: [{ id: "nested-a", label: "Bad", body: "Hi {{> greeting}}", weight: 1 }],
      },
    ],
    [
      "weighted",
      {
        id: "part-weighted",
        name: "weighted",
        versions: [
          { id: "w-1", label: "One", body: "one", weight: 1 },
          { id: "w-3", label: "Three", body: "three", weight: 3 },
        ],
      },
    ],
    ["noversions", { id: "part-noversions", name: "noversions", versions: [] }],
  ]);
}

t("partNamesIn finds unique names in order", () => {
  assert.deepEqual(partNamesIn("{{> greeting}} then {{>mid}} and {{>greeting}}"), ["greeting", "mid"]);
  assert.deepEqual(partNamesIn("{{>  spaced_1 }} {{> B2}}"), ["spaced_1", "B2"]);
  assert.deepEqual(partNamesIn("no tags {{firstName}}"), []);
  assert.deepEqual(partNamesIn("{{> bad-name}}"), []);
});

t("validatePartReferences reports unknown part names", () => {
  assert.deepEqual(validatePartReferences("Hi {{> greeting}} {{> nope}}", ["greeting"]), ['Unknown part "nope"']);
  assert.deepEqual(validatePartReferences("{{> greeting}}", ["greeting"]), []);
});

t("pickPartVersion is deterministic for the same seed", () => {
  const idx = index();
  const part = idx.get("greeting")!;
  const seed = partSeed({ agentId: "agent-1", presetId: "preset-1" });
  assert.equal(partSeed({ agentId: "agent-1", presetId: "preset-1" }), "agent-1|preset-1");
  assert.equal(partSeed({ phone: "+15415551234", presetId: "p" }), "5415551234|p");
  assert.equal(partSeed({ agentId: "a", phone: "(541) 555-1234", presetId: "p" }), "5415551234|p");
  assert.equal(partSeed({ agentId: "a", phone: "Jo@X.com", presetId: "p" }), "jo@x.com|p");
  assert.equal(partSeed({ presetId: "p" }), "anon|p");
  for (let i = 0; i < 50; i++) {
    const a = pickPartVersion(part, `${seed}|${i}`);
    const b = pickPartVersion(part, `${seed}|${i}`);
    assert.equal(a?.id, b?.id);
  }
});

t("weighted picks roughly respect weights over 10k seeds", () => {
  const idx = index();
  const part = idx.get("weighted")!;
  const counts: Record<string, number> = { "w-1": 0, "w-3": 0 };
  const n = 10_000;
  for (let i = 0; i < n; i++) {
    const picked = pickPartVersion(part, `seed-${i}`)!;
    counts[picked.id]++;
  }
  // Expected 25% / 75%; allow a generous ±4 points.
  assert.ok(Math.abs(counts["w-1"] / n - 0.25) < 0.04, `w-1 share ${counts["w-1"] / n}`);
  assert.ok(Math.abs(counts["w-3"] / n - 0.75) < 0.04, `w-3 share ${counts["w-3"] / n}`);
});

t("same pick across body and more_messages, one pick per part", () => {
  const idx = index();
  const seed = partSeed({ agentId: "agent-9", presetId: "preset-9" });
  const res = expandParts(["{{> greeting}} Hello there.", "Bye! {{> greeting}}"], idx, seed);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const versionId = res.picks.greeting;
  assert.ok(versionId);
  const version = idx.get("greeting")!.versions.find((v) => v.id === versionId)!;
  assert.equal(res.texts[0], `${version.body} Hello there.`);
  assert.equal(res.texts[1], `Bye! ${version.body}`);
  assert.deepEqual(partPicksOrNull(res.picks), { greeting: versionId });
});

t("unknown part fails closed", () => {
  const res = expandParts(["Hi {{> missing}}"], index(), "seed");
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.errors.join(), /Unknown part "missing"/);
});

t("part with no enabled versions fails closed", () => {
  const res = expandParts(["Hi {{> noversions}}"], index(), "seed");
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.errors.join(), /no enabled versions/);
});

t("nested part tag in a version body fails closed", () => {
  const res = expandParts(["Hi {{> nested}}"], index(), "seed");
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.errors.join(), /contains another part tag/);
});

t("empty version cleans up doubled spaces and spaces before punctuation/line ends", () => {
  const idx = index();
  const res = expandParts(
    ["Hey {{firstName}} {{> empty}}there.", "Hello {{> empty}}!\nNext {{> empty}}", "{{> empty}}", "A {{> empty}}  B"],
    idx,
    "seed"
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.texts[0], "Hey {{firstName}} there.");
  assert.equal(res.texts[1], "Hello!\nNext");
  assert.equal(res.texts[2], "");
  assert.equal(res.texts[3], "A B");
});

t("texts without tags are returned unchanged", () => {
  const idx = index();
  const res = expandParts(["Keep  double  spaces !", "No parts here."], idx, "seed");
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.texts, ["Keep  double  spaces !", "No parts here."]);
  assert.deepEqual(res.picks, {});
  assert.equal(partPicksOrNull(res.picks), null);
});

await tAsync("expandPartsForSeed skips the DB when no tags are present", async () => {
  const res = await expandPartsForSeed(["No parts {{firstName}}"], "seed");
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.texts, ["No parts {{firstName}}"]);
    assert.deepEqual(res.picks, {});
  }
});

console.log(`${passed} passed`);
