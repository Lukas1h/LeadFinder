import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createResignScheduler, resignPhone } from "../lib/resign.mjs";
import { captureThreadScreenshot } from "../lib/screenshot.mjs";
import { createSmsSyncScheduler, runSmsSync } from "../lib/smssync.mjs";
import { createState } from "../lib/state.mjs";

const silent = { info() {}, warn() {}, error() {} };

function phoneConfig(overrides = {}) {
  return {
    id: "p1",
    label: "iPhone 6s Plus",
    udid: "UDID-WIFI",
    btAddress: null,
    line: "sac",
    signing: "trollstore",
    bundleId: "com.facebook.WebDriverAgentRunner.xctrunner",
    wdaPort: 8101,
    mjpegPort: 9101,
    wdaTransport: "wifi",
    wdaHost: "192.168.1.39",
    wdaRemotePort: 8100,
    mjpegRemotePort: 9100,
    paused: false,
    ...overrides,
  };
}

function makeCtx(configPhone, { start = new Date(2026, 11, 14, 12, 0, 0), fetchImpl } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "lfhub-wifi-mod-"));
  const clock = { ms: start.getTime() };
  const config = {
    home,
    url: "http://leadfinder.test",
    token: "tok",
    pmd: "/fake/pmd",
    sqlite3: "/fake/sqlite3",
    smsSyncHour: 3,
    resignHour: 1,
    plumesign: "/fake/plumesign",
    rcodesign: "/fake/rcodesign",
    plumeKeyGlob: path.join(home, "keys"),
    wdaApp: "/fake/WDA.app",
    phones: [configPhone],
  };
  const state = createState(config, { now: new Date(clock.ms) });
  for (const phone of state.phones) {
    phone.usb.connected = false;
  }
  const calls = [];
  const alerts = [];
  const logs = [];
  const ctx = {
    config,
    state,
    log: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
    run: async (cmd, args = [], options = {}) => {
      calls.push({ cmd, args, options });
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    fetch:
      fetchImpl ??
      (async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
        json: async () => ({ ok: true }),
      })),
    sleep: async () => {},
    alert: (key, payload) => {
      alerts.push({ key, ...payload });
      state.alerts.push({ key, ...payload });
    },
    clearAlert: (key) => {
      state.alerts = state.alerts.filter((a) => a.key !== key);
    },
    now: () => new Date(clock.ms),
  };
  return {
    ctx,
    clock,
    calls,
    alerts,
    logs,
    advance: (ms) => {
      clock.ms += ms;
    },
  };
}

test("state seeds wdaTransport (wifi/usb) and wifi host from config", () => {
  const config = {
    phones: [
      phoneConfig(),
      phoneConfig({ id: "p2", udid: "u2", wdaTransport: "usb", wdaHost: null }),
    ],
  };
  const state = createState(config, { now: new Date("2026-12-14T00:00:00Z") });
  assert.equal(state.phones[0].wdaTransport, "wifi");
  assert.equal(state.phones[0].wda.transport, "wifi");
  assert.equal(state.phones[0].wda.host, "192.168.1.39");
  assert.equal(state.phones[1].wdaTransport, "usb");
  assert.equal(state.phones[1].wda.transport, "usb");
});

test("smssync: wifi phone request/run fail with a clear needs-USB error", async () => {
  const h = makeCtx(phoneConfig());
  const scheduler = createSmsSyncScheduler(h.ctx);

  const reply = scheduler.requestSmsSync("p1");
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Wi-Fi phone: needs USB/);

  const result = await runSmsSync(h.ctx, "p1", { reason: "manual" });
  assert.equal(result.ok, false);
  assert.match(result.error, /Wi-Fi phone: needs USB/);
  assert.equal(
    h.calls.some((call) => call.args[0] === "backup2"),
    false,
  );

  // The scheduled hour is skipped too (no backup and no crash).
  const scheduled = makeCtx(phoneConfig(), { start: new Date(2026, 11, 14, 3, 0, 0) });
  const sched2 = createSmsSyncScheduler(scheduled.ctx);
  await sched2.tick();
  scheduled.advance(24 * 60 * 60_000);
  await sched2.tick();
  assert.equal(
    scheduled.calls.some((call) => call.args[0] === "backup2"),
    false,
  );
  assert.equal(scheduled.alerts.length, 0);
});

test("resign: wifi phone is refused with needs-USB and skipped by scheduler", async () => {
  const h = makeCtx(phoneConfig({ signing: "free-apple-id" }));
  const result = await resignPhone(h.ctx, "p1", { reason: "manual" });
  assert.equal(result.ok, false);
  assert.match(result.error, /Wi-Fi phone: needs USB/);
  assert.equal(h.calls.length, 0);

  const scheduled = makeCtx(phoneConfig({ signing: "free-apple-id" }), {
    start: new Date(2026, 11, 14, 1, 0, 0),
  });
  const scheduler = createResignScheduler(scheduled.ctx);
  await scheduler.tick();
  scheduled.advance(30_000);
  await scheduler.tick();
  assert.equal(scheduled.calls.length, 0);
  assert.equal(scheduled.alerts.length, 0);
  assert.equal(scheduled.ctx.state.phones[0].wda.state !== "resigning", true);
});

test("screenshot: a wifi phone with ready WDA captures even though USB is disconnected", async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const { pathname } = new URL(url);
    calls.push({ method, path: pathname });
    const reply = (() => {
      if (method === "POST" && pathname === "/wda/unlock") return [200, { value: null }];
      if (method === "POST" && pathname === "/session") return [200, { sessionId: "s1", value: { sessionId: "s1" } }];
      if (method === "POST" && pathname === "/session/s1/url") return [200, { value: null }];
      if (method === "GET" && pathname === "/session/s1/window/size") {
        return [200, { value: { width: 390, height: 844 } }];
      }
      if (method === "POST" && pathname === "/session/s1/wda/dragfromtoforduration") return [200, { value: null }];
      if (method === "GET" && pathname === "/session/s1/screenshot") return [200, { value: "PNG" }];
      if (method === "POST" && pathname === "/wda/homescreen") return [200, { value: null }];
      if (method === "DELETE" && pathname === "/session/s1") return [200, { value: null }];
      return null;
    })();
    if (!reply) throw new Error(`unexpected ${method} ${pathname}`);
    return {
      ok: true,
      status: reply[0],
      json: async () => reply[1],
      text: async () => JSON.stringify(reply[1]),
    };
  };

  const h = makeCtx(phoneConfig(), { fetchImpl: fetch });
  h.ctx.state.phones[0].wda.state = "ready";
  h.ctx.state.phones[0].usb.connected = false;

  const png = await captureThreadScreenshot(h.ctx, "p1", "+15415551234");
  assert.equal(png, "PNG");
  assert.equal(h.ctx.state.phones[0].usb.connected, false);
  assert.ok(calls.some((call) => call.method === "GET" && call.path === "/session/s1/screenshot"));
});
