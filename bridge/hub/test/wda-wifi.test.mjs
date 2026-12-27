import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import test from "node:test";

import { createState } from "../lib/state.mjs";
import { createWdaSupervisor } from "../lib/wda.mjs";

function makeHarness({
  ready = false,
  healthOk = true,
  signing = "trollstore",
  wdaHost = "192.168.1.39",
  extraConfigPhones = [],
  extraStateWifiIps = {},
  probeReady = [],
  probeFetch,
} = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "lfhub-wda-wifi-"));
  const clock = { ms: Date.parse("2026-06-01T12:00:00Z") };

  const wifiPhone = {
    id: "p1",
    label: "iPhone 6s Plus",
    udid: "UDID-WIFI",
    btAddress: null,
    line: null,
    signing,
    bundleId: "com.facebook.WebDriverAgentRunner.xctrunner",
    wdaPort: 8101,
    mjpegPort: 9101,
    wdaTransport: "wifi",
    wdaHost,
    wdaRemotePort: 8100,
    mjpegRemotePort: 9100,
    paused: false,
  };
  const config = {
    home,
    pmd: "/fake/pmd",
    phones: [wifiPhone, ...extraConfigPhones],
    resignHour: 1,
  };
  const state = createState(config, { now: new Date(clock.ms) });
  state.phones[0].usb.connected = false;
  for (const phone of state.phones) {
    if (extraStateWifiIps[phone.id] !== undefined) phone.wifiIp = extraStateWifiIps[phone.id];
  }

  const forwards = [];
  const createCalls = [];
  const createTcpForward = (options) => {
    createCalls.push(options);
    const forward = {
      options,
      running: false,
      starts: 0,
      stops: 0,
      targets: [],
      currentTarget: options.targetHost,
      async start() {
        this.starts++;
        this.running = true;
      },
      async stop() {
        this.stops++;
        this.running = false;
      },
      setTarget(host) {
        this.currentTarget = host;
        this.targets.push(host);
      },
    };
    forwards.push(forward);
    return forward;
  };

  const health = { ready, ok: healthOk, wifiIp: "192.168.1.39", error: "connect ECONNREFUSED" };
  const readySet = new Set(probeReady);
  const healthCalls = [];
  const probeCalls = [];
  let activeProbes = 0;
  let maxActiveProbes = 0;

  const ctxFetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.hostname === "127.0.0.1") {
      healthCalls.push({ url, init });
      if (!health.ok) throw new Error(health.error);
      return {
        ok: true,
        status: 200,
        json: async () => ({ value: { ready: health.ready, ios: { ip: health.wifiIp } } }),
      };
    }
    probeCalls.push({ ip: parsed.hostname, port: parsed.port, url, signal: init.signal });
    activeProbes++;
    maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
    try {
      // Yield a tick so concurrency is observable.
      await new Promise((resolve) => setImmediate(resolve));
      if (typeof probeFetch === "function") {
        return await probeFetch(parsed.hostname, Number(parsed.port));
      }
      if (readySet.has(parsed.hostname)) {
        return { ok: true, status: 200, json: async () => ({ value: { ready: true } }) };
      }
      throw new Error(`connect ECONNREFUSED ${parsed.hostname}`);
    } finally {
      activeProbes--;
    }
  };

  const instances = [];
  class FakeSupervised {
    constructor(options) {
      Object.assign(this, options);
      this.running = false;
      instances.push(this);
    }
    start() {
      this.running = true;
    }
    async stop() {
      this.running = false;
    }
  }

  const runCalls = [];
  const alerts = [];
  const cleared = [];
  const resignRequests = [];
  const resigning = new Set();
  const saves = [];
  const logs = [];

  const ctx = {
    config,
    state,
    log: {
      info: (message) => logs.push({ level: "info", message }),
      warn: (message) => logs.push({ level: "warn", message }),
      error: (message) => logs.push({ level: "error", message }),
    },
    run: async (cmd, args = [], options = {}) => {
      runCalls.push({ cmd, args, options });
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    fetch: ctxFetch,
    alert: (key, payload) => {
      alerts.push({ key, ...payload });
      state.alerts.push({ key, ...payload, since: new Date(clock.ms).toISOString() });
    },
    clearAlert: (key) => {
      cleared.push(key);
      state.alerts = state.alerts.filter((alert) => alert.key !== key);
    },
    saveConfig: async (value) => {
      saves.push(JSON.parse(JSON.stringify(value)));
    },
    now: () => new Date(clock.ms),
    Supervised: FakeSupervised,
    createTcpForward,
    resign: {
      isResigning: (id) => resigning.has(id),
      requestResign: async (id, reason) => {
        resignRequests.push({ id, reason });
      },
    },
  };

  return {
    home,
    clock,
    ctx,
    state,
    config,
    phone: (id = "p1") => state.phones.find((item) => item.id === id),
    forwards,
    createCalls,
    health,
    healthCalls,
    probeCalls,
    maxActiveProbes: () => maxActiveProbes,
    instances,
    runCalls,
    alerts,
    cleared,
    resignRequests,
    resigning,
    saves,
    logs,
    advance: (ms) => {
      clock.ms += ms;
    },
  };
}

