import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyResignState,
  createResignScheduler,
  isResigning,
  nextRunAt,
  parseProfileExpiration,
  resignPhone,
} from "../lib/resign.mjs";
import { createState } from "../lib/state.mjs";

const PROFILE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Name</key><string>WDA test</string>
  <key>ExpirationDate</key><date>2026-03-10T12:00:00Z</date>
</dict></plist>`;

const PROFILE_EXPIRY = "2026-03-10T12:00:00.000Z";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeHarness({
  phones = [{}],
  connected = true,
  autoReady = true,
  installOutput = "Installation complete\n",
  installDelayMs = 0,
  start = new Date(2026, 2, 4, 12, 0, 0),
} = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "lfhub-resign-"));
  const clock = { ms: start.getTime() };

  const keysDir = path.join(home, "keys");
  mkdirSync(path.join(keysDir, "account-1"), { recursive: true });
  writeFileSync(path.join(keysDir, "account-1", "key.pem"), "fake key");

  const configPhones = phones.map((phone, index) => ({
    id: phone.id ?? `p${index + 1}`,
    label: phone.label ?? `Phone ${index + 1}`,
    udid: phone.udid ?? `UDID-${index + 1}`,
    btAddress: null,
    line: "sac",
    signing: phone.signing ?? "free-apple-id",
    bundleId: phone.bundleId ?? `com.example.wda${index + 1}`,
    wdaPort: 8101 + index,
    mjpegPort: 9101 + index,
    paused: phone.paused ?? false,
  }));

  const config = {
    home,
    pmd: "/fake/pmd",
    plumesign: "/fake/plumesign",
    rcodesign: "/fake/rcodesign",
    plumeKeyGlob: keysDir,
    wdaApp: "/apps/WebDriverAgentRunner-Runner.app",
    resignHour: 1,
    phones: configPhones,
  };

  const state = createState(config, { now: new Date(clock.ms) });
  for (const phone of state.phones) {
    phone.usb.connected = typeof connected === "function" ? connected(phone.id) : connected;
    phone.usb.iosVersion = "17.4";
  }

  const alerts = [];
  const cleared = [];
  const calls = [];
  const installs = [];
  let installText = installOutput;
  let concurrent = 0;
  let maxConcurrent = 0;

  const ctx = {
    config,
    state,
    log: { info() {}, warn() {}, error() {} },
    run: async (cmd, args = [], options = {}) => {
      calls.push({ cmd, args, options });

      if (cmd === "security") {
        return { code: 0, stdout: PROFILE_PLIST, stderr: "", timedOut: false };
      }

      if (args[0] === "usbmux" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify(
            configPhones.map((phone, index) => ({
              Identifier: phone.udid,
              DeviceID: 40 + index,
              DeviceName: phone.label,
              ProductType: "iPhone13,3",
              ProductVersion: "17.4",
              ConnectionType: "USB",
            })),
          ),
          stderr: "",
          timedOut: false,
        };
      }

      if (args.includes("--register-and-install")) {
        const deviceId = Number(args[args.indexOf("--udid") + 1]);
        const target = configPhones[deviceId - 40] ?? configPhones[0];
        installs.push(target.id);
        assert.equal(isResigning(ctx, target.id), true);
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        if (installDelayMs) await sleep(installDelayMs);
        concurrent--;
        return { code: 0, stdout: installText, stderr: "", timedOut: false };
      }

      return { code: 0, stdout: "", stderr: "", timedOut: false };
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
  };

  if (autoReady) {
    ctx.wdaTick = async (phoneId) => {
      const phone = state.phones.find((item) => item.id === phoneId);
      if (phone) phone.wda.state = "ready";
    };
  }

  const phone = (id = "p1") => state.phones.find((item) => item.id === id);

  return {
    home,
    clock,
    ctx,
    state,
    config,
    alerts,
    cleared,
    calls,
    installs,
    phone,
    isResigning: (id) => isResigning(ctx, id),
    setInstallOutput: (value) => {
      installText = value;
    },
    getMaxConcurrent: () => maxConcurrent,
    advance: (ms) => {
      clock.ms += ms;
    },
    setClock: (date) => {
      clock.ms = date.getTime();
    },
    seedResignState: (data) => {
      const file = path.join(home, ".leadfinder-hub", "resign-state.json");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    },
    readResignState: () =>
      JSON.parse(readFileSync(path.join(home, ".leadfinder-hub", "resign-state.json"), "utf8")),
    installsFor: (id) => installs.filter((install) => install === id).length,
  };
}

test("nextRunAt: next local hour, across midnight", () => {
  const local = (...parts) => new Date(2026, 0, ...parts);

  assert.equal(
    nextRunAt(local(1, 0, 30), 1).getTime(),
    local(1, 1, 0, 0, 0).getTime(),
  );
  assert.equal(
    nextRunAt(local(1, 23, 30), 1).getTime(),
    local(2, 1, 0, 0, 0).getTime(),
  );
  // Exactly at the hour means tomorrow, never "now" (one run per day).
  assert.equal(
    nextRunAt(local(1, 1, 0, 0, 0), 1).getTime(),
    local(2, 1, 0, 0, 0).getTime(),
  );
});

test("nextRunAt: DST-agnostic local time (spring forward and fall back)", () => {
  // US DST 2026: 8 March (spring forward) and 1 November (fall back).
  const spring = nextRunAt(new Date(2026, 2, 8, 0, 30, 0), 1);
  assert.equal(spring.getFullYear(), 2026);
  assert.equal(spring.getMonth(), 2);
  assert.equal(spring.getDate(), 8);
  assert.equal(spring.getHours(), 1);
  assert.equal(spring.getMinutes(), 0);

  // 01:00 already passed (and exists twice on fall-back day): next day.
  const fall = nextRunAt(new Date(2026, 10, 1, 1, 30, 0), 1);
  assert.equal(fall.getDate(), 2);
  assert.equal(fall.getHours(), 1);

  // Hour 0 is valid too.
  const midnight = nextRunAt(new Date(2026, 2, 8, 0, 0, 0), 0);
  assert.equal(midnight.getDate(), 9);
  assert.equal(midnight.getHours(), 0);
});

test("parseProfileExpiration reads ExpirationDate from security cms output", () => {
  assert.equal(parseProfileExpiration(PROFILE_PLIST).toISOString(), PROFILE_EXPIRY);
  assert.equal(parseProfileExpiration("<plist></plist>"), null);
  assert.equal(parseProfileExpiration(""), null);
});

test("resignPhone: success runs the resign steps and records the profile expiry", async () => {
  const h = makeHarness();
  h.phone().wda.state = "starting";

  const result = await resignPhone(h.ctx, "p1", { reason: "test", readyTimeoutMs: 100, pollMs: 5 });

  assert.deepEqual(result, { ok: true, error: null });
  assert.equal(h.installsFor("p1"), 1);
  assert.equal(h.phone().resign.lastOk, true);
  assert.equal(h.phone().resign.profileExpiresAt, PROFILE_EXPIRY);
  assert.ok(h.cleared.includes("resign:p1"));
  assert.equal(h.isResigning("p1"), false);

  // Every Appendix A tool ran.
  const commands = h.calls.map((call) => call.cmd);
  assert.ok(commands.includes("cp"));
  assert.ok(commands.includes("zip"));
  assert.ok(commands.includes("codesign"));
  assert.ok(commands.includes("openssl"));
  assert.ok(commands.includes("security"));
  assert.equal(commands.filter((cmd) => cmd === "/fake/plumesign").length, 2);

  // Step 6 passes the usbmux numeric DeviceID, not the UDID.
  const install = h.calls.find((call) => call.args.includes("--register-and-install"));
  assert.equal(install.args[install.args.indexOf("--udid") + 1], "40");
  assert.equal(
    install.args[install.args.indexOf("--custom-identifier") + 1],
    "com.example.wda1",
  );

  // Work dir exists and the result is persisted for restarts.
  assert.ok(existsSync(path.join(h.home, ".leadfinder-hub", "resign", "p1")));
  const persisted = h.readResignState();
  assert.equal(persisted.p1.lastOk, true);
  assert.equal(persisted.p1.profileExpiresAt, PROFILE_EXPIRY);
  assert.ok(persisted.p1.lastAt);
});

test("resignPhone: plumesign without 'Installation complete' is a failure with an alert", async () => {
  const h = makeHarness({ installOutput: "Signed app, but the install did not finish\n" });

  const result = await resignPhone(h.ctx, "p1", { readyTimeoutMs: 50, pollMs: 5 });

  assert.equal(result.ok, false);
  assert.match(result.error, /Installation complete/);
  assert.equal(h.phone().resign.lastOk, false);
  assert.match(h.phone().resign.lastError, /Installation complete/);

  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "resign:p1");
  assert.equal(h.alerts[0].phoneId, "p1");
  assert.match(h.alerts[0].title, /Re-sign failed/);
  assert.match(h.alerts[0].body, /Installation complete/);

  const persisted = h.readResignState();
  assert.equal(persisted.p1.lastOk, false);
  assert.match(persisted.p1.lastError, /Installation complete/);
});

test("resignPhone: install succeeds but WDA not ready within 3 min → ok:false", async () => {
  const h = makeHarness({ autoReady: false });

  const result = await resignPhone(h.ctx, "p1", { readyTimeoutMs: 25, pollMs: 5 });

  assert.equal(result.ok, false);
  assert.equal(result.error, "installed but WebDriverAgent did not start");
  assert.equal(h.phone().resign.lastOk, false);
  assert.match(h.alerts[0].body, /WebDriverAgent did not start/);
});

test("resignPhone: only free-apple-id phones and only while on USB", async () => {
  const troll = makeHarness({ phones: [{ signing: "trollstore" }] });
  assert.deepEqual(await resignPhone(troll.ctx, "p1"), {
    ok: false,
    error: "phone is not signed with a free Apple ID",
  });

  const unplugged = makeHarness({ connected: false });
  assert.deepEqual(await resignPhone(unplugged.ctx, "p1"), {
    ok: false,
    error: "phone is not plugged in",
  });
});

test("resign queue: two phones re-sign one at a time", async () => {
  const h = makeHarness({
    phones: [{ id: "p1" }, { id: "p2" }],
    installDelayMs: 15,
  });

  const [first, second] = await Promise.all([
    resignPhone(h.ctx, "p1", { readyTimeoutMs: 200, pollMs: 5 }),
    resignPhone(h.ctx, "p2", { readyTimeoutMs: 200, pollMs: 5 }),
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(h.getMaxConcurrent(), 1);
  assert.deepEqual(h.installs.sort(), ["p1", "p2"]);
});

test("resign queue: the same phone is never queued twice", async () => {
  const h = makeHarness({ installDelayMs: 20 });

  const first = resignPhone(h.ctx, "p1", { readyTimeoutMs: 200, pollMs: 5 });
  // Give resignPhone a microtask to enqueue, then race a duplicate.
  const second = resignPhone(h.ctx, "p1", { readyTimeoutMs: 200, pollMs: 5 });

  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, false);
  assert.match(b.error, /already queued/);
  assert.equal(h.installsFor("p1"), 1);
});

test("scheduler: fires once per day at resignHour and not again", async () => {
  const h = makeHarness({ start: new Date(2026, 2, 4, 0, 50, 0) });
  // Last run 23h50m ago: not stale yet, so only the clock can fire it.
  h.seedResignState({
    p1: {
      lastAt: new Date(2026, 2, 3, 1, 0, 10).toISOString(),
      lastOk: true,
      lastError: null,
      profileExpiresAt: null,
    },
  });
  const scheduler = createResignScheduler(h.ctx);

  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 0);
  assert.equal(
    scheduler.getNextAt().getTime(),
    new Date(2026, 2, 4, 1, 0, 0).getTime(),
  );

  h.setClock(new Date(2026, 2, 4, 1, 0, 0));
  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 1);

  // A second tick at 01:00:30 must not re-run it.
  h.setClock(new Date(2026, 2, 4, 1, 0, 30));
  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 1);

  // Next day at 01:00: once more.
  h.setClock(new Date(2026, 2, 5, 1, 0, 0));
  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 2);
});

test("scheduler: catches up a missed 01:00 run at startup", async () => {
  const h = makeHarness({ start: new Date(2026, 2, 4, 15, 0, 0) });
  h.seedResignState({
    p1: {
      lastAt: new Date(2026, 2, 2, 15, 0, 0).toISOString(), // 48 h ago
      lastOk: true,
      lastError: null,
      profileExpiresAt: null,
    },
  });
  const scheduler = createResignScheduler(h.ctx);

  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 1);
});

test("scheduler: a recent run at startup is not repeated", async () => {
  const h = makeHarness({ start: new Date(2026, 2, 4, 15, 0, 0) });
  h.seedResignState({
    p1: {
      lastAt: new Date(2026, 2, 4, 13, 0, 0).toISOString(), // 2 h ago
      lastOk: true,
      lastError: null,
      profileExpiresAt: null,
    },
  });
  const scheduler = createResignScheduler(h.ctx);

  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 0);
});

test("scheduler: not plugged in at 01:00 alerts once and retries later", async () => {
  const h = makeHarness({ connected: false, start: new Date(2026, 2, 4, 1, 0, 0) });
  const scheduler = createResignScheduler(h.ctx);

  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 0);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].key, "resign:p1");
  assert.equal(h.alerts[0].body, "couldn't re-sign: not plugged in");

  // No duplicate alert on the next 30 s tick.
  h.advance(30_000);
  await scheduler.tick();
  assert.equal(h.alerts.length, 1);

  // Plugged in: the retry runs without waiting for tomorrow.
  h.phone().usb.connected = true;
  h.advance(10 * 60_000);
  await scheduler.tick();
  assert.equal(h.installsFor("p1"), 1);
  assert.ok(h.cleared.includes("resign:p1"));
});

test("scheduler: profile-expiring alert under 48 h and cleared on renewal", async () => {
  const h = makeHarness({ start: new Date(2026, 2, 4, 12, 0, 0) });
  h.seedResignState({
    p1: {
      lastAt: new Date(2026, 2, 3, 1, 0, 0).toISOString(),
      lastOk: true,
      lastError: null,
      profileExpiresAt: new Date(2026, 2, 5, 12, 0, 0).toISOString(), // 24 h away
    },
  });
  const scheduler = createResignScheduler(h.ctx);

  await scheduler.tick();
  assert.ok(h.alerts.some((alert) => alert.key === "profile-expiring:p1"));

  // Simulate a successful renewal, which clears the alert.
  const renewed = makeHarness({ start: new Date(2026, 2, 4, 12, 0, 0) });
  renewed.seedResignState({
    p1: {
      lastAt: new Date(2026, 2, 3, 1, 0, 0).toISOString(),
      lastOk: true,
      lastError: null,
      profileExpiresAt: new Date(2026, 2, 20, 12, 0, 0).toISOString(),
    },
  });
  renewed.ctx.state.alerts.push({
    key: "profile-expiring:p1",
    phoneId: "p1",
    title: "old",
    body: "old",
    since: null,
  });
  const secondScheduler = createResignScheduler(renewed.ctx);
  await secondScheduler.tick();
  assert.ok(renewed.cleared.includes("profile-expiring:p1"));
});

test("applyResignState copies persisted records onto the phones", () => {
  const h = makeHarness();
  applyResignState(h.ctx, {
    p1: {
      lastAt: "2026-03-03T01:00:00.000Z",
      lastOk: true,
      lastError: null,
      profileExpiresAt: PROFILE_EXPIRY,
    },
  });

  assert.equal(h.phone().resign.lastAt, "2026-03-03T01:00:00.000Z");
  assert.equal(h.phone().resign.lastOk, true);
  assert.equal(h.phone().resign.profileExpiresAt, PROFILE_EXPIRY);
  assert.equal(h.phone().resign.nextAt, nextRunAt(new Date(h.clock.ms), 1).toISOString());
});
