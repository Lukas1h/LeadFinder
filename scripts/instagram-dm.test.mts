import {
  applyFollowScrapeNote,
  handleInNotes,
  InstagramDmError,
  normalizeInstagramHandle,
  parseInstagramDmInput,
} from "../src/lib/instagramDm";

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
}

assert(normalizeInstagramHandle("@Allyssa.R_Real.Estate") === "allyssa.r_real.estate", "lowercase + strip @");
assert(
  normalizeInstagramHandle("https://instagram.com/soldbyshunnae/?igsh=abc") === "soldbyshunnae",
  "strip URL/query"
);
assert(normalizeInstagramHandle("instagram.com/joshua_nau/") === "joshua_nau", "schemeless URL");

// Sentence periods after a handle must not stop a notes match; longer handles must not prefix-match.
assert(handleInNotes("Instagram @soldbyshunnae. SF Bay Area", "soldbyshunnae"), "Shunnae notes");
assert(handleInNotes("Instagram @joshua_nau. Followed back", "joshua_nau"), "Joshua notes");
assert(handleInNotes("Instagram @allyssa.r_real.estate, Pattern A", "allyssa.r_real.estate"), "Allyssa notes");
assert(!handleInNotes("Instagram @joshua_nau2. Followed back", "joshua_nau"), "no prefix match");
assert(!handleInNotes("Instagram @soldbyshunnae.extra x", "soldbyshunnae"), "dot+chars is not a boundary");

const note1 = applyFollowScrapeNote("Likes email", "foo");
assert(note1.added && note1.notes.startsWith("Likes email\n") && note1.notes.includes("Instagram @foo"), "append note");
assert(note1.notes.includes("Instagram follow scrape"), "mentions follow scrape");
const note2 = applyFollowScrapeNote(note1.notes, "foo");
assert(!note2.added && note2.notes === note1.notes, "note idempotent");
const note3 = applyFollowScrapeNote("Instagram @foo — From Instagram follow scrape (Pattern A follow-back from @hahn__media).", "foo");
assert(!note3.added, "existing phrase recognized");

const parsed = parseInstagramDmInput({
  handle: "@Test.Handle",
  name: "Test Agent",
  brokerage: "Test Realty",
  phone: "(503) 555-0199",
  market: "Portland",
  at: "2026-12-26T18:00:00-08:00",
  messages: ["outbound string", { direction: "inbound", text: "reply", at: 1798340400 }],
  source: "backfill",
  relationshipStatus: "warm",
});
assert(parsed.handle === "test.handle", "parsed handle");
assert(parsed.phone === "503-555-0199", "parsed phone");
assert(parsed.source === "backfill" && parsed.relationshipStatus === "warm", "source/status");
assert(parsed.messages.length === 2, "messages length");
assert(parsed.messages[0].direction === "outbound" && parsed.messages[0].text === "outbound string", "string message");
assert(parsed.messages[0].at?.toISOString() === "2026-12-27T02:00:00.000Z", "top-level at inherited");
assert(parsed.messages[1].at instanceof Date && parsed.messages[1].at.getTime() > 0, "message timestamp");

function expect400(fn: () => unknown, label: string) {
  try {
    fn();
  } catch (err) {
    assert(err instanceof InstagramDmError && err.status === 400, `${label}: expected 400 InstagramDmError`);
    return;
  }
  throw new Error(`ASSERT: ${label}: expected error`);
}

expect400(() => parseInstagramDmInput({ name: "Only Name", messages: "nope" }), "messages array");
expect400(
  () => parseInstagramDmInput({ name: "X", messages: [{ direction: "sideways", text: "hi" }] }),
  "direction enum"
);
expect400(() => parseInstagramDmInput({ name: "X", messages: [{ direction: "outbound", text: "hi" }], source: "other" }), "source enum");
expect400(
  () => parseInstagramDmInput({ name: "X", messages: [{ direction: "outbound", text: "hi" }], relationshipStatus: "bestie" }),
  "status enum"
);
expect400(() => parseInstagramDmInput({ name: "X", messages: [{ direction: "outbound", text: "" }] }), "blank text");
expect400(() => parseInstagramDmInput({ messages: [] }), "missing identity");

console.log("instagram-dm tests passed");
