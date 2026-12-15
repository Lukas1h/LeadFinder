// Tests for src/lib/bridgeEvents.ts (heartbeat-derived bridge events). Run: npx tsx scripts/bridge-events.test.mts
import assert from "node:assert/strict";
import { formatDuration, heartbeatBridgeEvents } from "../src/lib/bridgeEvents";

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const now = new Date("2026-12-14T12:00:00.000Z");
const line = { id: "line-1", label: null as string | null, phone: "+19168204640" };

t("brief bt_drop: fallback line name, info, detail/data, dedupe key, lineId", () => {
  const rows = heartbeatBridgeEvents(
    line,
    new Date("2026-12-14T11:58:00.000Z"),
    {
      bluetooth: {
        connected: true,
        bridgeStartedAt: "2026-12-14T10:00:00.000Z",
        events: [
          { at: "2026-12-14T11:59:00.000Z", connected: false, error: "link key mismatch" },
          { at: "2026-12-14T11:59:08.000Z", connected: true },
        ],
      },
    },
    now,
  );
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.kind, "bt_drop");
  assert.equal(row.severity, "info");
  assert.equal(row.at?.toISOString(), "2026-12-14T11:59:00.000Z");
  assert.equal(row.lineId, "line-1");
  assert.equal(row.title, "916 line: Bluetooth dropped for 8s");
  assert.equal(row.detail, "link key mismatch");
  assert.deepEqual(row.data, {
    durationSec: 8,
    reconnectedAt: "2026-12-14T11:59:08.000Z",
    error: "link key mismatch",
  });
  assert.equal(row.dedupeKey, "bt_drop:line-1:2026-12-14T11:59:00.000Z");
});

t("drop duration formatting and warn threshold (label wins over area)", () => {
  const label = { id: "line-2", label: "Cali", phone: "+19165550000" };
  const rows = heartbeatBridgeEvents(
    label,
    new Date("2026-12-14T11:30:00.000Z"),
    {
      bluetooth: {
        connected: true,
        events: [
          { at: "2026-12-14T11:40:00.000Z", connected: false },
          { at: "2026-12-14T11:43:10.000Z", connected: true },
          { at: "2026-12-14T11:44:00.000Z", connected: false },
          { at: "2026-12-14T11:45:00.000Z", connected: true },
        ],
      },
    },
    now,
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].severity, "warn");
  assert.equal(rows[0].title, "Cali: Bluetooth dropped for 3m 10s");
  assert.equal(rows[0].detail, null);
  assert.equal(rows[1].severity, "warn");
  assert.equal(rows[1].title, "Cali: Bluetooth dropped for 1m");
  assert.equal(formatDuration(3900), "1h 5m");
  assert.equal(formatDuration(65), "1m 5s");
  assert.equal(formatDuration(0), "0s");
});

t("recent cutoff: drops keyed by reconnect time; first heartbeat looks back 24h", () => {
  const info = {
    bluetooth: {
      connected: true,
      events: [
        { at: "2026-12-14T11:00:00.000Z", connected: false },
        { at: "2026-12-14T11:05:00.000Z", connected: true },
      ],
    },
  };
  // prevSeenAt 11:20 → cutoff 11:10; reconnect 11:05 is before it.
  assert.equal(heartbeatBridgeEvents(line, new Date("2026-12-14T11:20:00.000Z"), info, now).length, 0);
  // prevSeenAt 11:10 → cutoff 11:00; reconnect 11:05 is inside it.
  assert.equal(heartbeatBridgeEvents(line, new Date("2026-12-14T11:10:00.000Z"), info, now).length, 1);

  const old = {
    bluetooth: {
      connected: true,
      events: [
        { at: "2026-12-12T10:00:00.000Z", connected: false },
        { at: "2026-12-12T10:05:00.000Z", connected: true },
      ],
    },
  };
  assert.equal(heartbeatBridgeEvents(line, null, old, now).length, 0);
});

