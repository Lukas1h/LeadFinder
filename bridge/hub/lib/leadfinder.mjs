// Report to LeadFinder every 60 s and push queued alerts.
//
// The report is outbound-only: host/phone hardware state, raised alerts, and
// (only while the dashboard is being used) a request for queue snapshots.
// Assignment/label/queue from the response is copied onto the in-memory state;
// nothing here writes the config file or ever throws into the hub loop.

const REPORT_TIMEOUT_MS = 30_000;
const ALERT_TIMEOUT_MS = 15_000;
/** Queue snapshots are only requested while the dashboard polled in this window. */
export const DASHBOARD_ACTIVE_MS = 2 * 60 * 1000;
/**
 * Per-line stats (replies, reply rate, errors) are asked for at most this
 * often. The iMac's wall display keeps the dashboard open around the clock,
 * and stats every 60 s would keep Neon awake and eat transfer for numbers
 * that barely move minute to minute.
 */
export const STATS_INTERVAL_MS = 5 * 60 * 1000;

const silent = {
  info() {},
  warn() {},
  error() {},
};

function toDate(ctx) {
  try {
    const value = typeof ctx?.now === "function" ? ctx.now() : new Date();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  } catch {
    // fall through
  }
  return new Date();
}

function errorText(err, max = 300) {
  const message = err?.message ?? String(err ?? "unknown error");
  return message.split("\n")[0].slice(0, max);
}

function baseUrl(config) {
  return String(config?.url ?? "").trim().replace(/\/+$/, "");
}

/** The dashboard marks this on every GET /api/state (number of ms). */
function dashboardLastSeen(ctx) {
  const values = [
    ctx?.dashboard?.lastAt,
    ctx?.lastDashboardAt,
    ctx?.http?.lastDashboardAt,
    ctx?.dashboardLastSeenAt,
  ];
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

/**
 * Build the `/api/hub/v1/report` body. Exported for tests/inspection.
 * `assignment`, `queue` and `stats` are server-provided and never sent back.
 */
export function buildReport(ctx, wantQueues, wantStats = false) {
  const state = ctx?.state ?? {};
  return {
    version: state.version ?? "hub-1.0.0",
    host: state.host ?? {},
    phones: (state.phones ?? []).map(({ assignment, queue, stats, ...phone }) => phone),
    unknownUsb: state.unknownUsb ?? [],
    alerts: state.alerts ?? [],
    wantQueues: wantQueues === true,
    wantStats: wantQueues === true && wantStats === true,
  };
}

/** POST JSON to LeadFinder with the hub bearer token; returns the parsed body. */
export async function postJson(ctx, pathname, body, timeoutMs = REPORT_TIMEOUT_MS) {
  const config = ctx?.config ?? {};
  const url = `${baseUrl(config)}${pathname}`;
  if (!baseUrl(config)) throw new Error("config.url is empty");
  if (!config.token) throw new Error("config.token is empty");

  const fetchFn = typeof ctx.fetch === "function" ? ctx.fetch : globalThis.fetch;
  if (typeof fetchFn !== "function") throw new Error("fetch is not available");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }

  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
  }
  return parsed;
}

/**
 * @param {object} ctx same shared ctx as the other modules; `ctx.fetch` is
 *   injectable for tests, `ctx.pendingPushes`/`ctx.markPushed` come from
 *   alerts.mjs.
 * @returns {{ tick: () => Promise<{ok: boolean, wantQueues: boolean, error?: string}> }}
 */
