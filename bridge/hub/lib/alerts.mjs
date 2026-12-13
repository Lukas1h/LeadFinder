// Raised alerts + the LeadFinder push queue.
//
// An alert is state (shown on the dashboard) plus a one-off push. Pushes are
// retried by leadfinder.mjs on every report tick until they succeed, and a key
// is pushed at most once per six hours even if the condition flaps, so a
// flapping WDA or Bluetooth link cannot spam `phone-hub` notifications.

/** Same key never pushes more than once in this window. */
export const PUSH_LIMIT_MS = 6 * 60 * 60 * 1000;

const silent = {
  info() {},
  warn() {},
  error() {},
};

function isoNow(ctx) {
  return toDate(ctx).toISOString();
}

function toDate(ctx) {
  try {
    const value = typeof ctx?.now === "function" ? ctx.now() : new Date();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  } catch {
    // fall through to the wall clock
  }
  return new Date();
}

function text(value, max = 2000) {
  return String(value ?? "").slice(0, max);
}

/**
 * @param {{ state: object, now?: () => Date, log?: object }} ctx
 * @returns {{
 *   alert: (key: string, info?: {phoneId?: string|null, title?: string, body?: string}) => void,
 *   clearAlert: (key: string) => void,
 *   pendingPushes: () => Array<{key: string, phoneId: string|null, title: string, body: string}>,
 *   markPushed: (key: string) => void,
 * }}
 */
export function createAlerts(ctx) {
  const state = ctx?.state;
  if (!state) throw new Error("createAlerts needs ctx.state");
  if (!Array.isArray(state.alerts)) state.alerts = [];
  const log = ctx?.log ?? silent;

  /** Currently raised, and a separate keyed queue so a flap cannot duplicate a push. */
  const raised = new Map(state.alerts.map((entry) => [entry.key, entry]));
  const pending = new Map();
  /** key → ms timestamp of the last successful push. */
  const lastPushedAt = new Map();

  function alert(key, { phoneId = null, title = "", body = "" } = {}) {
    const alertKey = text(key, 200);
    if (!alertKey) return;

    const existing = raised.get(alertKey);
    if (existing) {
      // Still raised: refresh the text, but it is the same occurrence, so no
      // new push and the original `since` stays.
      if (title) existing.title = text(title, 300);
      if (body) existing.body = text(body, 2000);
      if (phoneId !== undefined && phoneId !== null) existing.phoneId = phoneId;
      return;
    }

    const entry = {
      key: alertKey,
      phoneId: phoneId ?? null,
      title: text(title, 300) || alertKey,
      body: text(body, 2000),
      since: isoNow(ctx),
    };
    raised.set(alertKey, entry);
    state.alerts.push(entry);
    log.warn(`alert: ${alertKey} — ${entry.title}`);

    const last = lastPushedAt.get(alertKey);
    const nowMs = toDate(ctx).getTime();
    if (last !== undefined && nowMs - last < PUSH_LIMIT_MS) {
      log.info(`alert: ${alertKey} not pushed again (6 h limit)`);
      return;
    }
    if (!pending.has(alertKey)) {
      pending.set(alertKey, {
        key: entry.key,
        phoneId: entry.phoneId,
        title: entry.title,
        body: entry.body,
      });
    }
  }

  function clearAlert(key) {
    const alertKey = text(key, 200);
    const entry = raised.get(alertKey);
    if (!entry) {
      // A push queued for a condition that resolved before the report tick is
      // stale — drop it rather than report a problem that is already over.
      pending.delete(alertKey);
      return;
    }
    raised.delete(alertKey);
    pending.delete(alertKey);
    const index = state.alerts.indexOf(entry);
    if (index >= 0) state.alerts.splice(index, 1);
    log.info(`alert: cleared ${alertKey}`);
  }

  function pendingPushes() {
    return [...pending.values()].map((item) => ({ ...item }));
  }

  function markPushed(key) {
    const alertKey = text(key, 200);
    pending.delete(alertKey);
    lastPushedAt.set(alertKey, toDate(ctx).getTime());
  }

  return { alert, clearAlert, pendingPushes, markPushed };
}
