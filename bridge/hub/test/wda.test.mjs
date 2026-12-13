import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createState } from "../lib/state.mjs";
import {
  createWdaSupervisor,
  parseIosMajor,
  signingErrorLine,
} from "../lib/wda.mjs";

const HOUR = 60 * 60_000;

function makeHarness({ connected = false, ready = false, signing = "free-apple-id" } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "lfhub-wda-"));
  const clock = { ms: Date.parse("2026-03-04T12:00:00Z") };
  const config = {
    home,
    pmd: "/fake/pmd",
    phones: [
      {
        id: "p1",
        label: "Phone 1",
        udid: "UDID-1",
        btAddress: "E8-A7-30-12-CF-D3",
        line: "sac",
        signing,
        bundleId: "com.example.wda",
        wdaPort: 8101,
        mjpegPort: 9101,
        paused: false,
      },
    ],
    resignHour: 1,
  };

  const state = createState(config, { now: new Date(clock.ms) });
  const phone = state.phones[0];
  phone.usb.connected = connected;
  phone.usb.iosVersion = "16.4";

  const instances = [];
  let nextPid = 100;
  class FakeSupervised {
    constructor(options) {
      Object.assign(this, options);
      this.running = false;
      this.pid = null;
      this.startedAt = null;
      instances.push(this);
    }

    start() {
      if (this.running) return false;
      this.running = true;
      this.pid = nextPid++;
      this.startedAt = new Date(clock.ms);
      return true;
    }

    async stop() {
      this.running = false;
    }
  }

  const health = { ok: true, ready, wifiIp: "192.168.1.20" };
  const runCalls = [];
  const alerts = [];
  const cleared = [];
  const resignRequests = [];
  const resigning = new Set();

  const ctx = {
    config,
    state,
    log: { info() {}, warn() {}, error() {} },
    run: async (cmd, args = [], options = {}) => {
      runCalls.push({ cmd, args, options });
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    fetch: async () => {
      if (!health.ok) throw new Error("connect ECONNREFUSED 127.0.0.1");
      return {
        ok: true,
        status: 200,
        json: async () => ({ value: { ready: health.ready, ios: { ip: health.wifiIp } } }),
      };
    },
    alert: (key, payload) => {
      alerts.push({ key, ...payload });
      state.alerts.push({ key, ...payload, since: new Date(clock.ms).toISOString() });
    },
    clearAlert: (key) => {
      cleared.push(key);
      state.alerts = state.alerts.filter((alert) => alert.key !== key);
    },
    saveConfig: async () => {},
    now: () => new Date(clock.ms),
    Supervised: FakeSupervised,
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
    instances,
    health,
    runCalls,
    alerts,
    cleared,
    resignRequests,
    resigning,
    advance: (ms) => {
      clock.ms += ms;
    },
    runningCount: () => instances.filter((child) => child.running).length,
    logFile: (suffix) => path.join(home, ".leadfinder-hub", "logs", `p1-${suffix}.log`),
  };
}

test("wda state machine: unplugged → starting → ready", async () => {
  const h = makeHarness({ connected: false });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  await supervisor.tick();
  assert.equal(h.phone().wda.state, "unplugged");
  assert.equal(h.instances.length, 0);
  assert.equal(h.runCalls.length, 0);

  // Plug in a 17.x phone; --userspace is required there.
  h.phone().usb.connected = true;
  h.phone().usb.iosVersion = "17.4.1";
  await supervisor.tick();

  assert.equal(h.phone().wda.state, "starting");
  assert.equal(h.instances.length, 3);
  assert.equal(h.runningCount(), 3);
  assert.deepEqual(h.instances.map((child) => child.name).sort(), [
    "p1-mjpeg-forward",
    "p1-runner",
    "p1-wda-forward",
  ]);

  const runner = h.instances.find((child) => child.name === "p1-runner");
  assert.deepEqual(runner.args, [
    "developer",
    "dvt",
    "xcuitest",
    "com.example.wda",
    "--udid",
    "UDID-1",
    "--userspace",
  ]);
  assert.equal(runner.cmd, "/fake/pmd");

  const wdaForward = h.instances.find((child) => child.name === "p1-wda-forward");
  assert.deepEqual(wdaForward.args, [
    "usbmux",
    "forward",
    "--udid",
    "UDID-1",
    "8101",
    "8100",
  ]);
  const mjpegForward = h.instances.find((child) => child.name === "p1-mjpeg-forward");
  assert.deepEqual(mjpegForward.args.slice(-2), ["9101", "9100"]);

  // Logs use config.home, not the real homedir.
  assert.ok(runner.logFile.startsWith(path.join(h.home, ".leadfinder-hub", "logs")));

  const mounts = h.runCalls.filter((call) => call.args[0] === "mounter");
  assert.equal(mounts.length, 1);
  assert.deepEqual(mounts[0].args, ["mounter", "auto-mount", "--udid", "UDID-1"]);

  h.health.ready = true;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");
  assert.equal(h.phone().wifiIp, "192.168.1.20");
  assert.ok(h.phone().wda.lastReadyAt);
});

