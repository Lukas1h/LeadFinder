import assert from "node:assert/strict";
import test from "node:test";

import {
  connect,
  normalizeAddress,
  pair,
  parseBtctlList,
  parseSystemProfiler,
  pollBluetooth,
} from "../lib/bluetooth.mjs";

const silent = { info() {}, warn() {}, error() {} };

const profilerSample = {
  SPBluetoothDataType: [
    {
      device_connected: [{ "Lukas’s iPhone 12 Pro": { device_address: "E8:A7:30:12:CF:D3" } }],
      device_not_connected: [{ "iPhone (3)": { device_address: "60:7E:C9:C0:A1:48" } }],
    },
  ],
};

test("normalizeAddress ignores case and separators", () => {
  assert.equal(normalizeAddress("e8-a7-30-12-cf-d3"), "E8A73012CFD3");
  assert.equal(normalizeAddress("E8:A7:30:12:CF:D3"), "E8A73012CFD3");
  assert.equal(normalizeAddress("e8a73012cfd3"), "E8A73012CFD3");
});

test("parseBtctlList parses the plain JSON array", () => {
  const devices = parseBtctlList(
    JSON.stringify([
      { address: "E8-A7-30-12-CF-D3", name: "Lukas’s iPhone 12 Pro", connected: true, paired: true },
      { address: "60:7E:C9:C0:A1:48", name: "iPhone (3)", connected: false, paired: true },
    ]),
  );

  assert.deepEqual(devices, [
    { address: "E8-A7-30-12-CF-D3", name: "Lukas’s iPhone 12 Pro", connected: true, paired: true },
    { address: "60:7E:C9:C0:A1:48", name: "iPhone (3)", connected: false, paired: true },
  ]);
});

test("parseBtctlList tolerates log lines around the JSON and bad entries", () => {
  const devices = parseBtctlList(
    'btctl: warning: adapter busy\n[{"address":"AA-BB","name":"x","connected":false},{"nope":1}]\n',
  );
  assert.deepEqual(devices, [{ address: "AA-BB", name: "x", connected: false, paired: true }]);
  assert.deepEqual(parseBtctlList(""), []);
  assert.deepEqual(parseBtctlList("garbage"), []);
});

test("parseSystemProfiler handles connected and not-connected devices", () => {
  const devices = parseSystemProfiler(JSON.stringify(profilerSample));
  assert.deepEqual(devices, [
    { address: "E8:A7:30:12:CF:D3", name: "Lukas’s iPhone 12 Pro", connected: true, paired: true },
    { address: "60:7E:C9:C0:A1:48", name: "iPhone (3)", connected: false, paired: true },
  ]);

  assert.deepEqual(parseSystemProfiler(profilerSample), devices);
  assert.deepEqual(parseSystemProfiler("not json"), []);
  assert.deepEqual(parseSystemProfiler({}), []);
});

test("pollBluetooth matches by normalized address", async () => {
  const config = {
    btctl: "/fake/btctl",
    phones: [
      { id: "p1", btAddress: "e8a73012cfd3" },
      { id: "p2", btAddress: "60-7E-C9-C0-A1-48" },
      { id: "p3", btAddress: "AA-BB-CC-DD-EE-FF" },
    ],
  };
  const state = { phones: [{ id: "p1" }, { id: "p2" }, { id: "p3" }] };
  const calls = [];
  const ctx = {
    config,
    state,
    log: silent,
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return {
        code: 0,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify([
          { address: "E8-A7-30-12-CF-D3", name: "Twelve", connected: true, paired: true },
          { address: "60:7e:c9:c0:a1:48", name: "SE", connected: false, paired: true },
        ]),
      };
    },
  };

  await pollBluetooth(ctx);

  assert.deepEqual(calls, [["/fake/btctl", "list"]]);
  assert.deepEqual(state.phones[0].bluetooth, { paired: true, connected: true, name: "Twelve" });
  assert.deepEqual(state.phones[1].bluetooth, { paired: true, connected: false, name: "SE" });
  assert.equal(state.phones[2].bluetooth, null);
});

test("pollBluetooth falls back to system_profiler when btctl is missing", async () => {
  const config = { btctl: "/missing/btctl", phones: [{ id: "p1", btAddress: "E8-A7-30-12-CF-D3" }] };
  const state = { phones: [{ id: "p1" }] };
  const calls = [];
  const ctx = {
    config,
    state,
    log: silent,
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === config.btctl) {
        return { code: null, timedOut: false, stdout: "", stderr: "spawn btctl ENOENT" };
      }
      return {
        code: 0,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify(profilerSample),
      };
    },
  };

  await pollBluetooth(ctx);

  assert.deepEqual(calls, [
    ["/missing/btctl", "list"],
    ["system_profiler", "-json", "SPBluetoothDataType"],
  ]);
  assert.equal(state.phones[0].bluetooth.connected, true);
  assert.equal(state.phones[0].bluetooth.name, "Lukas’s iPhone 12 Pro");
});

test("pollBluetooth keeps the last state when both sources fail", async () => {
  const config = { btctl: "/missing/btctl", phones: [{ id: "p1", btAddress: "AA" }] };
  const state = { phones: [{ id: "p1", bluetooth: { paired: true, connected: true, name: "old" } }] };
  const ctx = {
    config,
    state,
    log: silent,
    run: async () => ({ code: null, timedOut: false, stdout: "", stderr: "ENOENT" }),
  };

  await pollBluetooth(ctx);
  assert.deepEqual(state.phones[0].bluetooth, { paired: true, connected: true, name: "old" });
});

test("connect and pair drive btctl with the configured paths", async () => {
  const calls = [];
  const ctx = {
    config: { btctl: "/fake/btctl", phones: [{ id: "p1", btAddress: "E8-A7-30-12-CF-D3" }] },
    state: { phones: [{ id: "p1" }] },
    log: silent,
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, timedOut: false, stdout: "", stderr: "" };
    },
  };

  assert.deepEqual(await connect(ctx, "p1"), { ok: true });
  assert.deepEqual(await pair(ctx, "60:7E:C9:C0:A1:48"), { ok: true });

  assert.deepEqual(calls, [
    ["/fake/btctl", "connect", "E8-A7-30-12-CF-D3"],
    ["/fake/btctl", "pair", "60:7E:C9:C0:A1:48"],
  ]);
});

test("connect reports unknown phones and command failures", async () => {
  const ctx = {
    config: { btctl: "/fake/btctl", phones: [{ id: "p1", btAddress: "AA" }, { id: "p2" }] },
    state: { phones: [] },
    log: silent,
    run: async () => ({ code: 1, timedOut: false, stdout: "", stderr: "Could not connect\nmore" }),
  };

  assert.deepEqual(await connect(ctx, "nope"), { ok: false, error: "unknown phone" });
  assert.deepEqual(await connect(ctx, "p2"), { ok: false, error: "phone has no btAddress" });
  assert.deepEqual(await connect(ctx, "p1"), { ok: false, error: "Could not connect" });
  assert.deepEqual(await pair(ctx, ""), { ok: false, error: "address is required" });
});
