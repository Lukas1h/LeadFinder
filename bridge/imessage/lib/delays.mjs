// Server-provided pauses between the parts of one text job.
//
// A multi-message template goes out as several separate texts. The server
// knows how long a person would take to type each part and sends `job.delays`,
// one value per part. A malformed array is ignored as a whole: the bridge
// falls back to its random 2–4 s pause rather than guessing part by part.
//
// The first delay is 0 on the server (part 1 goes out at once) and is never
// waited on here; `delays[i]` is the pause before part i.

export const MAX_PART_DELAY_MS = 15_000;

/**
 * Validate `job.delays` from the server.
 *
 * @param {unknown} delays
 * @param {number} partsLength
 * @returns {number[]|null} the delays (a copy), or null when they are invalid
 *   and the bridge should use its own pause.
 */
export function parseDelays(delays, partsLength) {
  if (!Array.isArray(delays)) return null;
  if (!Number.isInteger(partsLength) || partsLength < 1) return null;
  if (delays.length !== partsLength) return null;

  const parsed = [];
  for (const value of delays) {
    if (!Number.isInteger(value) || value < 0 || value > MAX_PART_DELAY_MS) {
      return null;
    }
    parsed.push(value);
  }
  return parsed;
}
