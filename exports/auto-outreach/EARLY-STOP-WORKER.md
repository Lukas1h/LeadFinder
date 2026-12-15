# Worker spec: early stop for automated cold outreach

Repo: /Users/lukashahn/Developer/LeadFinder (Next.js 16 — read AGENTS.md; TypeScript, drizzle, Neon).

HARD LIMITS: no git commits/pushes, no DB writes (reads via scripts are fine), never send
SMS/email, never use any LeadFinder MCP tool, never run `npm run db:push`. Don't touch
files not listed below. Don't touch UI layout/styling (React JSX layout, Tailwind, SwiftUI views).

## Goal
A line's automated cold texts stop for the rest of the day when replies today are far
below the market's normal rate (a bad day, or texts silently not being delivered — the
Bluetooth phones sometimes "accept" texts they never send). Next day it resumes on its own,
but if yesterday was bad it is stricter ("probe day") so a second bad day is caught after
~10–15 texts instead of ~40.

Data facts (measured 2026-12-15): median reply arrives 9.5 min after the text, 25% within
2.8 min, 75% within 43 min, ~90% within 3 h, essentially all within 12 h. Normal cold reply
rate 12–25%/day. Sacramento 2026-12-14 got 2 replies from 50; 2026-12-15 got 0 from 25.

Schema (already pushed, in src/db/schema.ts `imessageLines`): `heldUntil`, `heldReason`,
`healthOverrideUntil` (all nullable).

## 1. `src/lib/autoOutreach/health.ts` — pure, no DB imports

```ts
export interface DaySend { sentAt: Date; respondedAt: Date | null; declined: boolean }
export interface HealthInput {
  today: DaySend[];          // this line's auto_cold texts sent since local midnight
  baselineRate: number;      // the market's usual reply rate (0..1), already clamped
  probe: boolean;            // previous sending day was bad → stricter
  now: Date;
}
export interface HealthResult {
  hold: boolean;
  kind: "low_replies" | "declines" | null;
  observed: number; expected: number; pValue: number | null;
  reason: string | null;     // human text, e.g. "2 replies from 38 texts today (about 6 expected)"
}
export function replyLatencyCdf(minutes: number): number   // piecewise-linear through
   // (0,0) (2.8,0.25) (9.5,0.5) (43,0.75) (180,0.9) (720,1), 1 beyond
export function poissonCdf(k: number, lambda: number): number
export function evaluateHealth(input: HealthInput): HealthResult
export function isBadDay(sends: DaySend[], baselineRate: number, asOf: Date): boolean
```
Rules:
- expected = Σ over today's sends of baselineRate × replyLatencyCdf(minutes since sentAt).
  observed = sends with respondedAt ≤ now.
- low_replies: hold when expected ≥ MIN_EXPECTED (2.0) and poissonCdf(observed, expected) < α,
  α = 0.05 normally, 0.15 on a probe day.
- declines: hold when declines ≥ 5 and declines ≥ 0.12 × today.length and declines > (observed − declines).
- isBadDay: ≥ 20 sends and (replies by asOf)/sends < 0.5 × baselineRate.
- Export the constants. Reason strings are plain English, no jargon.

Tests: `src/lib/autoOutreach/health.test.mts` in the style of existing `*.test.mts` files in
the repo (find one with `ls src/lib/**/*.test.mts scripts/*.test.mts` and copy how they run,
e.g. `node --test` / tsx). Cover: normal day no hold, 0 from 25 holds, probe vs normal α,
too-little-evidence no hold, declines trigger, CDF endpoints.

## 2. `src/lib/autoOutreach/healthDb.ts` — DB side
- `getBaselineRate(marketKey, now)`: reply rate of the market's cold initial_outreach SMS
  sends (`message_sends`, type 'initial_outreach', channel 'sms', responded_at) from the last
  60 days, only texts ≥ 12 h old and sent before local today. Place a send in a market the
  same way `src/lib/marketPerformance.ts` does (reuse/export its query/helpers rather than
  copy — `agentMarkets`, listing city). Fewer than 60 texts → 0.15. Clamp to [0.08, 0.35].
  Cache in a module-level Map for 30 min per market.