test("wda: iOS below 17 does not pass --userspace", async () => {
  const h = makeHarness({ connected: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  const runner = h.instances.find((child) => child.name === "p1-runner");
  assert.ok(!runner.args.includes("--userspace"));
});

test("wda: three failed health checks restart with 30s/60s backoff", async () => {
  const h = makeHarness({ connected: true, ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick(); // start
  await supervisor.tick(); // first /status
  assert.equal(h.phone().wda.state, "ready");
  assert.equal(h.instances.length, 3);

  h.health.ready = false;
  for (let i = 0; i < 3; i++) {
    h.advance(10_000);
    await supervisor.tick();
  }
  assert.equal(h.phone().wda.state, "starting");
  assert.equal(h.phone().wda.restarts24h, 1);
  assert.equal(h.runningCount(), 0);
  assert.equal(h.instances.length, 3);

  // Still inside the 30 s backoff.
  h.advance(10_000);
  await supervisor.tick();
  assert.equal(h.instances.length, 3);

  // Backoff elapsed → fresh children.
  h.advance(20_000);
  await supervisor.tick();
  assert.equal(h.instances.length, 6);
  assert.equal(h.runningCount(), 3);

  // Next three failures wait 60 s, not 30 s.
  for (let i = 0; i < 3; i++) {
    h.advance(10_000);
    await supervisor.tick();
  }
  assert.equal(h.phone().wda.restarts24h, 2);
  assert.equal(h.runningCount(), 0);
  h.advance(59_000);
  await supervisor.tick();
  assert.equal(h.instances.length, 6);
  h.advance(1_000);
  await supervisor.tick();
  assert.equal(h.instances.length, 9);

  // The developer disk image is mounted once per USB connection.
  assert.equal(h.runCalls.filter((call) => call.args[0] === "mounter").length, 1);
});

test("wda: a child exit triggers a restart", async () => {
  const h = makeHarness({ connected: true, ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");

  h.instances.find((child) => child.name === "p1-runner").running = false;
  await supervisor.tick();

  assert.equal(h.runningCount(), 0);
  assert.equal(h.phone().wda.restarts24h, 1);
  assert.equal(h.phone().wda.state, "starting");
});

test("wda: paused stops the children and holds them", async () => {
  const h = makeHarness({ connected: true, ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(h.runningCount(), 3);

  h.phone().paused = true;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "paused");
  assert.equal(h.runningCount(), 0);

  await supervisor.tick();
  assert.equal(h.runningCount(), 0);

  h.phone().paused = false;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "starting");
  assert.equal(h.runningCount(), 3);
});

test("wda: disabled signing never starts a child", async () => {
  const h = makeHarness({ connected: true, signing: "none" });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "disabled");
  assert.equal(h.instances.length, 0);
});

test("wda: a running re-sign stops children and reports resigning", async () => {
  const h = makeHarness({ connected: true, ready: true });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  await supervisor.tick();
  assert.equal(h.runningCount(), 3);

  h.resigning.add("p1");
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "resigning");
  assert.equal(h.runningCount(), 0);
  assert.equal(h.instances.length, 3);

  h.resigning.delete("p1");
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "starting");
  assert.equal(h.runningCount(), 3);
});

test("wda: a signing error in the runner log asks for a resign at most once per 6h", async () => {
  const h = makeHarness({ connected: true, ready: false });
  mkdirSync(path.dirname(h.logFile("runner")), { recursive: true });
  writeFileSync(
    h.logFile("runner"),
    [
      "some normal line",
      "Failed to launch: The profile has not been explicitly trusted by the user.",
      "more noise",
    ].join("\n"),
  );

  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick(); // start
  await supervisor.tick(); // health fails → log check
  assert.equal(h.resignRequests.length, 1);
  assert.equal(h.resignRequests[0].id, "p1");

  // One hour later: too soon.
  h.advance(HOUR);
  await supervisor.tick();
  assert.equal(h.resignRequests.length, 1);

  // Past the six hour cooldown: allowed again.
  h.advance(5 * HOUR + 1_000);
  await supervisor.tick();
  assert.equal(h.resignRequests.length, 2);
});

test("wda: the wda-down alert is raised after 10 min not ready and cleared when ready", async () => {
  const h = makeHarness({ connected: true, ready: false });
  const supervisor = createWdaSupervisor(h.ctx, "p1");

  for (let elapsed = 0; elapsed <= 10 * 60_000; elapsed += 10_000) {
    if (elapsed) h.advance(10_000);
    await supervisor.tick();
    if (elapsed === 9 * 60_000) assert.equal(h.alerts.length, 0);
  }

  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "wda-down:p1");
  assert.equal(h.alerts[0].phoneId, "p1");
  assert.match(h.alerts[0].body, /not ready for 10 min/);

  h.health.ready = true;
  await supervisor.restart("test-ready");
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "ready");
  assert.ok(h.cleared.includes("wda-down:p1"));
  assert.equal(h.state.alerts.length, 0);
});

test("wda: unplugging stops the children and clears the down alert", async () => {
  const h = makeHarness({ connected: true, ready: false });
  const supervisor = createWdaSupervisor(h.ctx, "p1");
  await supervisor.tick();
  h.advance(11 * 60_000);
  await supervisor.tick();
  assert.equal(h.alerts.length, 1);

  h.phone().usb.connected = false;
  await supervisor.tick();
  assert.equal(h.phone().wda.state, "unplugged");
  assert.equal(h.runningCount(), 0);
  assert.equal(h.state.alerts.length, 0);
});

test("parseIosMajor reads the major version", () => {
  assert.equal(parseIosMajor("17.4.1"), 17);
  assert.equal(parseIosMajor(" 16.7 "), 16);
  assert.equal(parseIosMajor(""), null);
  assert.equal(parseIosMajor(null), null);
  assert.equal(parseIosMajor("not a version"), null);
});

test("signingErrorLine only looks at the last 50 lines, case-insensitively", () => {
  assert.equal(signingErrorLine("all good"), null);
  assert.equal(signingErrorLine("ApplicationVerificationFailed"), "ApplicationVerificationFailed");
  assert.equal(
    signingErrorLine("INVALID CODE SIGNATURE found"),
    "INVALID CODE SIGNATURE found",
  );

  const old = ["ApplicationVerificationFailed", ...Array.from({ length: 60 }, (_, i) => `line ${i}`)].join(
    "\n",
  );
  assert.equal(signingErrorLine(old), null);
});
