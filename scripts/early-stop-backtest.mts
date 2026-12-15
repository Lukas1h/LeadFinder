/**
 * Read-only backtest for the early-stop health check (lib/autoOutreach/health.ts).
 *
 * Replays every local day with auto_cold sends (per line) and, separately,
 * every market/local day with cold initial_outreach SMS sends in the last 45
 * days (manual cold days). Before each text it runs evaluateHealth with only
 * the information available at that moment (respondedAt <= that moment), the
 * market's baseline as of then, and probe from the previous sending day.
 *
 *   npx tsx --env-file=.env.local scripts/early-stop-backtest.mts
 *
 * Also writes exports/auto-outreach/early-stop-backtest.md. Changes nothing.
 */

import { writeFile } from "node:fs/promises";
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { db } = await import("@/db");
const { sql } = await import("drizzle-orm");
const { evaluateHealth, isBadDay } = await import("@/lib/autoOutreach/health");
const { baselineRateFromSends } = await import("@/lib/autoOutreach/healthDb");
const { addLocalDays, localParts, startOfLocalDay } = await import("@/lib/autoOutreach/pacing");
const { loadColdSmsSends } = await import("@/lib/marketPerformance");
const { loadMarketDefs } = await import("@/lib/marketsData");
const { MarketIndex } = await import("@/lib/markets");

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PROBE_LOOKBACK_DAYS = 7;
const MANUAL_DAYS = 45;

const mk = new MarketIndex(await loadMarketDefs());
const now = new Date();
const nowMs = now.getTime();

type DaySend = { sentAt: Date; respondedAt: Date | null; declined: boolean };

interface DayRow {
  scope: string;
  market: string;
  day: string; // YYYY-MM-DD local
  timeZone: string;
  sent: number;
  replies: number;
  rate: number;
  probeAtEnd: boolean;
  holdAfter: number | null;
  holdAt: string | null;
  holdKind: string | null;
  saved: number;
  savedReplies: number;
}

function localDateKey(date: Date, timeZone: string): string {
  return localParts(date, timeZone).dateKey;
}

function localClock(date: Date, timeZone: string): string {
  const { minuteOfDay } = localParts(date, timeZone);
  return `${String(Math.floor(minuteOfDay / 60)).padStart(2, "0")}:${String(minuteOfDay % 60).padStart(2, "0")}`;
}

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

function findPreviousDay(
  days: Map<string, DaySend[]>,
  dayKey: string,
  timeZone: string
): { sends: DaySend[]; dayEndMs: number } | null {
  const priorKeys = [...days.keys()].filter((key) => key < dayKey).sort();
  for (let i = priorKeys.length - 1; i >= 0; i--) {
    const key = priorKeys[i];
    const diff = dayDiff(key, dayKey);
    if (diff > PROBE_LOOKBACK_DAYS) break;
    if (diff < 1) continue;
    const sends = days.get(key)!;
    if (sends.length === 0) continue;
    const dayStart = startOfLocalDay(sends[0].sentAt, timeZone);
    const dayEnd = addLocalDays(dayStart, 1, timeZone);
    return { sends, dayEndMs: dayEnd.getTime() };
  }
  return null;
}

function replayDay(
  sendsInput: DaySend[],
  timeZone: string,
  previous: { sends: DaySend[]; dayEndMs: number } | null,
  baselineAt: (moment: Date) => number
): {
  probeAtEnd: boolean;
  holdAfter: number | null;
  holdAt: string | null;
  holdKind: string | null;
  saved: number;
  savedReplies: number;
} {
  const sends = [...sendsInput].sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
  const total = sends.length;

  // Probe on the final check of the day (for the table's Probe column): as of
  // the previous day's end + 12 h or the day's last send, whichever is earlier.
  const lastMoment = total > 0 ? sends[total - 1].sentAt.getTime() : nowMs;
  const probeAtEnd = previous
    ? isBadDay(
        previous.sends,
        baselineAt(new Date(Math.min(lastMoment, previous.dayEndMs + 12 * HOUR_MS))),
        new Date(Math.min(lastMoment, previous.dayEndMs + 12 * HOUR_MS))
      )
    : false;

  let holdAfter: number | null = null;
  let holdAt: string | null = null;
  let holdKind: string | null = null;

  for (let i = 0; i < total; i++) {
    const momentMs = sends[i].sentAt.getTime();
    const moment = new Date(momentMs);
    const today = sends.slice(0, i).map((send) => ({
      sentAt: send.sentAt,
      respondedAt:
        send.respondedAt && send.respondedAt.getTime() <= momentMs ? send.respondedAt : null,
      declined:
        send.declined &&
        (send.respondedAt == null || send.respondedAt.getTime() <= momentMs),
    }));
    const baselineRate = baselineAt(moment);
    let probe = false;
    if (previous) {
      const asOfMs = Math.min(momentMs, previous.dayEndMs + 12 * HOUR_MS);
      probe = isBadDay(previous.sends, baselineRate, new Date(asOfMs));
    }
    const result = evaluateHealth({ today, baselineRate, probe, now: moment });
    if (result.hold) {
      holdAfter = i;
      holdAt = localClock(moment, timeZone);
      holdKind = result.kind;
      break;
    }
  }

  const sent = holdAfter ?? total;
  const savedSends = holdAfter != null ? sends.slice(holdAfter) : [];
  return {
    probeAtEnd,
    holdAfter,
    holdAt,
    holdKind,
    saved: total - sent,
    savedReplies: savedSends.filter((send) => send.respondedAt != null).length,
  };
}

