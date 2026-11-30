// Backfill agents' phone line type (mobile or not) via Twilio Lookup, $0.008
// each (lib/phoneLineType.ts). Dry run by default: prints how many are due and
// what it would cost.
//
//   npx tsx scripts/check-phone-lines.mts                  # due with a listing in the last 30 days
//   npx tsx scripts/check-phone-lines.mts --any            # every never-contacted cold agent
//   npx tsx scripts/check-phone-lines.mts --limit 100 --write
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { checkLines, dueForLineCheck, lineLookupConfigured } = await import("../src/lib/phoneLineType");

const args = process.argv.slice(2);
const write = args.includes("--write");
const anyListing = args.includes("--any");
const limitAt = args.indexOf("--limit");
const limit = limitAt >= 0 ? Number(args[limitAt + 1]) : 100_000;

const due = await dueForLineCheck(limit, { anyListing });
console.log(`${due.length} agents due — about $${(due.length * 0.008).toFixed(2)}`);
if (!write) {
  console.log("Dry run. Add --write to look them up.");
  process.exit(0);
}
if (!lineLookupConfigured()) {
  console.error("TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET missing from .env.local");
  process.exit(1);
}
const summary = await checkLines(due, (line) => console.log(line));
console.log(summary);
process.exit(0);
