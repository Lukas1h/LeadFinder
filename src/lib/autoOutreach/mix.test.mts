// npx tsx src/lib/autoOutreach/mix.test.mts
import assert from "node:assert/strict";
import { automatedColdTemplate, isBadPhotosOption, isBackupOption, planMix, mixKeyFor, type MixKey } from "./mix";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const make = (counts: Partial<Record<MixKey, number>>) =>
  (Object.entries(counts) as [MixKey, number][]).flatMap(([mix, n]) =>
    Array.from({ length: n }, (_, i) => ({ mix, id: `${mix}${i}` }))
  );
const count = (list: { mix: MixKey }[]) =>
  list.reduce<Record<string, number>>((m, x) => ((m[x.mix] = (m[x.mix] ?? 0) + 1), m), {});

test("caps then backup fills", () => {
  const { planned } = planMix(make({ same_office: 20, bad_photos: 20, near_shoots: 20, new_agent: 20, backup: 100 }), 30);
  assert.equal(planned.length, 30);
  assert.deepEqual(count(planned), { same_office: 9, bad_photos: 7, near_shoots: 4, new_agent: 3, backup: 7 });
});

test("short templates leave more for backup", () => {
  const { planned } = planMix(make({ same_office: 2, bad_photos: 1, backup: 100 }), 30);
  assert.deepEqual(count(planned), { same_office: 2, bad_photos: 1, backup: 27 });
});

test("backup short: capped templates go past their caps", () => {
  const { planned } = planMix(make({ bad_photos: 40, backup: 5 }), 30);
  assert.deepEqual(count(planned), { bad_photos: 25, backup: 5 });
});

test("already sent today counts toward the caps", () => {
  const { planned } = planMix(make({ same_office: 20, backup: 100 }), 20, { same_office: 9, backup: 1 });
  assert.equal(count(planned).same_office ?? 0, 0);
  assert.equal(planned.length, 20);
});

test("keeps rank order within a template and interleaves", () => {
  const { planned, reserve } = planMix(make({ same_office: 5, backup: 10 }), 10);
  const office = planned.filter((x) => x.mix === "same_office").map((x) => x.id);
  assert.deepEqual(office, ["same_office0", "same_office1", "same_office2"]);
  // No two same-office texts in a row when backup can sit between them.
  for (let i = 1; i < planned.length; i++)
    assert.ok(!(planned[i].mix === "same_office" && planned[i - 1].mix === "same_office"));
  assert.equal(reserve.length, 5);
});

test("fewer candidates than slots", () => {
  const { planned } = planMix(make({ backup: 3 }), 30);
  assert.equal(planned.length, 3);
});

test("Bad Photos is off for automated sends: remapped to Backup Option", () => {
  assert.equal(automatedColdTemplate("Bad Photos"), "Backup Option");
  assert.equal(automatedColdTemplate("Backup Option"), "Backup Option");
  assert.equal(automatedColdTemplate("Near your shoots"), "Near your shoots");
  assert.equal(automatedColdTemplate("Keller Williams Sac"), "Keller Williams Sac");
  // The remapped template lands in the backup bucket, not bad_photos.
  assert.equal(mixKeyFor(automatedColdTemplate("Bad Photos"), null), "backup");
});

test("option predicates match by preset name or system key", () => {
  assert.ok(isBadPhotosOption({ presetName: "Bad Photos" }));
  assert.ok(isBadPhotosOption({ systemKey: "Bad Photos" }));
  assert.ok(!isBadPhotosOption({ presetName: "Backup Option" }));
  assert.ok(isBackupOption({ presetName: "Backup Option" }));
  assert.ok(isBackupOption({ systemKey: "Backup Option" }));
  assert.ok(!isBackupOption({ presetName: "Bad Photos" }));
});

test("mixKeyFor", () => {
  assert.equal(mixKeyFor("Keller Williams Sac", "Keller Williams Sac"), "same_office");
  assert.equal(mixKeyFor("Bad Photos", null), "bad_photos");
  assert.equal(mixKeyFor("Backup Option", null), "backup");
});

console.log(`${passed} passed`);
