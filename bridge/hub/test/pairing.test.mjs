import assert from "node:assert/strict";
import test from "node:test";

import {
  btctlOutcome,
  classifyPairingAlert,
  macNameCandidates,
  normalizeBtAddress,
  pairPhone,
  pairingCodeFromText,
  parseLockdownBluetoothAddress,
  showNotifications,
} from "../lib/pairing.mjs";

const silent = { info() {}, warn() {}, error() {} };

const PAIRING_ALERT =
  "“Lukass-iMac” would like to pair with your iPhone. The code shown on both devices is 481516.";

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/** A fake `ctx.fetch` for one WDA. The handler returns [status, body] or null. */
function makeWda(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    let body;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const { pathname, port } = new URL(url);
    const call = { method, path: pathname, port, body };
    calls.push(call);
    const reply = handler(call);
    if (!reply) throw new Error(`unexpected WDA call: ${method} ${pathname}`);
    return response(reply[0], reply[1]);
  };
  return { fetch, calls };
}

function makeClock(stepMs = 500) {
  let at = Date.parse("2026-12-13T10:00:00.000Z");
  return () => {
    const value = new Date(at);
    at += stepMs;
    return value;
  };
}

function makeCtx({ wda, run, phone = {} } = {}) {
  const configPhone = {
    id: "p1",
    label: "Phone 1",
    udid: "00008101-0013554C3498801E",
    btAddress: "E8-A7-30-12-CF-D3",
    wdaPort: 8101,
    ...phone,
  };
  const statePhone = {
    id: "p1",
    label: "Phone 1",
    btAddress: configPhone.btAddress,
    wda: { state: "ready", wdaPort: configPhone.wdaPort },
  };

  let saves = 0;
  const ctx = {
    config: { btctl: "/fake/btctl", pmd: "/fake/pmd", phones: [configPhone] },
    state: { phones: [statePhone] },
    log: silent,
    run,
    fetch: wda?.fetch,
    sleep: async () => {},
    now: makeClock(),
    saveConfig: async () => {
      saves += 1;
    },
  };
  return { ctx, configPhone, statePhone, saves: () => saves };
}

/** WDA replies for Settings > Bluetooth plus one session. */
function settingsWda({ sessionId = "s1", alertText, onAccept = () => {} } = {}) {
  let polls = 0;
  return makeWda(({ method, path, body }) => {
    if (method === "POST" && path === "/session") {
      return [200, { value: { sessionId } }];
    }
    if (method === "POST" && path === `/session/${sessionId}/element`) {
      return [200, { value: { ELEMENT: "bt-cell" } }];
    }
    if (method === "POST" && path === `/session/${sessionId}/element/bt-cell/click`) {
      return [200, { value: null }];
    }
    if (method === "GET" && path === `/session/${sessionId}/alert/text`) {
      polls += 1;
      const text = typeof alertText === "function" ? alertText(polls) : alertText;
      if (!text) {
        return [500, { value: { error: "alert not found", message: "An alert is not currently present" } }];
      }
      return [200, { value: text }];
    }
    if (method === "POST" && path === `/session/${sessionId}/alert/accept`) {
      onAccept(body);
      return [200, { value: null }];
    }
    if (method === "POST" && path === "/wda/homescreen") return [200, { value: null }];
    if (method === "DELETE" && path === `/session/${sessionId}`) return [200, { value: null }];
    return null;
  });
}