- `getLineDaySends(line, from, to)`: auto_cold `imessage_outbox` rows with status 'sent' for
  the line in [from,to), joined to `message_sends` (outbox.message_send_id) for responded_at;
  declined = message_sends.result = 'declined' OR the agent's relationship_status = 'declined'
  with responded_at set.
- `checkLineHealth(line, now)`: skip (return null) when `healthOverrideUntil > now`. today =
  sends since `startOfLocalDay`; probe = isBadDay(previous local day that had ≥1 send, within
  the last 7 days; evaluated as of that day's end + 12 h or now, whichever is earlier) OR
  that day the line was held (you can't know that from DB history, so just isBadDay).
  If evaluateHealth says hold: update the line `heldUntil` = the next day's window start
  (pacing.ts — export `nextDayWindowStart`), `heldReason` = result.reason; send ONE push via
  `src/lib/push.ts` with a new PushKind `"outreach-held"` added to the union and to
  LIVE_PUSH_KINDS (title "{Market label} texting stopped for today", body = reason +
  " Open Leads to keep sending.", url "/?market={key}"). Return the result.
- `resumeHeldLine(lineId)`: heldUntil=null, heldReason=null, healthOverrideUntil = end of the
  line's local day (start of next local day).

## 3. Wiring
- `pacing.ts`: add `heldUntil` to `PacingLine`; in `coldSendDue`, right after the paused
  check: if heldUntil > now → `{ due:false, reason:"cap_reached", nextAt: heldUntil }`
  (iOS decodes a fixed set of reasons, so no new reason string). Update the pacing tests if any.
- `src/app/api/bridge/v1/next/route.ts`: when `due.due` is true and before `claimNextCold`,
  `const health = await checkLineHealth(line, now); if (health?.hold) return job:null`.
  Wrap in try/catch: a health-check error must log and NOT block sending.
- `status.ts` `AutoOutreachStatus`: add `held: { reason: string; until: Date } | null`
  (set when line.heldUntil > now) and `health: { observed: number; expected: number } | null`
  (today's numbers from evaluateHealth, for display; null when no line). Keep it cheap.
- Server action next to the existing `clearPauseAction` / `setAutoSendAction` (find them):
  `resumeHeldAction(lineId)` calling resumeHeldLine + revalidate like the others.
- iPhone API: `src/app/api/app/v1/auto-outreach/` — the status JSON automatically gets the new
  fields if it serializes AutoOutreachStatus; make sure dates serialize like the existing
  ones. Add `POST /auto-outreach/keep-sending {lineId}` mirroring `resume`.
- iOS model only (no views): add optional `held: Held?` (`reason: String`, `until: Date`) and
  `health: Health?` (`observed: Int`, `expected: Double`) to the Swift `AutoOutreachStatus`
  model, and a `keepSending()` method on `AutoOutreachStore` mirroring how resume/clear-pause
  is called. Find them with grep in ios/LeadFinder.

## 4. Backtest script `scripts/early-stop-backtest.mts` (read-only)
For every line and every local day with auto_cold sends (and also, separately, for manual
cold days: initial_outreach SMS sends per market per local day in the last 45 days), replay
the day: before each text, run evaluateHealth with only the information available at that
moment (respondedAt ≤ that moment), the market baseline, and probe from the previous day.
Print per day: sent, replies, rate, whether/when it would have held (after N texts), texts
saved, replies those saved texts actually got (the cost). Write the table to
`exports/auto-outreach/early-stop-backtest.md` too. Run it and include the table in your
final reply.

## Done = 
`npx tsc --noEmit` clean for touched files, the tests pass, the backtest ran. Final reply:
list of files changed, test output, backtest table, anything you were unsure about.