t("malformed bluetooth events are ignored", () => {
  const rows = heartbeatBridgeEvents(
    line,
    null,
    {
      bluetooth: {
        connected: true,
        events: [
          null,
          "nope",
          { at: "not-a-date", connected: false },
          { at: "2026-12-14T11:00:00.000Z" },
          { at: "2026-12-14T11:01:00.000Z", connected: true },
          { at: "2026-12-14T11:02:00.000Z", connected: false },
          { at: "2026-12-14T11:02:05.000Z", connected: true },
        ],
      },
    },
    now,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "916 line: Bluetooth dropped for 5s");
  assert.equal(heartbeatBridgeEvents(line, null, { bluetooth: { events: "bad" } }, now).length, 0);
  assert.equal(heartbeatBridgeEvents(line, null, null, now).length, 0);
});

t("bt_down: still disconnected ≥2 min, within 24h, uses error detail", () => {
  const base = {
    bluetooth: {
      connected: false,
      lastDisconnectAt: "2026-12-14T11:50:00.000Z",
      lastDisconnectError: "Wireless connection failed",
      bridgeStartedAt: "2026-12-14T09:00:00.000Z",
      events: [],
    },
  };
  const rows = heartbeatBridgeEvents(line, new Date("2026-12-14T11:59:30.000Z"), base, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "bt_down");
  assert.equal(rows[0].severity, "warn");
  assert.equal(rows[0].at?.toISOString(), "2026-12-14T11:50:00.000Z");
  assert.equal(rows[0].title, "916 line: phone off Bluetooth");
  assert.equal(rows[0].detail, "Wireless connection failed");
  assert.equal(rows[0].dedupeKey, "bt_down:line-1:2026-12-14T11:50:00.000Z");
  assert.equal(rows[0].lineId, "line-1");

  // Under 2 minutes old: not yet.
  const tooSoon = {
    bluetooth: { ...base.bluetooth, lastDisconnectAt: "2026-12-14T11:59:00.000Z" },
  };
  assert.equal(
    heartbeatBridgeEvents(line, new Date("2026-12-14T11:59:30.000Z"), tooSoon, now).length,
    0,
  );

  // Older than 24 h: never.
  const stale = {
    bluetooth: { ...base.bluetooth, lastDisconnectAt: "2026-12-13T11:00:00.000Z" },
  };
  assert.equal(
    heartbeatBridgeEvents(line, new Date("2026-12-14T11:59:30.000Z"), stale, now).length,
    0,
  );

  // Falls back to bridgeStartedAt when there was no disconnect timestamp.
  const startedDown = {
    bluetooth: {
      connected: false,
      lastDisconnectAt: null,
      lastDisconnectError: null,
      bridgeStartedAt: "2026-12-14T11:40:00.000Z",
      events: [],
    },
  };
  const fallback = heartbeatBridgeEvents(line, new Date("2026-12-14T11:59:30.000Z"), startedDown, now);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].kind, "bt_down");
  assert.equal(fallback[0].dedupeKey, "bt_down:line-1:2026-12-14T11:40:00.000Z");
});

t("bridge_started respects the recent cutoff", () => {
  const oldInfo = {
    bluetooth: {
      connected: true,
      bridgeStartedAt: "2026-12-14T11:00:00.000Z",
      events: [],
    },
  };
  // prevSeenAt 11:20 → cutoff 11:10, started 11:00 is old.
  assert.equal(heartbeatBridgeEvents(line, new Date("2026-12-14T11:20:00.000Z"), oldInfo, now).length, 0);

  const fresh = {
    bluetooth: {
      connected: true,
      bridgeStartedAt: "2026-12-14T11:15:00.000Z",
      events: [],
    },
  };
  const rows = heartbeatBridgeEvents(line, new Date("2026-12-14T11:20:00.000Z"), fresh, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "bridge_started");
  assert.equal(rows[0].severity, "info");
  assert.equal(rows[0].title, "916 line: bridge started");
  assert.equal(rows[0].dedupeKey, "bridge_started:line-1:2026-12-14T11:15:00.000Z");
  assert.equal(rows[0].lineId, "line-1");
});

console.log(`${passed} passed`);
