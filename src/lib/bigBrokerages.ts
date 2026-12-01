/**
 * The national / big-brand brokerages.
 *
 * These are the brands the "Free flyers with booking" follow-up feed skips
 * (Lukas, 2026-11-30), because big brokerages give their agents marketing and
 * print materials already, so a free-flyers offer lands flat.
 *
 * Pure string matching, so it's safe on the client. Real broker_name values
 * look like "RE/MAX Integrity", "Keller Williams Realty Eugene and Springfield",
 * "Knipe Realty ERA Powered", "Cascade Hasson Sotheby's International Realty".
 */

/** Display names, for docs and UI. */
export const BIG_BROKERAGES: readonly string[] = [
  "RE/MAX",
  "Keller Williams",
  "Coldwell Banker",
  "Berkshire Hathaway HomeServices",
  "Windermere",
  "Century 21",
  "Better Homes and Gardens Real Estate",
  "ERA",
  "Compass",
  "Redfin",
  "Sotheby's International Realty",
  "John L. Scott",
];

/** Lowercase, drop apostrophes and periods, and turn slashes/dashes/& into spaces. */
function normalize(name: string): string {
  return name
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/&/g, " and ")
    .replace(/[./\\,\-–—_()|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PATTERNS: readonly RegExp[] = [
  /\bre ?max\b/, // RE/MAX, Re/Max, Remax
  /\bkeller\s+williams\b/,
  /\bkw\b/, // Keller Williams shorthand
  /\bcoldwell\s+banker\b/,
  /\bberkshire\s+hathaway\b/,
  /\bwindermere\b/,
  /\bcentury\s+(21|twenty one)\b/,
  /\bbetter\s+homes\s+(and\s+)?gardens\b/,
  /\bbhgre\b/,
  /\bera\b/, // word only: not Riviera, Camera or Generation
  /\bcompass\b/,
  /\bredfin\b/,
  /\bsotheby/, // Sotheby's, Sothebys, Cascade Hasson Sotheby's
  /\bjohn\s+(l\s+)?scott\b/, // John L. Scott, John L Scott, John Scott
  /\bjls\b/, // John L. Scott shorthand
];

/** True when the brokerage name belongs to a national / big brand. */
export function isBigBrokerage(name: string | null | undefined): boolean {
  if (!name) return false;
  const n = normalize(name);
  if (!n) return false;
  return PATTERNS.some((re) => re.test(n));
}
