import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  BRIDGE_DOWN_MS,
  MAP_DOWN_MS,
  parseLaunchctlPrint,
  pollBridges,
  readStatusFile,
  restartBridge,
  statusPath,
} from "../lib/bridges.mjs";

const silent = { info() {}, warn() {}, error() {} };
const dirs = [];

after(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmpHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-bridges-"));
  dirs.push(dir);
  return dir;
}

const RUNNING = `gui/501/com.leadfinder.map-bridge.sac = {
	active count = 1
	path = /Users/phonectl/Library/LaunchAgents/com.leadfinder.map-bridge.sac.plist
	state = running

	program = /Users/phonectl/leadfinder-bridge/node/bin/node
	arguments = {
		/Users/phonectl/leadfinder-bridge/node/bin/node
		/Users/phonectl/leadfinder-bridge/map-bridge.mjs
	}

	pid = 11043
	last exit code = 0
}`;

const STOPPED = `gui/501/com.leadfinder.map-bridge.sac = {
	active count = 0
	state = not running

	program = /Users/phonectl/leadfinder-bridge/node/bin/node
	last exit code = 1
}`;

test("parseLaunchctlPrint parses running jobs", () => {
  assert.deepEqual(parseLaunchctlPrint(RUNNING, 0), {
    loaded: true,
    running: true,
    pid: 11043,
    state: "running",
  });
});

test("parseLaunchctlPrint parses loaded-but-stopped jobs", () => {
  assert.deepEqual(parseLaunchctlPrint(STOPPED, 0), {
    loaded: true,
    running: false,
    pid: null,
    state: "not running",
  });
});

test("parseLaunchctlPrint treats an unloaded job as not loaded", () => {
  const missing = 'Could not find service "com.leadfinder.map-bridge.sac" in domain for user gui: 501';
  assert.deepEqual(parseLaunchctlPrint(missing, 113), {
    loaded: false,
    running: false,
    pid: null,
    state: null,
  });
  assert.deepEqual(parseLaunchctlPrint(missing, 0), {
    loaded: false,
    running: false,
    pid: null,
    state: null,
  });
});

test("parseLaunchctlPrint ignores a stale-looking pid when not running", () => {
  const text = "\tstate = not running\n\tpid = 123";
  const parsed = parseLaunchctlPrint(text, 0);
  assert.equal(parsed.running, false);
  assert.equal(parsed.pid, null);
});

test("readStatusFile parses the map-bridge status file", async () => {
  const home = await tmpHome();
  const file = statusPath("sac", home);
  await writeFile(
    file,
    JSON.stringify({
      pid: 4242,
      line: "sac",
      updatedAt: "2026-01-01T00:00:00.000Z",
      connected: true,
      connectedSince: "2025-12-31T23:00:00.000Z",
      lastDisconnectAt: "2025-12-31T22:00:00.000Z",
      lastError: null,
      snapshot: { battery: 80 },
      version: "map-1.2.0",
    }),
  );

  const status = await readStatusFile(
    { homeDir: home },
    { line: "sac" },
  );

  assert.equal(status.pid, 4242);
  assert.equal(status.connected, true);
  assert.equal(status.connectedSince, "2025-12-31T23:00:00.000Z");
  assert.deepEqual(status.snapshot, { battery: 80 });
  assert.equal(status.version, "map-1.2.0");

  assert.equal(await readStatusFile({ homeDir: home }, { line: "pdx" }), null);
  await writeFile(file, "not json");
  assert.equal(await readStatusFile({ homeDir: home }, { line: "sac" }), null);
});

function makeCtx({ home, launchctl, status, clock }) {
  const alerts = [];
  const cleared = [];
  const calls = [];
  const state = {
    phones: [
      {
        id: "p1",
        label: "Phone 1",
        bluetooth: { paired: true, connected: true, name: "Phone 1" },
      },
    ],
  };
  const config = {
    phones: [{ id: "p1", label: "Phone 1", line: "sac", btAddress: "E8-A7-30-12-CF-D3" }],
  };
  const ctx = {
    config,
    state,
    homeDir: home,
    uid: 501,
    log: silent,
    now: () => new Date(clock.value),
    alert: (key, info) => alerts.push({ key, ...info }),
    clearAlert: (key) => cleared.push(key),
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return launchctl;
    },
  };
  return { ctx, state, alerts, cleared, calls };
}

async function writeStatus(home, clock, patch = {}) {
  const body = {
    pid: 4242,
    line: "sac",
    updatedAt: new Date(clock.value).toISOString(),
    connected: true,
    connectedSince: new Date(clock.value - 60_000).toISOString(),
    lastDisconnectAt: null,
    lastError: null,
    snapshot: { battery: 80 },
    version: "map-1.2.0",
    ...patch,
  };
  await writeFile(statusPath("sac", home), JSON.stringify(body));
}

test("pollBridges copies the launchctl state and a fresh status file", async () => {
  const home = await tmpHome();
  const clock = { value: Date.parse("2026-01-01T12:00:00.000Z") };
  await writeStatus(home, clock);
  const { ctx, state, alerts, calls } = makeCtx({
    home,
    clock,
    launchctl: { code: 0, timedOut: false, stdout: RUNNING, stderr: "" },
  });

  await pollBridges(ctx);

  assert.equal(calls[0][0], "launchctl");
  assert.equal(calls[0][2], "gui/501/com.leadfinder.map-bridge.sac");
  assert.deepEqual(state.phones[0].map, {
    bridgeLoaded: true,
    bridgeRunning: true,
    pid: 11043,
    connected: true,
    connectedSince: "2026-01-01T11:59:00.000Z",
    lastDisconnectAt: null,
    lastError: null,
    statusAt: "2026-01-01T12:00:00.000Z",
    snapshot: { battery: 80 },
  });
  assert.deepEqual(alerts, []);
});

