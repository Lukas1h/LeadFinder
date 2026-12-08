// Pure decisions for the iMessage → SMS fallback. Kept separate from the I/O
// so the two risky rules (when to switch, and whether an SMS row came from the
// expected number) have direct unit tests.

const PHONE_PREFIX = /^(?:P|E|tel):/i;
const PHONE_CHARS = /^[+\d\s().-]+$/;

function digitsOf(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function phonesInField(value) {
  if (typeof value !== "string") return [];

  const numbers = [];
  for (const raw of value.split(/[;,]/)) {
    let candidate = raw.trim();
    if (!candidate) continue;

    candidate = candidate.replace(PHONE_PREFIX, "").trim();
    if (!candidate || !PHONE_CHARS.test(candidate)) continue;

    const digits = digitsOf(candidate);
    if (digits.length >= 7 && digits.length <= 15) numbers.push(digits);
  }
  return numbers;
}

function sameNumber(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  return (
    left.length >= 10 &&
    right.length >= 10 &&
    left.slice(-10) === right.slice(-10)
  );
}

/**
 * Decide what to do after part 1 went to the iMessage account.
 *
 * - osascript refused part 1                    → switch-sms
 * - a matching iMessage row has error != 0     → switch-sms
 * - delivered / still pending / no row (20 s)  → continue-imessage
 *
 * @param {{ refused?: boolean, row?: object|null, rows?: object[] }} input
 * @returns {"switch-sms"|"continue-imessage"}
 */
export function decidePartOneMode({ refused = false, row = null, rows = [] } = {}) {
  if (refused) return "switch-sms";

  const candidates =
    Array.isArray(rows) && rows.length > 0 ? rows : row ? [row] : [];

  for (const candidate of candidates) {
    const code = Number(candidate?.error ?? 0);
    if (Number.isFinite(code) && code !== 0) return "switch-sms";
  }

  return "continue-imessage";
}

/**
 * Verify the SMS row was sent from the line's own number. The expected digits
 * must appear in `message.account` and/or `message.destination_caller_id`.
 * chat.db prefixes accounts with P:/E: and destination_caller_id is usually
 * the iPhone's E.164 number.
 *
 * @param {{ expectedPhone?: string, account?: string|null,
 *   destinationCallerId?: string|null }} input
 * @returns {{ ok: boolean, reason: "verified"|"wrong-number"|"unverified",
 *   numbers: string[] }}
 */
export function checkSmsSender({
  expectedPhone,
  account,
  destinationCallerId,
} = {}) {
  const expected = digitsOf(expectedPhone);
  if (expected.length < 7 || expected.length > 15) {
    return { ok: false, reason: "unverified", numbers: [] };
  }

  const numbers = [
    ...phonesInField(account),
    ...phonesInField(destinationCallerId),
  ];

  if (numbers.some((number) => sameNumber(number, expected))) {
    return { ok: true, reason: "verified", numbers };
  }

  return {
    ok: false,
    reason: numbers.length > 0 ? "wrong-number" : "unverified",
    numbers,
  };
}

/** Case-insensitive chat.db service comparison ("iMessage" / "SMS" / "RCS"). */
export function isServiceRow(row, service) {
  const actual = String(row?.service ?? "").trim().toLowerCase();
  const wanted = String(service ?? "").trim().toLowerCase();
  // The fallback asks for "sms", but Messages can upgrade that send to RCS.
  // A delivered RCS row (error 0) is the same message leaving on the same
  // phone account, so it has to confirm the fallback too — otherwise every
  // RCS-capable recipient looks like a failed send and pauses the line.
  if (wanted === "sms") return actual === "sms" || actual === "rcs";
  return actual === wanted;
}
