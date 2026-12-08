import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_ATTACHMENT_NAME_LENGTH,
  MAX_ATTACHMENTS,
  buildAttachmentArgs,
  parseAttachments,
  sanitizeAttachmentName,
  sanitizeJobDirName,
} from "../lib/attachments.mjs";

test("names lose their directories, whichever separator was used", () => {
  assert.equal(sanitizeAttachmentName("flyer.pdf"), "flyer.pdf");
  assert.equal(sanitizeAttachmentName("photos/742 Evergreen/flyer.pdf"), "flyer.pdf");
  assert.equal(sanitizeAttachmentName("C:\\Users\\hahn\\flyer.pdf"), "flyer.pdf");
  assert.equal(sanitizeAttachmentName("/etc/passwd"), "passwd");
});

test("traversal and hidden names cannot escape the job folder", () => {
  assert.equal(sanitizeAttachmentName("../../flyer.pdf"), "flyer.pdf");
  assert.equal(sanitizeAttachmentName(".."), "attachment");
  assert.equal(sanitizeAttachmentName("."), "attachment");
  assert.equal(sanitizeAttachmentName(".hidden.pdf"), "hidden.pdf");
  assert.equal(sanitizeAttachmentName("dir/.."), "attachment");
  assert.equal(sanitizeAttachmentName("a/b/../c.pdf"), "c.pdf");
});

test("empty and unusable names fall back to `attachment`", () => {
  assert.equal(sanitizeAttachmentName(""), "attachment");
  assert.equal(sanitizeAttachmentName(null), "attachment");
  assert.equal(sanitizeAttachmentName(42), "attachment");
  assert.equal(sanitizeAttachmentName("/"), "attachment");
  assert.equal(sanitizeAttachmentName("   "), "attachment");
});

test("control characters are stripped", () => {
  assert.equal(sanitizeAttachmentName("fly\u0000er\u001f.pdf"), "flyer.pdf");
  assert.equal(sanitizeAttachmentName("line\nbreak.pdf"), "linebreak.pdf");
});

test("long names are capped but keep a short extension", () => {
  const long = `${"a".repeat(300)}.pdf`;
  const name = sanitizeAttachmentName(long);
  assert.equal(name.length, MAX_ATTACHMENT_NAME_LENGTH);
  assert.equal(name.endsWith(".pdf"), true);

  const longNoExtension = sanitizeAttachmentName("b".repeat(300));
  assert.equal(longNoExtension.length, MAX_ATTACHMENT_NAME_LENGTH);

  // A long "extension" is just more stem, so it gets truncated with the stem.
  const weird = sanitizeAttachmentName(`x.${"y".repeat(130)}`);
  assert.equal(weird.length, MAX_ATTACHMENT_NAME_LENGTH);
});

test("a normal name is left untouched, including spaces and accents", () => {
  assert.equal(sanitizeAttachmentName("Casa Bonita — 123 Main St.pdf"), "Casa Bonita — 123 Main St.pdf");
  assert.equal(sanitizeAttachmentName("IMG_0001.HEIC"), "IMG_0001.HEIC");
});

test("job folder names cannot contain path separators", () => {
  assert.equal(sanitizeJobDirName("9f1c2d3e-0000-4000-8000-abcdefabcdef"), "9f1c2d3e-0000-4000-8000-abcdefabcdef");
  assert.equal(sanitizeJobDirName("12345"), "12345");
  assert.equal(sanitizeJobDirName("../../etc"), "etc");
  assert.equal(sanitizeJobDirName("a/b"), "ab");
  assert.equal(sanitizeJobDirName(""), "job");
  assert.equal(sanitizeJobDirName(null), "job");
});

test("AppleScript argv is the absolute path plus the recipient", () => {
  assert.deepEqual(buildAttachmentArgs("/Users/sender/Pictures/LeadFinder Bridge/job1/flyer.pdf", "+19168204640"), [
    "/Users/sender/Pictures/LeadFinder Bridge/job1/flyer.pdf",
    "+19168204640",
  ]);
});

