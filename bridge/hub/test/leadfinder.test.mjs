import assert from "node:assert/strict";
import test from "node:test";

import { createAlerts } from "../lib/alerts.mjs";
import { buildReport, createReporter } from "../lib/leadfinder.mjs";

const silent = { info() {}, warn() {}, error() {} };

function response(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function makeState() {
  return {
    version: "hub-1.0.0",
    startedAt: "2026-01-01T00:00:00.000Z",
    host: { hostname: "imac-server", macos: "Darwin 25" },
    phones: [
      {
        id: "p1",
        label: "Config label",
        udid: "u1",
        wda: { state: "ready", wdaPort: 8100, mjpegPort: 9100 },
        assignment: { lineId: "old" },
        queue: { pending: [] },
      },
    ],
    unknownUsb: [{ udid: "u9", name: "Unknown" }],
    alerts: [],
    leadfinder: { lastReportAt: null, lastOk: null, lastError: null },
  };
}

function makeCtx({ report, dashboardAt = 0, start = Date.parse("2026-01-01T12:00:00.000Z") } = {}) {
  const state = makeState();
  let nowMs = start;
  const calls = [];
  const ctx = {
    config: { url: "http://leadfinder.test/", token: "test-token" },
    state,
    log: silent,
    now: () => new Date(nowMs),
    dashboard: { lastAt: dashboardAt },
    fetch: async (url, options) => {
      calls.push({ url, options, body: JSON.parse(options.body) });
      if (typeof report === "function") return report(url, options);
      return response({ ok: true, phones: [], queues: {} });
    },
  };
  const alerts = createAlerts(ctx);
  ctx.alert = alerts.alert;
  ctx.clearAlert = alerts.clearAlert;
  ctx.pendingPushes = alerts.pendingPushes;
  ctx.markPushed = alerts.markPushed;
  return {
    ctx,
    state,
    calls,
    advance(ms) {
      nowMs += ms;
    },
  };
}

const reportReply = {
  ok: true,
  phones: [{ id: "p1", label: "LeadFinder label", assignment: { lineId: "sac", phone: "+15550100" } }],
  queues: {
    p1: {
      pending: [{ id: "q1", kind: "manual", name: "Jane", to: "+15550101" }],
      upcoming: [],
      sentToday: 3,
      cap: 40,
      nextSendAt: "2026-01-01T12:05:00.000Z",
      at: "2026-01-01T12:00:00.000Z",
    },
  },
};

test("buildReport excludes server-owned assignment/queue fields", () => {
  const { ctx } = makeCtx();
  const body = buildReport(ctx, true);

  assert.equal(body.version, "hub-1.0.0");
  assert.equal(body.host.hostname, "imac-server");
  assert.equal(body.wantQueues, true);
  assert.equal(body.phones.length, 1);
  assert.equal("assignment" in body.phones[0], false);
  assert.equal("queue" in body.phones[0], false);
  assert.equal(body.phones[0].wda.wdaPort, 8100);
  assert.deepEqual(body.unknownUsb, [{ udid: "u9", name: "Unknown" }]);
});

test("tick posts the report, applies the response, and records success", async () => {
  const { ctx, state, calls } = makeCtx({
    report: async () => response(reportReply),
  });
  const reporter = createReporter(ctx);

  const result = await reporter.tick();

  assert.deepEqual(result, { ok: true, wantQueues: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://leadfinder.test/api/hub/v1/report");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-token");
  assert.equal(calls[0].options.headers["Content-Type"], "application/json");
  assert.equal(calls[0].body.wantQueues, false);

  assert.deepEqual(state.phones[0].assignment, { lineId: "sac", phone: "+15550100" });
  assert.equal(state.phones[0].queue.sentToday, 3);
  assert.equal(state.phones[0].label, "LeadFinder label");
  assert.equal(state.leadfinder.lastOk, true);
  assert.equal(state.leadfinder.lastError, null);
  assert.equal(state.leadfinder.lastReportAt, "2026-01-01T12:00:00.000Z");
});

test("stats from the report response are copied onto the phone and never sent back", async () => {
  const stats = {
    at: "2026-01-01T12:00:00.000Z",
    sentToday: 3,
    sent7d: 120,
    repliesToday: 2,
    replies7d: 9,
    replyRate7d: { texts: 100, replied: 8, rate: 0.08 },
    replyRate30d: { texts: 400, replied: 36, rate: 0.09 },
    recentReplies: [{ who: "Jane D.", preview: "Sure, send it over", at: "2026-01-01T11:50:00.000Z", intent: "yes" }],
    booked7d: 1,
    booked30d: 2,
    status: { autoSend: true, pausedReason: null, lastSeenAt: null, bluetoothConnected: true, disconnects24h: 0 },
    errors: [],
    failedToday: 0,
  };
  const { ctx, state, calls } = makeCtx({
    dashboardAt: Date.parse("2026-01-01T12:00:00.000Z"),
    report: async () => response({ ...reportReply, stats: { p1: stats, ghost: { sentToday: 1 } } }),
  });
  const reporter = createReporter(ctx);

  await reporter.tick();
  assert.deepEqual(state.phones[0].stats, stats);
  assert.equal(state.phones.length, 1);

  // A response without stats leaves the last ones in place (like queues).
  ctx.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return response({ ok: true, phones: [] });
  };
  await reporter.tick();
  assert.equal(state.phones[0].stats.replies7d, 9);
  assert.equal("stats" in calls[1].body.phones[0], false);
  assert.equal("stats" in buildReport(ctx, true).phones[0], false);
});

test("wantQueues is true only while the dashboard is active", async () => {
  const start = Date.parse("2026-01-01T12:00:00.000Z");
  const { ctx, calls, advance } = makeCtx({
    dashboardAt: start,
    report: async () => response({ ok: true }),
  });
  const reporter = createReporter(ctx);

  await reporter.tick();
  assert.equal(calls[0].body.wantQueues, true);

  advance(3 * 60_000);
  await reporter.tick();
  assert.equal(calls[1].body.wantQueues, false);
});

test("pending alert pushes are sent after the report and marked", async () => {
  const { ctx, calls } = makeCtx({ report: async () => response({ ok: true }) });
  ctx.alert("wda-down:p1", { phoneId: "p1", title: "WDA down", body: "not ready" });

  const reporter = createReporter(ctx);
  await reporter.tick();

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://leadfinder.test/api/hub/v1/alert");
  assert.deepEqual(calls[1].body, {
    key: "wda-down:p1",
    phoneId: "p1",
    title: "WDA down",
    body: "not ready",
  });
  assert.deepEqual(ctx.pendingPushes(), []);
});

test("a failed alert push stays queued for the next tick", async () => {
  let failAlert = true;
  const { ctx, calls } = makeCtx({
    report: async (url) => {
      if (url.endsWith("/alert")) {
        if (failAlert) throw new Error("network down");
        return response({ ok: true });
      }
      return response({ ok: true });
    },
  });
  ctx.alert("bridge-down:p1", { phoneId: "p1", title: "Bridge down", body: "" });

  const reporter = createReporter(ctx);
  await reporter.tick();

  assert.equal(calls.filter((call) => call.url.endsWith("/alert")).length, 1);
  assert.equal(ctx.pendingPushes().length, 1);

  failAlert = false;
  await reporter.tick();
  assert.equal(ctx.pendingPushes().length, 0);
  assert.equal(calls.filter((call) => call.url.endsWith("/alert")).length, 2);
});

test("report failures are recorded, never thrown, and retried next tick", async () => {
  let fail = true;
  const { ctx, state } = makeCtx({
    report: async () => {
      if (fail) throw new Error("connect ECONNREFUSED");
      return response(reportReply);
    },
  });
  const reporter = createReporter(ctx);

  const result = await reporter.tick();
  assert.equal(result.ok, false);
  assert.equal(state.leadfinder.lastOk, false);
  assert.equal(state.leadfinder.lastError, "connect ECONNREFUSED");
  assert.equal(state.phones[0].assignment.lineId, "old");

  fail = false;
  const second = await reporter.tick();
  assert.equal(second.ok, true);
  assert.equal(state.leadfinder.lastOk, true);
  assert.equal(state.leadfinder.lastError, null);
  assert.equal(state.phones[0].assignment.lineId, "sac");
});

test("an HTTP error status surfaces a short message", async () => {
  const { ctx, state } = makeCtx({
    report: async () => response("nope\nlong stack", { ok: false, status: 500 }),
  });
  const reporter = createReporter(ctx);

  await reporter.tick();
  assert.equal(state.leadfinder.lastOk, false);
  assert.match(state.leadfinder.lastError, /HTTP 500: nope/);
});

test("an application-level rejection is an error", async () => {
  const { ctx, state } = makeCtx({
    report: async () => response({ ok: false, error: "bad token" }),
  });
  const reporter = createReporter(ctx);

  await reporter.tick();
  assert.equal(state.leadfinder.lastOk, false);
  assert.equal(state.leadfinder.lastError, "bad token");
});

test("a second tick while one is in flight does not duplicate the report", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { ctx, calls } = makeCtx({
    report: async () => {
      await gate;
      return response({ ok: true });
    },
  });
  const reporter = createReporter(ctx);

  const first = reporter.tick();
  const second = await reporter.tick();
  assert.equal(second.ok, false);
  assert.equal(second.error, "report already in flight");

  release();
  assert.equal((await first).ok, true);
  assert.equal(calls.length, 1);
});