test("wifi wda: ready without USB, two forwards, no runner/mounter spawned", async () => {
  const h = makeHarness({ ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick();

  assert.equal(h.phone().usb.connected, false);
  assert.equal(h.phone().wda.state, "ready");
  assert.equal(h.phone().wda.transport, "wifi");
  assert.equal(h.phone().wda.host, "192.168.1.39");
  assert.equal(h.phone().wifiIp, "192.168.1.39");
  assert.ok(h.phone().wda.lastReadyAt);
  assert.equal(h.phone().wda.lastError, null);

  assert.equal(h.forwards.length, 2);
  const wdaForward = h.forwards.find((item) => item.options.name === "p1-wda-forward");
  const mjpegForward = h.forwards.find((item) => item.options.name === "p1-mjpeg-forward");
  assert.ok(wdaForward && mjpegForward);
  assert.deepEqual(
    {
      listenHost: wdaForward.options.listenHost,
      listenPort: wdaForward.options.listenPort,
      targetHost: wdaForward.options.targetHost,
      targetPort: wdaForward.options.targetPort,
    },
    {
      listenHost: "127.0.0.1",
      listenPort: 8101,
      targetHost: "192.168.1.39",
      targetPort: 8100,
    },
  );
  assert.deepEqual(
    {
      listenHost: mjpegForward.options.listenHost,
      listenPort: mjpegForward.options.listenPort,
      targetHost: mjpegForward.options.targetHost,
      targetPort: mjpegForward.options.targetPort,
    },
    {
      listenHost: "127.0.0.1",
      listenPort: 9101,
      targetHost: "192.168.1.39",
      targetPort: 9100,
    },
  );
  assert.equal(wdaForward.running, true);
  assert.equal(mjpegForward.running, true);

  assert.equal(h.instances.length, 0);
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.healthCalls.length, 1);
  assert.equal(h.healthCalls[0].url, "http://127.0.0.1:8101/status");
});

test("wifi wda: starting for 90s then down, no restarts/backoff", async () => {
  const h = makeHarness({ ready: false, healthOk: false });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick();
  assert.equal(h.phone().wda.state, "starting");
  assert.equal(h.forwards.length, 2);
  assert.equal(h.phone().wda.lastError, "connect ECONNREFUSED");

  h.advance(80_000);
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "starting");

  h.advance(10_000);
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "down");
  assert.equal(h.phone().wda.lastError, "connect ECONNREFUSED");

  // Still the same two forwards; WDA itself is never restarted.
  assert.equal(h.forwards.length, 2);
  assert.equal(h.forwards.every((item) => item.starts === 1 && item.running), true);
  assert.equal(h.instances.length, 0);
  assert.equal(h.runCalls.length, 0);
  assert.equal(h.phone().wda.restarts24h, 0);
});