export function createReporter(ctx) {
  const log = ctx?.log ?? silent;
  let running = false;
  let lastStatsAt = 0;

  function post(pathname, body, timeoutMs) {
    return postJson(ctx, pathname, body, timeoutMs);
  }

  function applyReportResponse(response) {
    const state = ctx.state;
    const byId = new Map((state.phones ?? []).map((phone) => [phone.id, phone]));

    const phones = Array.isArray(response?.phones) ? response.phones : [];
    for (const entry of phones) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
      const phone = byId.get(entry.id);
      if (!phone) continue;
      if ("assignment" in entry) phone.assignment = entry.assignment ?? null;
      if (typeof entry.label === "string" && entry.label.trim()) phone.label = entry.label.trim();
    }

    if (response?.queues && typeof response.queues === "object" && !Array.isArray(response.queues)) {
      for (const [id, queue] of Object.entries(response.queues)) {
        const phone = byId.get(id);
        if (phone) phone.queue = queue ?? null;
      }
    }

    // Per-line stats for the wall dashboard (replies, reply rate, errors), sent
    // alongside `queues` only while the dashboard is active.
    if (response?.stats && typeof response.stats === "object" && !Array.isArray(response.stats)) {
      for (const [id, stats] of Object.entries(response.stats)) {
        const phone = byId.get(id);
        if (phone) phone.stats = stats ?? null;
      }
    }

    // Pending thread-screenshot requests (lib/screenshot.mjs, wired as
    // ctx.onScreenshots in hub.mjs): hand them over; captures run outside
    // the report tick so a slow phone never delays the next report.
    if (Array.isArray(response?.screenshots) && typeof ctx.onScreenshots === "function") {
      try {
        ctx.onScreenshots(response.screenshots);
      } catch (err) {
        log.warn(`screenshots: ${errorText(err)}`);
      }
    }
  }

  async function pushAlerts() {
    const pending =
      typeof ctx.pendingPushes === "function"
        ? ctx.pendingPushes()
        : typeof ctx.alerts?.pendingPushes === "function"
          ? ctx.alerts.pendingPushes()
          : [];
    const markPushed =
      typeof ctx.markPushed === "function"
        ? ctx.markPushed
        : typeof ctx.alerts?.markPushed === "function"
          ? ctx.alerts.markPushed.bind(ctx.alerts)
          : null;
    if (!Array.isArray(pending)) return;

    for (const item of pending) {
      if (!item || typeof item.key !== "string" || !item.key) continue;
      try {
        await post(
          "/api/hub/v1/alert",
          {
            key: item.key,
            phoneId: item.phoneId ?? null,
            title: item.title ?? item.key,
            body: item.body ?? "",
          },
          ALERT_TIMEOUT_MS,
        );
        await markPushed?.(item.key);
        log.info(`alert: pushed ${item.key}`);
      } catch (err) {
        // Keep it queued; the next report tick retries it.
        log.warn(`alert: push ${item.key} failed (${errorText(err)}); will retry`);
      }
    }
  }

  async function tick() {
    if (running) return { ok: false, wantQueues: false, error: "report already in flight" };
    running = true;

    const state = ctx.state;
    if (!state.leadfinder || typeof state.leadfinder !== "object") state.leadfinder = {};
    const wasOk = state.leadfinder.lastOk === true;

    const nowMs = toDate(ctx).getTime();
    const lastSeen = dashboardLastSeen(ctx);
    const wantQueues = lastSeen > 0 && nowMs - lastSeen < DASHBOARD_ACTIVE_MS;
    const wantStats = wantQueues && nowMs - lastStatsAt >= STATS_INTERVAL_MS;

    let ok = false;
    let error = null;
    try {
      const response = await post("/api/hub/v1/report", buildReport(ctx, wantQueues, wantStats), REPORT_TIMEOUT_MS);
      if (response && response.ok === false) {
        throw new Error(response.error ? String(response.error) : "report rejected");
      }
      applyReportResponse(response ?? {});
      if (wantStats) lastStatsAt = nowMs;
      state.leadfinder.lastReportAt = toDate(ctx).toISOString();
      state.leadfinder.lastOk = true;
      state.leadfinder.lastError = null;
      ok = true;
      if (!wasOk) log.info(`report: ok (${(state.phones ?? []).length} phone(s))`);
    } catch (err) {
      error = errorText(err);
      state.leadfinder.lastOk = false;
      state.leadfinder.lastError = error;
      log.warn(`report: failed (${error}); retrying next tick`);
    }

    // Alert pushes are independent of the report: a report failure must not
    // lose a queued alert, and vice versa.
    try {
      await pushAlerts();
    } catch (err) {
      log.warn(`alert: push queue failed (${errorText(err)})`);
    }

    running = false;
    return ok ? { ok: true, wantQueues } : { ok: false, wantQueues, error };
  }

  return { tick };
}