test("pairPhone opens Settings, taps Pair and returns the code", async () => {
  const accepts = [];
  const wda = settingsWda({
    alertText: (poll) => (poll < 2 ? null : PAIRING_ALERT),
    onAccept: (body) => accepts.push(body),
  });

  const runs = [];
  const run = async (cmd, args, options) => {
    runs.push({ cmd, args, options });
    if (args[0] === "pair") {
      return {
        code: 0,
        timedOut: false,
        stdout: '{"ok":true}\n',
        stderr: "confirming pairing code 481516\n",
      };
    }
    throw new Error(`unexpected run: ${cmd} ${args.join(" ")}`);
  };

  const { ctx, statePhone } = makeCtx({ wda, run });
  const result = await pairPhone(ctx, "p1");

  assert.deepEqual(result, { ok: true, error: null, code: "481516" });
  assert.equal(statePhone.pairing.state, "ok");
  assert.equal(statePhone.pairing.error, null);
  assert.match(statePhone.pairing.at, /^2026-12-13T10:00:/);

  const session = wda.calls.find((call) => call.method === "POST" && call.path === "/session");
  assert.deepEqual(session.body, {
    capabilities: { alwaysMatch: { bundleId: "com.apple.Preferences" } },
  });
  assert.equal(session.port, "8101");
  assert.equal(
    wda.calls.some(
      (call) => call.method === "POST" && call.path === "/session/s1/element/bt-cell/click",
    ),
    true,
    "the Bluetooth cell is tapped",
  );

  assert.deepEqual(accepts, [{ name: "Pair" }]);

  const homeAt = wda.calls.findIndex((call) => call.path === "/wda/homescreen");
  const deleteAt = wda.calls.findIndex((call) => call.method === "DELETE");
  assert.ok(homeAt >= 0 && deleteAt > homeAt, "home is pressed before the session is dropped");

  const pairRun = runs.find((entry) => entry.args[0] === "pair");
  assert.deepEqual(pairRun.args, ["pair", "E8-A7-30-12-CF-D3"]);
  assert.equal(pairRun.options.timeoutMs, 90_000);
});

test("pairPhone accepts Forget Device and retries the pairing once", async () => {
  let sessions = 0;
  const accepts = [];
  const wda = makeWda(({ method, path, body }) => {
    if (method === "POST" && path === "/session") {
      sessions += 1;
      return [200, { value: { sessionId: `s${sessions}` } }];
    }
    if (method === "POST" && /^\/session\/s\d+\/element$/.test(path)) {
      return [200, { value: { ELEMENT: "bt-cell" } }];
    }
    if (method === "POST" && /\/element\/bt-cell\/click$/.test(path)) {
      return [200, { value: null }];
    }
    if (method === "GET" && /\/alert\/text$/.test(path)) {
      const sid = path.match(/s\d+/)[0];
      return sid === "s1"
        ? [200, { value: "Forget this device? “Lukass-iMac” is already paired." }]
        : [200, { value: PAIRING_ALERT }];
    }
    if (method === "POST" && /\/alert\/accept$/.test(path)) {
      accepts.push(body);
      return [200, { value: null }];
    }
    if (method === "POST" && path === "/wda/homescreen") return [200, { value: null }];
    if (method === "DELETE" && /^\/session\/s\d+$/.test(path)) return [200, { value: null }];
    return null;
  });

  let pairs = 0;
  const run = async (cmd, args) => {
    if (args[0] !== "pair") throw new Error(`unexpected run: ${cmd}`);
    pairs += 1;
    if (pairs === 1) {
      return {
        code: 1,
        timedOut: false,
        stdout: '{"ok":false,"error":"pairing failed (0x5)"}\n',
        stderr: "",
      };
    }
    return {
      code: 0,
      timedOut: false,
      stdout: '{"ok":true}\n',
      stderr: "confirming pairing code 481516\n",
    };
  };

  const { ctx, statePhone } = makeCtx({ wda, run });
  const result = await pairPhone(ctx, "p1");

  assert.deepEqual(result, { ok: true, error: null, code: "481516" });
  assert.equal(pairs, 2, "the whole pairing is retried exactly once");
  assert.equal(sessions, 2, "the retry re-opens Settings > Bluetooth");
  assert.deepEqual(accepts, [{ name: "Forget Device" }, { name: "Pair" }]);
  assert.equal(statePhone.pairing.state, "ok");
});

test("pairPhone reports btctl's failure and still cleans up", async () => {
  const wda = settingsWda({ alertText: PAIRING_ALERT });
  const run = async (cmd, args) => {
    assert.deepEqual(args, ["pair", "E8-A7-30-12-CF-D3"]);
    return {
      code: 1,
      timedOut: false,
      stdout: '{"ok":false,"error":"pairing failed (0x6)"}\n',
      stderr: "",
    };
  };

  const { ctx, statePhone } = makeCtx({ wda, run });
  const result = await pairPhone(ctx, "p1");

  assert.deepEqual(result, { ok: false, error: "pairing failed (0x6)", code: "481516" });
  assert.equal(statePhone.pairing.state, "failed");
  assert.equal(statePhone.pairing.error, "pairing failed (0x6)");

  assert.ok(wda.calls.some((call) => call.path === "/wda/homescreen"));
  assert.ok(wda.calls.some((call) => call.method === "DELETE" && call.path === "/session/s1"));
});