test("wifi wda: a stopped forward is re-created, the running one is kept", async () => {
  const h = makeHarness({ ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick();
  assert.equal(h.forwards.length, 2);
  const [firstWda, firstMjpeg] = h.forwards;

  firstWda.running = false;
  await supervisor.tick();

  assert.equal(h.forwards.length, 3);
  assert.equal(firstWda.stops >= 1, true);
  const recreated = h.forwards[2];
  assert.equal(recreated.options.name, "p1-wda-forward");
  assert.equal(recreated.options.listenPort, 8101);
  assert.equal(recreated.options.targetPort, 8100);
  assert.equal(recreated.running, true);
  assert.equal(firstMjpeg.running, true);
  assert.equal(firstMjpeg.starts, 1);
  assert.equal(h.phone().wda.state, "ready");
});

test("wifi wda: paused stops forwards, resume brings them back; signing none disables", async () => {
  const h = makeHarness({ ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");
  assert.equal(h.forwards.filter((item) => item.running).length, 2);

  h.phone().paused = true;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "paused");
  assert.equal(h.forwards.filter((item) => item.running).length, 0);

  h.phone().paused = false;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");
  assert.equal(h.forwards.length, 4);
  assert.equal(h.forwards.filter((item) => item.running).length, 2);

  const h2 = makeHarness({ ready: true, signing: "none" });
  const supervisor2 = createWdaSupervisor(h2.ctx, "p1");
  await supervisor2.tick();
  assert.equal(h2.phone().wda.state, "disabled");
  assert.equal(h2.forwards.length, 0);
  assert.equal(h2.instances.length, 0);
});

test("wifi wda: re-signing never applies and the runner log is never consulted", async () => {
  const h = makeHarness({ ready: true, signing: "free-apple-id" });
  h.resigning.add("p1");
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");
  assert.equal(h.resignRequests.length, 0);
  assert.equal(h.instances.length, 0);
  assert.equal(h.runCalls.length, 0);
});

test("wifi wda: 10-minute alert mentions Wi-Fi and TrollStore and clears when ready", async () => {
  const h = makeHarness({ ready: false, healthOk: false });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  for (let elapsed = 0; elapsed <= 10 * 60_000; elapsed += 10_000) {
    if (elapsed) h.advance(10_000);
    await supervisor.tick();
    if (elapsed === 9 * 60_000) assert.equal(h.alerts.length, 0);
  }

  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "wda-down:p1");
  assert.match(h.alerts[0].body, /Wi-Fi phone/);
  assert.match(h.alerts[0].body, /not ready for 10 min/);
  assert.match(h.alerts[0].body, /TrollStore/);

  h.health.ok = true;
  h.health.ready = true;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");
  assert.ok(h.cleared.includes("wda-down:p1"));
  assert.equal(h.state.alerts.length, 0);
});

test("wifi wda: IP drift rediscovery picks the single candidate and ignores other phones' IPs", async () => {
  const h = makeHarness({
    ready: false,
    healthOk: false,
    wdaHost: "192.168.1.10",
    extraConfigPhones: [
      {
        id: "p2",
        label: "Phone 2",
        udid: "UDID-2",
        signing: "trollstore",
        wdaPort: 8102,
        mjpegPort: 9102,
        wdaTransport: "usb",
        wdaHost: null,
        wdaRemotePort: 8100,
        mjpegRemotePort: 9100,
      },
    ],
    extraStateWifiIps: { p2: "192.168.1.50" },
    probeReady: ["192.168.1.39", "192.168.1.50"],
  });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick(); // failure 1
  await supervisor.tick(); // failure 2
  assert.equal(h.probeCalls.length, 0);

  h.advance(10_000);
  await supervisor.tick(); // failure 3 -> rediscovery
  assert.equal(h.probeCalls.length, 254);
  assert.ok(h.probeCalls.every((call) => call.port === "8100"));
  assert.ok(h.probeCalls.every((call) => call.ip.startsWith("192.168.1.")));
  assert.ok(h.maxActiveProbes() <= 32);
  const probedNums = new Set(
    h.probeCalls.map((call) => Number(call.ip.split(".")[3])),
  );
  for (let n = 1; n <= 254; n++) assert.ok(probedNums.has(n));

  assert.equal(h.phone().wdaHostResolved, "192.168.1.39");
  assert.equal(h.config.phones[0].wdaHost, "192.168.1.39");
  assert.equal(h.phone().wda.host, "192.168.1.39");
  const [wdaForward, mjpegForward] = h.forwards;
  assert.deepEqual(wdaForward.targets, ["192.168.1.39"]);
  assert.deepEqual(mjpegForward.targets, ["192.168.1.39"]);
  assert.equal(wdaForward.currentTarget, "192.168.1.39");
  assert.equal(mjpegForward.currentTarget, "192.168.1.39");
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0].phones[0].wdaHost, "192.168.1.39");
  assert.ok(
    h.logs.some(
      (entry) => entry.level === "info" && /rediscovered/.test(entry.message) && /192\.168\.1\.39/.test(entry.message),
    ),
  );

  // Throttled: not again until 10 minutes after the last attempt.
  h.advance(10_000);
  await supervisor.tick();
  assert.equal(h.probeCalls.length, 254);

  // After 10 minutes it probes again.
  h.advance(10 * 60_000);
  await supervisor.tick();
  assert.equal(h.probeCalls.length, 508);
});