function rowFor(
  scope: string,
  market: string,
  day: string,
  timeZone: string,
  sends: DaySend[],
  previous: { sends: DaySend[]; dayEndMs: number } | null,
  baselineAt: (moment: Date) => number
): DayRow {
  const replies = sends.filter((send) => send.respondedAt != null).length;
  const replay = replayDay(sends, timeZone, previous, baselineAt);
  return {
    scope,
    market,
    day,
    timeZone,
    sent: sends.length,
    replies,
    rate: sends.length ? replies / sends.length : 0,
    ...replay,
  };
}

// ---------------------------------------------------------------------------
// Auto cold days: one line, every local day with auto_cold sends.
// ---------------------------------------------------------------------------

const linesResult = await db.execute<{
  id: string;
  market_key: string | null;
  label: string | null;
  phone: string;
  time_zone: string;
}>(sql`
  select id, market_key, label, phone, time_zone
  from imessage_lines
  order by created_at asc
`);
const lines = linesResult.rows;

const autoResult = await db.execute<{
  line_id: string;
  sent_at: string | Date;
  responded_at: string | Date | null;
  declined: boolean;
}>(sql`
  select
    o.line_id,
    o.sent_at,
    m.responded_at,
    (m.result = 'declined' or (a.relationship_status = 'declined' and m.responded_at is not null)) as declined
  from imessage_outbox o
  left join message_sends m on m.id = o.message_send_id
  left join agents a on a.id = coalesce(m.agent_id, o.agent_id)
  where o.kind = 'auto_cold' and o.status = 'sent'
  order by o.sent_at asc
`);

const allMarketSends = await loadColdSmsSends();

const timeZoneOfMarket = (market: string): string =>
  mk.get(market)?.timeZone ?? "America/Los_Angeles";

const autoRows: DayRow[] = [];
for (const line of lines) {
  const tz = line.time_zone || "America/Los_Angeles";
  const market = line.market_key ?? "unassigned";
  const days = new Map<string, DaySend[]>();
  for (const row of autoResult.rows) {
    if (row.line_id !== line.id) continue;
    const sentAt = new Date(row.sent_at);
    const dayKey = localDateKey(sentAt, tz);
    const list = days.get(dayKey) ?? [];
    list.push({
      sentAt,
      respondedAt: row.responded_at ? new Date(row.responded_at) : null,
      declined: Boolean(row.declined),
    });
    days.set(dayKey, list);
  }
  const marketTz = timeZoneOfMarket(market);
  const baselineAt = (moment: Date) =>
    baselineRateFromSends(allMarketSends, market, moment, marketTz);
  const scope = `${mk.label(line.market_key) || line.label || line.phone} (line ${line.phone})`;

  const dayKeys = [...days.keys()].sort();
  for (const dayKey of dayKeys) {
    const sends = days.get(dayKey)!;
    const previous = findPreviousDay(days, dayKey, tz);
    autoRows.push(rowFor(scope, market, dayKey, tz, sends, previous, baselineAt));
  }
}

// ---------------------------------------------------------------------------
// Manual cold days: initial_outreach SMS sends per market per local day, last 45 days.
// ---------------------------------------------------------------------------

const marketDays = new Map<string, Map<string, DaySend[]>>();
for (const send of allMarketSends) {
  const tz = timeZoneOfMarket(send.market);
  const dayKey = localDateKey(new Date(send.sentAt), tz);
  let days = marketDays.get(send.market);
  if (!days) {
    days = new Map();
    marketDays.set(send.market, days);
  }
  const list = days.get(dayKey) ?? [];
  list.push({
    sentAt: new Date(send.sentAt),
    respondedAt: send.respondedAt != null ? new Date(send.respondedAt) : null,
    declined: false,
  });
  days.set(dayKey, list);
}