test("pairPhone needs WDA ready and touches nothing before that", async () => {
  const wda = settingsWda({ alertText: PAIRING_ALERT });
  const run = async () => {
    throw new Error("must not run");
  };
  const { ctx, statePhone } = makeCtx({ wda, run });
  statePhone.wda = { state: "starting", wdaPort: 8101 };

  const result = await pairPhone(ctx, "p1");

  assert.deepEqual(result, {
    ok: false,
    error: "WebDriverAgent not ready — pairing needs it to tap Pair on the phone",
    code: null,
  });
  assert.equal(statePhone.pairing, undefined);
  assert.equal(wda.calls.length, 0);
});

test("pairPhone reads a missing address from lockdown info and saves it", async () => {
  const wda = settingsWda({ alertText: PAIRING_ALERT });
  const runs = [];
  const run = async (cmd, args, options) => {
    runs.push({ cmd, args, options });
    if (args[0] === "lockdown") {
      return {
        code: 0,
        timedOut: false,
        stdout: `${JSON.stringify({
          DeviceName: "Phone 1",
          BluetoothAddress: "7c:24:99:de:73:56",
        })}\n`,
        stderr: "",
      };
    }
    if (args[0] === "pair") {
      return { code: 0, timedOut: false, stdout: '{"ok":true}\n', stderr: "" };
    }
    throw new Error(`unexpected run: ${cmd} ${args.join(" ")}`);
  };

  const { ctx, configPhone, statePhone, saves } = makeCtx({
    wda,
    run,
    phone: { btAddress: null },
  });

  const result = await pairPhone(ctx, "p1");

  assert.deepEqual(result, { ok: true, error: null, code: "481516" });
  assert.equal(configPhone.btAddress, "7C-24-99-DE-73-56");
  assert.equal(statePhone.btAddress, "7C-24-99-DE-73-56");
  assert.equal(saves(), 1);

  const lockdown = runs.find((entry) => entry.args[0] === "lockdown");
  assert.deepEqual(lockdown.args, ["lockdown", "info", "--udid", "00008101-0013554C3498801E"]);
  const pairRun = runs.find((entry) => entry.args[0] === "pair");
  assert.deepEqual(pairRun.args, ["pair", "7C-24-99-DE-73-56"]);
});

/** WDA replies for Settings > Bluetooth > the Mac's (i) page. */
function notificationsWda({ initial = "0" } = {}) {
  let on = initial === "1";
  let clicked = false;
  const calls = [];
  const wda = makeWda(({ method, path, body }) => {
    calls.push({ method, path, body });
    if (method === "POST" && path === "/session") {
      return [200, { value: { sessionId: "s1" } }];
    }
    if (method === "POST" && path === "/session/s1/element") {
      return [200, { value: { ELEMENT: "bt-cell" } }];
    }
    if (method === "POST" && path === "/session/s1/element/bt-cell/click") {
      return [200, { value: null }];
    }
    if (method === "POST" && path === "/session/s1/elements") {
      if (body?.using === "predicate string") {
        if (/XCUIElementTypeSwitch/.test(body.value)) {
          return [200, { value: [{ ELEMENT: "notif-switch" }] }];
        }
        if (/Lukass-iMac/.test(body.value)) {
          return [200, { value: [{ ELEMENT: "device-row" }] }];
        }
      }
      return [200, { value: [] }];
    }
    if (
      method === "POST" &&
      path === "/session/s1/element/device-row/elements" &&
      body?.using === "predicate string"
    ) {
      return [200, { value: [{ ELEMENT: "info-btn" }] }];
    }
    if (method === "GET" && path === "/session/s1/element/info-btn/attribute/label") {
      return [200, { value: "More Info" }];
    }
    if (method === "GET" && path === "/session/s1/element/notif-switch/attribute/label") {
      return [200, { value: "Show Notifications" }];
    }
    if (method === "GET" && path === "/session/s1/element/notif-switch/attribute/value") {
      return [200, { value: on ? "1" : "0" }];
    }
    if (method === "POST" && path === "/session/s1/element/info-btn/click") {
      return [200, { value: null }];
    }
    if (method === "POST" && path === "/session/s1/element/notif-switch/click") {
      clicked = true;
      on = true;
      return [200, { value: null }];
    }
    if (method === "POST" && path === "/wda/homescreen") return [200, { value: null }];
    if (method === "DELETE" && path === "/session/s1") return [200, { value: null }];
    return null;
  });
  return { wda, wasClicked: () => clicked };
}