test("a stale status file reads as connected=null", async () => {
  const home = await tmpHome();
  const clock = { value: Date.parse("2026-01-01T12:00:00.000Z") };
  await writeStatus(home, clock, { updatedAt: new Date(clock.value - 3 * 60_000).toISOString() });
  const { ctx, state } = makeCtx({
    home,
    clock,
    launchctl: { code: 0, timedOut: false, stdout: RUNNING, stderr: "" },
  });

  await pollBridges(ctx);
  assert.equal(state.phones[0].map.connected, null);
});

test("bridge-down is raised after 3 min and cleared when running again", async () => {
  const home = await tmpHome();
  const clock = { value: Date.parse("2026-01-01T12:00:00.000Z") };
  await writeStatus(home, clock);
  const missing = {
    code: 113,
    timedOut: false,
    stdout: "",
    stderr: 'Could not find service "com.leadfinder.map-bridge.sac" in domain for user gui: 501',
  };
  const { ctx, state, alerts, cleared } = makeCtx({ home, clock, launchctl: missing });

  await pollBridges(ctx);
  assert.equal(state.phones[0].map.bridgeLoaded, false);
  assert.equal(alerts.length, 0);

  clock.value += BRIDGE_DOWN_MS;
  await pollBridges(ctx);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].key, "bridge-down:p1");
  assert.equal(alerts[0].phoneId, "p1");
  assert.match(alerts[0].body, /not loaded/);

  // Same broken state another minute later: alert() is idempotent, but the
  // poll keeps asking for the same key rather than inventing new ones.
  clock.value += 60_000;
  await pollBridges(ctx);
  assert.equal(alerts.filter((entry) => entry.key === "bridge-down:p1").length, 2);

  ctx.run = async () => ({ code: 0, timedOut: false, stdout: RUNNING, stderr: "" });
  clock.value += 60_000;
  await pollBridges(ctx);
  assert.ok(cleared.includes("bridge-down:p1"));
});

test("map-down needs Bluetooth connected and MAP disconnected for 10 min", async () => {
  const home = await tmpHome();
  const clock = { value: Date.parse("2026-01-01T12:00:00.000Z") };
  await writeStatus(home, clock, { connected: false, connectedSince: null });
  const { ctx, state, alerts, cleared, calls } = makeCtx({
    home,
    clock,
    launchctl: { code: 0, timedOut: false, stdout: RUNNING, stderr: "" },
  });

  await pollBridges(ctx);
  assert.equal(state.phones[0].map.connected, false);
  assert.equal(alerts.length, 0);

  clock.value += MAP_DOWN_MS;
  // The real map-bridge rewrites its status every 30 s; keep it fresh so the
  // staleness rule does not turn `connected:false` into "unknown".
  await writeStatus(home, clock, { connected: false, connectedSince: null });
  await pollBridges(ctx);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].key, "map-down:p1");

  // Bluetooth drops: LeadFinder already owns the plain "phone off Bluetooth"
  // alert, so the hub clears its MAP-specific one.
  state.phones[0].bluetooth = { paired: true, connected: false, name: "Phone 1" };
  clock.value += 60_000;
  await writeStatus(home, clock, { connected: false, connectedSince: null });
  await pollBridges(ctx);
  assert.ok(cleared.includes("map-down:p1"));
  assert.equal(alerts.length, 1);
  assert.ok(calls.length >= 3);
});

test("a phone without a line has map=null and no launchctl call", async () => {
  const home = await tmpHome();
  const clock = { value: Date.now() };
  const { ctx, state, calls } = makeCtx({
    home,
    clock,
    launchctl: { code: 0, timedOut: false, stdout: RUNNING, stderr: "" },
  });
  ctx.config.phones[0].line = null;

  await pollBridges(ctx);
  assert.equal(state.phones[0].map, null);
  assert.deepEqual(calls, []);
});

test("restartBridge kickstarts the configured label", async () => {
  const home = await tmpHome();
  const clock = { value: Date.now() };
  const { ctx, calls } = makeCtx({
    home,
    clock,
    launchctl: { code: 0, timedOut: false, stdout: "", stderr: "" },
  });

  assert.deepEqual(await restartBridge(ctx, "p1"), { ok: true });
  assert.deepEqual(calls[0], [
    "launchctl",
    "kickstart",
    "-k",
    "gui/501/com.leadfinder.map-bridge.sac",
  ]);

  assert.deepEqual(await restartBridge(ctx, "nope"), { ok: false, error: "unknown phone" });
  ctx.config.phones[0].line = null;
  assert.deepEqual(await restartBridge(ctx, "p1"), {
    ok: false,
    error: "phone has no map-bridge line",
  });
});

test("restartBridge surfaces launchctl's error", async () => {
  const { ctx } = makeCtx({
    home: await tmpHome(),
    clock: { value: Date.now() },
    launchctl: { code: 113, timedOut: false, stdout: "", stderr: "Could not find service" },
  });
  assert.deepEqual(await restartBridge(ctx, "p1"), { ok: false, error: "Could not find service" });
});
