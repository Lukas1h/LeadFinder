import test from "node:test";
import assert from "node:assert/strict";

import { decodeAttributedBody } from "../lib/attributed-body.mjs";

function encodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);

  if (length <= 0xffff) {
    const buffer = Buffer.alloc(3);
    buffer[0] = 0x81;
    buffer.writeUInt16LE(length, 1);
    return buffer;
  }

  const buffer = Buffer.alloc(5);
  buffer[0] = 0x82;
  buffer.writeUInt32LE(length, 1);
  return buffer;
}

// Handmade typedstream that mirrors the real macOS layout:
// NSArchiver header, class names, then NSString + 0x2B + length + UTF-8.
function typedstream(body) {
  const bytes = Buffer.from(body, "utf8");
  const prefix = Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from("streamtyped", "latin1"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString", "latin1"),
    Buffer.from([0x00, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSObject", "latin1"),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x0f]),
    Buffer.from("NSMutableString", "latin1"),
    Buffer.from([0x01, 0x84, 0x84, 0x08]),
    Buffer.from("NSString", "latin1"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
  ]);

  return Buffer.concat([
    prefix,
    encodeLength(bytes.length),
    bytes,
    Buffer.from([0x86, 0x84, 0x00]),
  ]);
}

test("decodes a short ASCII body", () => {
  assert.equal(decodeAttributedBody(typedstream("Hello world")), "Hello world");
});

test("decodes multi-byte UTF-8 and emoji", () => {
  const body = "Hi 👋🏽 — meet at 4?";
  assert.equal(decodeAttributedBody(typedstream(body)), body);
});

test("decodes a 0x81 two-byte length", () => {
  const body = "a".repeat(300);
  assert.equal(decodeAttributedBody(typedstream(body)), body);
});

test("decodes a 0x82 four-byte length", () => {
  const body = "b".repeat(70_000);
  assert.equal(decodeAttributedBody(typedstream(body)), body);
});

test("ignores the marker bytes appearing inside the message text", () => {
  const body = "Ask about NSString and the + sign before 5pm";
  assert.equal(decodeAttributedBody(typedstream(body)), body);
});

test("returns an empty string for an empty message", () => {
  assert.equal(decodeAttributedBody(typedstream("")), "");
});

test("accepts a hex string (as read from chat.db)", () => {
  const blob = typedstream("from hex");
  assert.equal(decodeAttributedBody(blob.toString("hex")), "from hex");
  assert.equal(decodeAttributedBody(`0x${blob.toString("hex")}`), "from hex");
});

test("returns null when the NSString marker is absent", () => {
  const blob = Buffer.from(typedstream("text"));
  const marker = blob.indexOf(Buffer.from("NSString", "latin1"));
  blob.fill(0x58, marker, marker + 8); // "XXXXXXXX"
  assert.equal(decodeAttributedBody(blob), null);
});

test("returns null when the payload is truncated", () => {
  const blob = typedstream("truncated body");
  assert.equal(decodeAttributedBody(blob.subarray(0, blob.length - 7)), null);
});

test("returns null for empty or invalid input", () => {
  assert.equal(decodeAttributedBody(null), null);
  assert.equal(decodeAttributedBody(undefined), null);
  assert.equal(decodeAttributedBody(Buffer.alloc(0)), null);
  assert.equal(decodeAttributedBody("not-hex"), null);
  assert.equal(decodeAttributedBody("abc"), null); // odd length
});
