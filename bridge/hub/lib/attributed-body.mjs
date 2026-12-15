// Copy of bridge/imessage/lib/attributed-body.mjs (kept in sync; the hub
// carries its own copy so it stays dependency-free).
//
// Decode the message body out of chat.db's `attributedBody` blob.
//
// On macOS 13+ the plain `message.text` column is often NULL and the body only
// exists in an NSAttributedString serialized as a typedstream
// (NSKeyedArchiver / NSArchiver) blob. The serialized bytes contain the class
// name "NSString" followed (a few bytes later) by the typedstream "new string"
// marker 0x2B ('+') and a length-prefixed UTF-8 payload:
//
//   ... NSString \x01 \x94 \x84 \x01 + <length> <utf8 bytes> ...
//
// length is one byte (< 0x80), or 0x81 + uint16 LE, or 0x82 + uint32 LE.
//
// We search for the first "NSString" class name, then scan a short distance
// for the 0x2B marker. Searching a bounded distance (rather than anywhere in
// the blob) means a message whose own text contains "NSString ... +" cannot
// confuse the decoder.

import { TextDecoder } from "node:util";

const NSSTRING = Buffer.from("NSString", "utf8");
const PLUS_MARKER = 0x2b;
const MARKER_SCAN_BYTES = 32;

const utf8 = new TextDecoder("utf-8", { fatal: true });

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === "string") {
    const hex = input.trim().replace(/^0x/i, "");
    if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
    return Buffer.from(hex, "hex");
  }
  return null;
}

function decodeUtf8Strict(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

function readLengthPrefixedString(buf, offset) {
  if (offset < 0 || offset >= buf.length) return null;

  let length;
  let payloadOffset;
  const first = buf[offset];

  if (first < 0x80) {
    length = first;
    payloadOffset = offset + 1;
  } else if (first === 0x81) {
    if (offset + 3 > buf.length) return null;
    length = buf.readUInt16LE(offset + 1);
    payloadOffset = offset + 3;
  } else if (first === 0x82) {
    if (offset + 5 > buf.length) return null;
    length = buf.readUInt32LE(offset + 1);
    payloadOffset = offset + 5;
  } else {
    return null;
  }

  if (payloadOffset + length > buf.length) return null;

  return decodeUtf8Strict(buf.subarray(payloadOffset, payloadOffset + length));
}

/**
 * @param {Buffer|Uint8Array|string|null|undefined} input raw blob or hex string
 * @returns {string|null} decoded body, or null when it cannot be decoded
 */
export function decodeAttributedBody(input) {
  const buf = toBuffer(input);
  if (!buf || buf.length === 0) return null;

  const marker = buf.indexOf(NSSTRING);
  if (marker === -1) return null;

  const scanStart = marker + NSSTRING.length;
  const scanEnd = Math.min(buf.length, scanStart + MARKER_SCAN_BYTES);

  let emptyCandidate = null;
  for (let i = scanStart; i < scanEnd; i += 1) {
    if (buf[i] !== PLUS_MARKER) continue;
    const value = readLengthPrefixedString(buf, i + 1);
    if (value === null) continue;
    // Prefer a non-empty decode; a stray 0x00-length candidate is only used
    // if there is nothing better (a genuinely empty message).
    if (value.length > 0) return value;
    emptyCandidate = value;
  }

  return emptyCandidate;
}
