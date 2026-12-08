// chat.db dates are seconds since 2001-01-01 on old macOS and nanoseconds
// since 2001-01-01 on modern macOS. Values above 1e12 are nanoseconds.

export const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
export const APPLE_EPOCH_ISO = new Date(APPLE_EPOCH_MS).toISOString();

const NANOSECOND_THRESHOLD = 1e12;

export function appleDateToMs(value) {
  if (value === null || value === undefined || value === "" || value === 0) {
    return null;
  }

  let numeric;
  if (typeof value === "bigint") numeric = Number(value);
  else numeric = Number(value);

  if (!Number.isFinite(numeric) || numeric < 0) return null;

  // The threshold check mirrors chat.db: > 1e12 means nanoseconds.
  const ms =
    numeric > NANOSECOND_THRESHOLD
      ? APPLE_EPOCH_MS + numeric / 1e6
      : APPLE_EPOCH_MS + numeric * 1000;

  return Number.isFinite(ms) ? ms : null;
}

export function appleDateToIso(value) {
  const ms = appleDateToMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}