test("showNotifications taps the (i) button and turns the switch on", async () => {
  const { wda, wasClicked } = notificationsWda({ initial: "0" });
  const { ctx } = makeCtx({ wda, run: async () => assert.fail("no commands") });

  const result = await showNotifications(ctx, "p1", { name: "Lukass-iMac" });

  assert.deepEqual(result, { ok: true, error: null, alreadyOn: false });
  assert.equal(wasClicked(), true);
  assert.ok(wda.calls.some((call) => call.path === "/session/s1/element/info-btn/click"));
  assert.ok(wda.calls.some((call) => call.path === "/wda/homescreen"));
});

test("showNotifications reports alreadyOn without clicking", async () => {
  const { wda, wasClicked } = notificationsWda({ initial: "1" });
  const { ctx } = makeCtx({ wda, run: async () => assert.fail("no commands") });

  const result = await showNotifications(ctx, "p1", { name: "Lukass-iMac" });

  assert.deepEqual(result, { ok: true, error: null, alreadyOn: true });
  assert.equal(wasClicked(), false);
});

test("showNotifications explains a missing Mac row", async () => {
  const wda = settingsWda({ alertText: "" });
  // No /elements route: the device row lookup comes back empty.
  const { ctx } = makeCtx({ wda, run: async () => assert.fail("no commands") });

  // settingsWda answers /elements with 500? It has no route, so makeWda throws;
  // findDeviceRow swallows that and finds nothing.
  const result = await showNotifications(ctx, "p1", { name: "Lukass-iMac" });

  assert.equal(result.ok, false);
  assert.match(result.error, /not found in Settings > Bluetooth/);
});

test("address helpers normalize, parse lockdown JSON and classify alerts", () => {
  assert.equal(normalizeBtAddress("7c:24:99:de:73:56"), "7C-24-99-DE-73-56");
  assert.equal(normalizeBtAddress("E8A73012CFD3"), "E8-A7-30-12-CF-D3");
  assert.equal(normalizeBtAddress("nope"), null);

  assert.equal(
    parseLockdownBluetoothAddress('{"BluetoothAddress":"7c:24:99:de:73:56"}'),
    "7C-24-99-DE-73-56",
  );
  assert.equal(
    parseLockdownBluetoothAddress('pmd: warning\n{"DeviceName":"x","Info":{"BluetoothAddress":"7c2499de7356"}}'),
    "7C-24-99-DE-73-56",
  );
  assert.equal(parseLockdownBluetoothAddress("{}"), null);
  assert.equal(parseLockdownBluetoothAddress("not json"), null);

  assert.equal(pairingCodeFromText(PAIRING_ALERT), "481516");
  assert.equal(pairingCodeFromText("confirming pairing code 481516"), "481516");
  assert.equal(pairingCodeFromText("no digits"), null);

  assert.equal(classifyPairingAlert(PAIRING_ALERT), "pair");
  assert.equal(classifyPairingAlert("Forget this device?"), "forget");
  assert.equal(classifyPairingAlert("Pairing Unsuccessful"), "unsuccessful");
  assert.equal(classifyPairingAlert(""), null);

  assert.deepEqual(btctlOutcome({ code: 0, stdout: '{"ok":true}\n', stderr: "" }), {
    ok: true,
    error: null,
    code: null,
  });
  assert.deepEqual(
    btctlOutcome({ code: 1, stdout: '{"ok":false,"error":"nope"}\n', stderr: "" }),
    { ok: false, error: "nope", code: null },
  );

  const names = macNameCandidates({ name: "Studio" }, "Lukass-iMac.local");
  assert.equal(names[0], "Studio");
  assert.ok(names.includes("Lukass-iMac"));
  assert.ok(names.includes("Lukass’s iMac"));
  assert.ok(names.includes("Lukas’s iMac"));
});