const manualRows: DayRow[] = [];
for (const [market, days] of marketDays) {
  const tz = timeZoneOfMarket(market);
  const cutoffKey = localDateKey(new Date(nowMs - MANUAL_DAYS * DAY_MS), tz);
  const todayKey = localDateKey(now, tz);
  const baselineAt = (moment: Date) =>
    baselineRateFromSends(allMarketSends, market, moment, tz);
  const scope = mk.label(market) || market;

  for (const dayKey of [...days.keys()].sort()) {
    if (dayKey < cutoffKey || dayKey > todayKey) continue;
    const sends = days.get(dayKey)!;
    const previous = findPreviousDay(days, dayKey, tz);
    manualRows.push(rowFor(scope, market, dayKey, tz, sends, previous, baselineAt));
  }
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const pct = (rate: number) => `${(rate * 100).toFixed(1)}%`;
const heldText = (row: DayRow) =>
  row.holdAfter == null
    ? "—"
    : `after ${row.holdAfter}${row.holdAt ? ` (${row.holdAt})` : ""}${row.holdKind === "declines" ? " declines" : ""}`;

function table(rows: DayRow[]): string[] {
  const lines: string[] = [];
  lines.push("| Scope | Day | Probe | Sent | Replies | Rate | Held | Saved | Replies lost |");
  lines.push("|---|---|:---:|---:|---:|---:|---|---:|---:|");
  for (const row of rows) {
    lines.push(
      `| ${row.scope} | ${row.day} | ${row.probeAtEnd ? "yes" : "no"} | ${row.sent} | ${row.replies} | ${pct(row.rate)} | ${heldText(row)} | ${row.saved} | ${row.savedReplies} |`
    );
  }
  return lines;
}

function totals(rows: DayRow[]) {
  const days = rows.length;
  const heldDays = rows.filter((r) => r.holdAfter != null).length;
  const sent = rows.reduce((s, r) => s + r.sent, 0);
  const saved = rows.reduce((s, r) => s + r.saved, 0);
  const savedReplies = rows.reduce((s, r) => s + r.savedReplies, 0);
  return { days, heldDays, sent, saved, savedReplies };
}

const autoTotals = totals(autoRows);
const manualTotals = totals(manualRows);

const md: string[] = [];
md.push("# Early-stop backtest");
md.push("");
md.push(`Generated ${now.toISOString()} (read-only replay; no DB writes).`);
md.push("");
md.push(
  "Before each text, evaluateHealth runs with only prior sends/replies available at that moment, the market baseline as of then (60-day settled cold SMS rate, clamped 0.08–0.35), and probe from the previous sending day within 7 days. Saved = texts after the hold point; replies lost = those saved texts that actually got a reply."
);
md.push("");
md.push("## Auto cold days (per line)");
md.push("");
md.push(
  `Days: ${autoTotals.days} · would hold on ${autoTotals.heldDays} · texts sent ${autoTotals.sent} · texts saved ${autoTotals.saved} · replies lost ${autoTotals.savedReplies}`
);
md.push("");
md.push(...table(autoRows));
md.push("");
md.push(`## Manual cold days (initial_outreach SMS per market, last ${MANUAL_DAYS} days)`);
md.push("");
md.push(
  `Days: ${manualTotals.days} · would hold on ${manualTotals.heldDays} · texts sent ${manualTotals.sent} · texts saved ${manualTotals.saved} · replies lost ${manualTotals.savedReplies}`
);
md.push("");
md.push(...table(manualRows));
md.push("");

await writeFile("exports/auto-outreach/early-stop-backtest.md", md.join("\n"), "utf8");

console.log("\n=== AUTO COLD DAYS (per line) ===");
console.log(
  `Days: ${autoTotals.days} · would hold on ${autoTotals.heldDays} · texts sent ${autoTotals.sent} · texts saved ${autoTotals.saved} · replies lost ${autoTotals.savedReplies}`
);
console.log(table(autoRows).join("\n"));
console.log("\n=== MANUAL COLD DAYS (initial_outreach SMS per market, last 45 days) ===");
console.log(
  `Days: ${manualTotals.days} · would hold on ${manualTotals.heldDays} · texts sent ${manualTotals.sent} · texts saved ${manualTotals.saved} · replies lost ${manualTotals.savedReplies}`
);
console.log(table(manualRows).join("\n"));
console.log("\nWrote exports/auto-outreach/early-stop-backtest.md");
