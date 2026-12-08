// Logging helpers. Every line is one event with an ISO timestamp.
// Hard rule for this bridge: never log a full phone number or message body.
// The logger sanitizes every line as a last-resort backstop.

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /\+?\d[\d\s().-]{5,}\d/g;

export function oneLine(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Mask a phone/handle down to its last four digits. Emails become `***`. */
export function maskHandle(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "(none)";
  const digits = raw.replace(/\D/g, "");
  // Only treat it as a phone when the value is made of phone-ish characters.
  if (digits.length >= 4 && /^[+\d\s().-]+$/.test(raw)) {
    return `***${digits.slice(-4)}`;
  }
  return "***";
}

/**
 * Make an arbitrary string safe for logs / error columns:
 * emails and phone numbers masked, whitespace collapsed, length capped.
 */
export function sanitizeMessage(value, maxLength = 500) {
  let text = oneLine(value);
  text = text.replace(EMAIL_RE, "***@***");
  text = text.replace(PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 7) return match;
    return `***${digits.slice(-4)}`;
  });
  if (maxLength > 0 && text.length > maxLength) {
    text = `${text.slice(0, maxLength - 1)}…`;
  }
  return text;
}

export function createLogger({ stream = process.stdout, now = () => new Date() } = {}) {
  function write(level, message) {
    const safe = sanitizeMessage(message, 1200);
    stream.write(`${now().toISOString()} ${level} ${safe}\n`);
  }

  return {
    info: (message) => write("INFO", message),
    warn: (message) => write("WARN", message),
    error: (message) => write("ERROR", message),
  };
}