test("relative or missing paths never reach Messages", () => {
  assert.throws(() => buildAttachmentArgs("flyer.pdf", "+19168204640"), /not absolute/);
  assert.throws(() => buildAttachmentArgs("", "+19168204640"), /missing attachment path/);
  assert.throws(() => buildAttachmentArgs(null, "+19168204640"), /missing attachment path/);
  assert.throws(() => buildAttachmentArgs("/tmp/a.pdf", ""), /missing attachment recipient/);
  assert.throws(() => buildAttachmentArgs("/tmp/a.pdf", 123), /missing attachment recipient/);
});

test("no attachments field is an empty list", () => {
  assert.deepEqual(parseAttachments(undefined), { ok: true, attachments: [] });
  assert.deepEqual(parseAttachments(null), { ok: true, attachments: [] });
  assert.deepEqual(parseAttachments([]), { ok: true, attachments: [] });
});

test("attachments on the same server parse with sanitized names", () => {
  const result = parseAttachments([
    { url: "https://gallery.lukashahn.art/f/job1/flyer.pdf", name: "../../flyer.pdf" },
  ], { baseUrl: "https://gallery.lukashahn.art" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.attachments[0], {
    url: "https://gallery.lukashahn.art/f/job1/flyer.pdf",
    name: "flyer.pdf",
  });

  const local = parseAttachments([{ url: "http://localhost:3000/api/files/2", name: "brochure/one.png" }], {
    baseUrl: "http://localhost:3000",
  });
  assert.equal(local.ok, true);
  assert.equal(local.attachments[0].name, "one.png");

  assert.equal(
    parseAttachments([{ url: "https://gallery.lukashahn.art/a.pdf", name: "a.pdf" }], {
      baseUrl: "https://gallery.lukashahn.art",
    }).ok,
    true,
  );
});

test("a third-party attachment host is refused (the token must not leak)", () => {
  const result = parseAttachments(
    [{ url: "https://evil.example/a.pdf", name: "a.pdf" }],
    { baseUrl: "https://gallery.lukashahn.art" },
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /not on the bridge server/);

  const protocolSwap = parseAttachments(
    [{ url: "http://gallery.lukashahn.art/a.pdf", name: "a.pdf" }],
    { baseUrl: "https://gallery.lukashahn.art" },
  );
  assert.equal(protocolSwap.ok, false);
});

test("relative, non-http and malformed urls are refused", () => {
  assert.equal(parseAttachments([{ url: "/a.pdf", name: "a.pdf" }]).ok, false);
  assert.equal(parseAttachments([{ url: "ftp://host/a.pdf", name: "a.pdf" }]).ok, false);
  assert.equal(parseAttachments([{ url: null, name: "a.pdf" }]).ok, false);
  assert.equal(parseAttachments([{ url: "https://host/a.pdf" }, "nope"]).ok, false);
  assert.equal(parseAttachments([null]).ok, false);
});

test("duplicate names do not overwrite each other in the job folder", () => {
  const result = parseAttachments([
    { url: "https://host/a/flyer.pdf", name: "flyer.pdf" },
    { url: "https://host/b/flyer.pdf", name: "flyer.pdf" },
    { url: "https://host/c/flyer.pdf", name: "FLYER.pdf" },
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.attachments.map((attachment) => attachment.name),
    ["flyer.pdf", "flyer-2.pdf", "FLYER-3.pdf"],
  );
});

test("the attachment list is bounded", () => {
  const tooMany = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => ({
    url: `https://host/${index}.pdf`,
    name: `${index}.pdf`,
  }));
  const result = parseAttachments(tooMany);
  assert.equal(result.ok, false);
  assert.match(result.error, /too many attachments/);

  assert.equal(parseAttachments("nope").ok, false);
  assert.equal(parseAttachments({ url: "x" }).ok, false);
});
