/**
 * Alerts for the Bluetooth (MAP) bridge lines, checked by
 * /api/cron/imessage-lines every 5 minutes. Each alert fires once per
 * occurrence: the cron pushes only while the problem's age falls inside one
 * 5-minute band, so no state is stored. The bridge reports when each problem
 * began in its heartbeat (`last_seen_info`, bridge/imessage/map-bridge.mjs).
 *
 * Unlike the old Mac-offline push these fire for every Bluetooth line, paused
 * or not and at any hour: a phone that falls off Bluetooth or carries the
 * wrong number is worth knowing about before sending is switched on.
 */

/** Alert after this long; the cron's 5-minute band starts here. */
const BRIDGE_QUIET_MS = 15 * 60 * 1000;
const PHONE_DISCONNECTED_MS = 15 * 60 * 1000;
/** Width of the window a condition's age must fall in (= the cron interval). */
export const ALERT_BAND_MS = 5 * 60 * 1000;
/** A heartbeat younger than this means the bridge itself is up. */
const BRIDGE_FRESH_MS = 3 * 60 * 1000;

export interface PhoneAlert {
  title: string;
  body: string;
}

type Json = Record<string, unknown>;

function rec(value: unknown): Json | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function time(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** True when `sinceMs` is at least `afterMs` old but not yet `afterMs + band`. */
function inBand(sinceMs: number | null, afterMs: number, now: number): boolean {
  if (sinceMs === null) return false;
  const age = now - sinceMs;
  return age >= afterMs && age < afterMs + ALERT_BAND_MS;
}

export function isBluetoothLine(lastSeenInfo: unknown): boolean {
  return rec(lastSeenInfo)?.transport === "bluetooth-map";
}

/**
 * The alerts due right now for one line. `phone` is the line's E.164 number,
 * `lastSeenAt` its last heartbeat, `lastSeenInfo` what that heartbeat said.
 */
export function phoneAlertsFor(
  line: { phone: string; label: string | null; lastSeenAt: Date | null; lastSeenInfo: unknown },
  now: Date
): PhoneAlert[] {
  const info = rec(line.lastSeenInfo);
  if (!info || info.transport !== "bluetooth-map") return [];
  const nowMs = now.getTime();
  const area = line.phone.replace(/^\+1/, "").slice(0, 3);
  const name = line.label ?? `${area} line`;
  const alerts: PhoneAlert[] = [];

  const seenMs = line.lastSeenAt ? line.lastSeenAt.getTime() : null;
  if (inBand(seenMs, BRIDGE_QUIET_MS, nowMs)) {
    alerts.push({
      title: `${area} bridge offline`,
      body: `${name}: the Mac hasn't heard from its bridge for 15 minutes. Texts on this line wait until it's back.`,
    });
    // Everything below comes from that stale heartbeat; don't stack alerts on it.
    return alerts;
  }
  const bridgeUp = seenMs !== null && nowMs - seenMs < BRIDGE_FRESH_MS;
  if (!bridgeUp) return alerts;

  const bt = rec(info.bluetooth);
  const connected = typeof bt?.connected === "boolean" ? bt.connected : null;
  if (connected === false) {
    // Since the last drop, or since the bridge started if it never connected.
    const since = time(bt?.lastDisconnectAt) ?? time(bt?.bridgeStartedAt);
    if (inBand(since, PHONE_DISCONNECTED_MS, nowMs)) {
      const why = typeof bt?.lastDisconnectError === "string" && bt.lastDisconnectError ? ` (${bt.lastDisconnectError})` : "";
      alerts.push({
        title: `${area} phone off Bluetooth`,
        body: `${name}: the iPhone has been disconnected from the Mac for 15 minutes${why}. Check it's on, nearby and Bluetooth is on.`,
      });
    }
  }

  const phone = rec(info.phone);
  if (inBand(time(phone?.numberMismatchSince), 0, nowMs)) {
    const reported = typeof phone?.number === "string" ? phone.number : "another number";
    alerts.push({
      title: `${area} phone has the wrong number`,
      body: `${name}: the iPhone on this line reports ${reported}, not ${line.phone}. Check the SIM before anything sends.`,
    });
  }
  if (inBand(time(phone?.batteryLowSince), 0, nowMs)) {
    alerts.push({
      title: `${area} phone battery low`,
      body: `${name}: the iPhone's battery is down to ${typeof phone?.battery === "number" ? phone.battery : "1"}/5. Plug it in.`,
    });
  }
  return alerts;
}
