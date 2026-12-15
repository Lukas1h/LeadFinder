import { db } from "@/db";
import { bridgeEvents } from "@/db/schema";

/**
 * Server-side recording and derivation for bridge_events (the hardware/text
 * check history shown in the activity feed). Every writer is idempotent on
 * dedupe_key, so heartbeats can be replayed or retried safely.
 */

export type NewBridgeEvent = typeof bridgeEvents.$inferInsert;

export async function recordBridgeEvents(rows: NewBridgeEvent[]): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(bridgeEvents)
    .values(rows)
    .onConflictDoNothing({ target: bridgeEvents.dedupeKey });
}

const TEN_MINUTES_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

/**
 * Parses a timestamp the bridge reported. `raw` is kept for dedupe keys so
 * the same event always keys the same way even if the string's formatting
 * differs from Date#toISOString().
 */
function parseTime(value: unknown): { date: Date; raw: string; ms: number } | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? { date: value, raw: value.toISOString(), ms } : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    const ms = date.getTime();
    return Number.isFinite(ms) ? { date, raw: date.toISOString(), ms } : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return { date: new Date(ms), raw: value, ms };
}

/** "8s", "3m 10s", "1h 5m" — the short duration the activity titles use. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  return `${secs}s`;
}

interface BluetoothEvent {
  at: Date;
  rawAt: string;
  ms: number;
  connected: boolean;
  error: string | null;
}

function parseBluetoothEvents(value: unknown): BluetoothEvent[] {
  if (!Array.isArray(value)) return [];
  const events: BluetoothEvent[] = [];
  for (const raw of value) {
    const row = asRecord(raw);
    if (!row || typeof row.connected !== "boolean") continue;
    const at = parseTime(row.at);
    if (!at) continue;
    events.push({
      at: at.date,
      rawAt: at.raw,
      ms: at.ms,
      connected: row.connected,
      error: typeof row.error === "string" ? row.error : null,
    });
  }
  return events;
}

/**
 * The bridge events a heartbeat implies. Only changes since the previous
 * heartbeat (or the last 24 h on a line's first report) are emitted, so a
 * healthy line's heartbeat writes nothing. Pure so the rules can be tested
 * without the DB.
 */
export function heartbeatBridgeEvents(
  line: { id: string; label: string | null; phone: string },
  prevSeenAt: Date | null,
  info: unknown,
  now: Date
): NewBridgeEvent[] {
  const area = line.phone.replace(/^\+1/, "").slice(0, 3);
  const name = line.label ?? `${area} line`;
  const cutoffMs = prevSeenAt ? prevSeenAt.getTime() - TEN_MINUTES_MS : now.getTime() - DAY_MS;
  const nowMs = now.getTime();
  const infoRecord = asRecord(info);
  const bluetooth = asRecord(infoRecord?.bluetooth);
  if (!bluetooth) return [];

  const rows: NewBridgeEvent[] = [];
  const events = parseBluetoothEvents(bluetooth.events);

  for (let i = 0; i < events.length; i++) {
    const drop = events[i];
    if (drop.connected) continue;
    let reconnect: BluetoothEvent | null = null;
    for (let j = i + 1; j < events.length; j++) {
      if (events[j].connected) {
        reconnect = events[j];
        break;
      }
    }
    if (!reconnect) continue;
    const durationMs = reconnect.ms - drop.ms;
    if (durationMs < 0) continue;
    // Keyed by the reconnect time: a drop only counts once the phone is back.
    if (reconnect.ms < cutoffMs) continue;
    const durationSec = Math.max(0, Math.round(durationMs / 1000));
    rows.push({
      kind: "bt_drop",
      severity: durationMs >= 60_000 ? "warn" : "info",
      at: drop.at,
      lineId: line.id,
      title: `${name}: Bluetooth dropped for ${formatDuration(durationSec)}`,
      detail: drop.error,
      data: { durationSec, reconnectedAt: reconnect.rawAt, error: drop.error },
      dedupeKey: `bt_drop:${line.id}:${drop.rawAt}`,
    });
  }

  if (bluetooth.connected === false) {
    const sinceRaw = bluetooth.lastDisconnectAt ?? bluetooth.bridgeStartedAt;
    const since = parseTime(sinceRaw);
    if (since) {
      const ageMs = nowMs - since.ms;
      const dayAgoMs = nowMs - DAY_MS;
      // Emitted regardless of the heartbeat cutoff (dedupe absorbs repeats),
      // but never for a stale disconnect older than a day.
      if (ageMs >= 2 * 60 * 1000 && since.ms >= dayAgoMs) {
        rows.push({
          kind: "bt_down",
          severity: "warn",
          at: since.date,
          lineId: line.id,
          title: `${name}: phone off Bluetooth`,
          detail: typeof bluetooth.lastDisconnectError === "string" ? bluetooth.lastDisconnectError : null,
          dedupeKey: `bt_down:${line.id}:${since.raw}`,
        });
      }
    }
  }

  const started = parseTime(bluetooth.bridgeStartedAt);
  if (started && started.ms >= cutoffMs) {
    rows.push({
      kind: "bridge_started",
      severity: "info",
      at: started.date,
      lineId: line.id,
      title: `${name}: bridge started`,
      dedupeKey: `bridge_started:${line.id}:${started.raw}`,
    });
  }

  return rows;
}