test("wifi wda: rediscovery with 0 or >1 candidates logs a warning and does nothing", async () => {
  const multiple = makeHarness({
    ready: false,
    healthOk: false,
    wdaHost: "192.168.1.10",
    probeReady: ["192.168.1.39", "192.168.1.40"],
  });
  const supMultiple = createWdaSupervisor(multiple.ctx, "p1");
  await supMultiple.tick();
  await supMultiple.tick();
  multiple.advance(10_000);
  await supMultiple.tick();

  assert.equal(multiple.probeCalls.length, 254);
  assert.equal(multiple.phone().wdaHostResolved, null);
  assert.equal(multiple.config.phones[0].wdaHost, "192.168.1.10");
  assert.equal(multiple.forwards.every((item) => item.targets.length === 0), true);
  assert.equal(multiple.saves.length, 0);
  assert.ok(
    multiple.logs.some(
      (entry) => entry.level === "warn" && /found 2 ready hosts/.test(entry.message),
    ),
  );

  const none = makeHarness({
    ready: false,
    healthOk: false,
    wdaHost: "192.168.1.10",
    probeReady: [],
  });
  const supNone = createWdaSupervisor(none.ctx, "p1");
  await supNone.tick();
  await supNone.tick();
  none.advance(10_000);
  await supNone.tick();

  assert.equal(none.probeCalls.length, 254);
  assert.equal(none.phone().wdaHostResolved, null);
  assert.equal(none.config.phones[0].wdaHost, "192.168.1.10");
  assert.equal(none.forwards.every((item) => item.targets.length === 0), true);
  assert.equal(none.saves.length, 0);
  assert.ok(
    none.logs.some(
      (entry) => entry.level === "warn" && /no ready phone/.test(entry.message),
    ),
  );
});

test("wifi wda: hostname wdaHost never triggers IP rediscovery", async () => {
  const h = makeHarness({
    ready: false,
    healthOk: false,
    wdaHost: "hahn-6s.local",
  });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  await supervisor.tick();
  h.advance(10_000);
  await supervisor.tick();
  assert.equal(h.probeCalls.length, 0);
  assert.equal(h.phone().wdaHostResolved, null);
});
