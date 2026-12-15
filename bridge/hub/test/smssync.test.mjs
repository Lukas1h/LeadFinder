import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  appleDateToIso,
  applySmsSyncState,
  backupErrorText,
  createSmsSyncScheduler,
  loadSmsSyncState,
  mapMessageRows,
  nextRunAt,
  parseManifestFileId,
  parseSqliteJson,
  runSmsSync,
  smsDbPathFromManifest,
  smsSyncSince,
  toAppleNs,
} from "../lib/smssync.mjs";
import { createState } from "../lib/state.mjs";

const MANIFEST_ID = "3d0d7e5fb2ce288813306e4d4636395e047a3d28";

function response(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function ok(stdout = "") {
  return { code: 0, stdout, stderr: "", timedOut: false };
}

function appleNs(iso) {
  return (Date.parse(iso) / 1000 - 978307200) * 1e9;
}

function attributedHex(text) {
  const bytes = Buffer.from(text, "utf8");
  assert.ok(bytes.length < 0x80);
  return Buffer.concat([
    Buffer.from("NSString", "utf8"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b, bytes.length]),
    bytes,
  ]).toString("hex");
}

function makeHarness({
  phones = [{}],
  connected = true,
  start = new Date(2026, 11, 14, 12, 0, 0),
  rows = [],
  runHandler,
  fetchHandler,
} = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "lfhub-smssync-"));
  const clock = { ms: start.getTime() };

  const configPhones = phones.map((phone, index) => ({
    id: phone.id ?? `p${index + 1}`,
    label: phone.label ?? `Phone ${index + 1}`,
    udid: phone.udid ?? `UDID-${index + 1}`,
    signing: "free-apple-id",
    paused: phone.paused ?? false,
    line: "sac",
    btAddress: null,
    bundleId: null,
    wdaPort: 8100 + index,
    mjpegPort: 9100 + index,
  }));

  const config = {
    home,
    url: "http://leadfinder.test",
    token: "test-token",
    pmd: "/fake/pmd",
    sqlite3: "/fake/sqlite3",
    smsBackupDir: path.join(home, ".leadfinder-hub", "backups"),
    smsSyncSince: "2026-12-14T00:00:00-08:00",
    smsSyncDays: 7,
    smsSyncHour: 3,
    phones: configPhones,
  };

  const state = createState(config, { now: new Date(clock.ms) });
  for (const phone of state.phones) {
    phone.usb.connected = typeof connected === "function" ? connected(phone.id) : connected;
  }

  const calls = [];
  const posts = [];
  const sleeps = [];
  const logs = [];
  const copiedChecks = [];
  let customRows = rows;

  function defaultRun(cmd, args) {
    if (args[0] === "backup2" && args[1] === "backup") {
      const udid = args[args.indexOf("--udid") + 1];
      const backupDir = args[args.length - 1];
      const dir = path.join(backupDir, udid, MANIFEST_ID.slice(0, 2));
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, MANIFEST_ID), "fake sms db");
      return ok("");
    }
    if (String(args[0]).endsWith("Manifest.db?immutable=1")) return ok(`${MANIFEST_ID}\n`);
    if (args[0] === "-json") {
      const copyPath = args[1];
      copiedChecks.push({
        copyPath,
        exists: existsSync(copyPath),
        content: existsSync(copyPath) ? readFileSync(copyPath, "utf8") : null,
        sql: args[2],
      });
      return ok(Array.isArray(customRows) && customRows.length ? JSON.stringify(customRows) : "");
    }
    return ok("");
  }

  const ctx = {
    config,
    state,
    log: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
      error: (message) => logs.push(message),
    },
    run: async (cmd, args = [], options = {}) => {
      calls.push({ cmd, args, options });
      if (typeof runHandler === "function") {
        const custom = await runHandler({ cmd, args, options, calls });
        if (custom !== undefined) return custom;
      }
      return defaultRun(cmd, args);
    },
    fetch: async (url, options = {}) => {
      const body = JSON.parse(options.body);
      const post = { url, method: options.method, headers: options.headers, body };
      posts.push(post);
      if (typeof fetchHandler === "function") {
        const custom = await fetchHandler(post, posts.length);
        if (custom !== undefined) return custom;
      }
      return response({
        ok: true,
        checked: 0,
        matched: 0,
        missing: 0,
        newMissing: 0,
        failedDelivery: 0,
        skippedNonAgent: 0,
      });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    saveConfig: async () => {},
    now: () => new Date(clock.ms),
  };

  const phone = (id = "p1") => state.phones.find((item) => item.id === id);
  const backupCalls = () =>
    calls.filter((call) => call.args[0] === "backup2" && call.args[1] === "backup");

  return {
    home,
    clock,
    config,
    ctx,
    state,
    calls,
    posts,
    sleeps,
    logs,
    copiedChecks,
    phone,
    backupCalls,
    setRows: (value) => {
      customRows = value;
    },
    advance: (ms) => {
      clock.ms += ms;
    },
    setClock: (date) => {
      clock.ms = date.getTime();
    },
    seedState: (data) => {
      const file = path.join(home, ".leadfinder-hub", "smssync-state.json");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    },
  };
}

test("appleDateToIso: nanoseconds, seconds, zero/null and the 1e12 cutoff", () => {
  const iso = "2026-12-14T10:00:00.000Z";
  assert.equal(appleDateToIso(appleNs(iso)), iso);
  assert.equal(appleDateToIso(appleNs(iso) / 1e9), iso);
  // 1e12 is already nanoseconds (1000 s after the Apple epoch).
  assert.equal(appleDateToIso(1e12), "2001-01-01T00:16:40.000Z");
  assert.equal(appleDateToIso(978307200), "2032-01-02T00:00:00.000Z");
  assert.equal(appleDateToIso(1), "2001-01-01T00:00:01.000Z");
  assert.equal(appleDateToIso(0), null);
  assert.equal(appleDateToIso(null), null);
  assert.equal(appleDateToIso(undefined), null);
});

test("toAppleNs converts Date to Apple nanoseconds", () => {
  assert.equal(toAppleNs(new Date("2001-01-01T00:00:00.000Z")), "0");
  assert.equal(toAppleNs(new Date("2001-01-01T00:00:01.000Z")), "1000000000");
  const date = new Date("2026-12-14T10:00:00.000Z");
  assert.equal(toAppleNs(date), String(BigInt(Math.trunc(appleNs(date.toISOString())))));
});

test("smsSyncSince takes the later of smsSyncSince and now - smsSyncDays", () => {
  const config = { smsSyncSince: "2026-12-14T00:00:00-08:00", smsSyncDays: 7 };
  assert.equal(
    smsSyncSince(new Date("2026-12-16T00:00:00Z"), config).toISOString(),
    new Date("2026-12-14T08:00:00Z").toISOString(),
  );
  assert.equal(
    smsSyncSince(new Date("2026-12-30T00:00:00Z"), config).toISOString(),
    new Date("2026-12-23T00:00:00Z").toISOString(),
  );
  assert.equal(
    smsSyncSince(new Date("2026-12-16T00:00:00Z"), {}).toISOString(),
    new Date("2026-12-14T08:00:00Z").toISOString(),
  );
});

test("parseManifestFileId and smsDbPathFromManifest derive the sms.db path", () => {
  assert.equal(parseManifestFileId(`\n ${MANIFEST_ID}\n`), MANIFEST_ID);
  assert.equal(parseManifestFileId(""), null);
  assert.equal(
    smsDbPathFromManifest("/backups", "UDID-1", `${MANIFEST_ID}\n`),
    path.join("/backups", "UDID-1", "3d", MANIFEST_ID),
  );
  assert.equal(smsDbPathFromManifest("/backups", "UDID-1", ""), null);
});

test("parseSqliteJson treats empty output as an empty array", () => {
  assert.deepEqual(parseSqliteJson(""), []);
  assert.deepEqual(parseSqliteJson("  \n"), []);
  assert.deepEqual(parseSqliteJson('[{"guid":"g1"}]'), [{ guid: "g1" }]);
});

test("mapMessageRows skips group chats, missing handles and duplicate guids, and decodes attributedBody", () => {
  const at = "2026-12-14T10:00:00.000Z";
  const base = appleNs(at);
  const rows = [
    {
      guid: "g1",
      is_from_me: 0,
      date: base,
      date_delivered: 0,
      service: "iMessage",
      error: 0,
      text: "hello",
      ab: null,
      cache_has_attachments: 0,
      handle: "+15550100",
      style: 45,
    },
    {
      guid: "g2",
      is_from_me: 0,
      date: base + 1e9,
      date_delivered: 0,
      service: "iMessage",
      error: 0,
      text: "group message",
      ab: null,
      cache_has_attachments: 0,
      handle: "+15550100",
      style: 43,
    },
    {
      guid: "g3",
      is_from_me: 0,
      date: base + 2e9,
      date_delivered: 0,
      service: "iMessage",
      error: 0,
      text: "no handle",
      ab: null,
      cache_has_attachments: 0,
      handle: null,
      style: 45,
    },
    {
      guid: "g1",
      is_from_me: 0,
      date: base,
      date_delivered: 0,
      service: "iMessage",
      error: 0,
      text: "duplicate join",
      ab: null,
      cache_has_attachments: 0,
      handle: "+15550100",
      style: 45,
    },
    {
      guid: "g4",
      is_from_me: 1,
      date: base + 1e9,
      date_delivered: base + 2e9,
      service: "SMS",
      error: 22,
      text: null,
      ab: attributedHex("Decoded body"),
      cache_has_attachments: 1,
      handle: "jane@example.com",
      style: 45,
    },
    {
      guid: "g5",
      is_from_me: 0,
      date: base + 3e9,
      date_delivered: null,
      service: null,
      error: null,
      text: "",
      ab: null,
      cache_has_attachments: 0,
      handle: "+15550101",
      style: 45,
    },
  ];

  const mapped = mapMessageRows(rows);
  assert.equal(mapped.length, 3);

  assert.deepEqual(mapped[0], {
    guid: "g1",
    handle: "+15550100",
    direction: "in",
    text: "hello",
    at,
    deliveredAt: null,
    service: "iMessage",
    error: 0,
    hasAttachments: false,
  });
  assert.deepEqual(mapped[1], {
    guid: "g4",
    handle: "jane@example.com",
    direction: "out",
    text: "Decoded body",
    at: "2026-12-14T10:00:01.000Z",
    deliveredAt: "2026-12-14T10:00:02.000Z",
    service: "SMS",
    error: 22,
    hasAttachments: true,
  });
  assert.equal(mapped[2].guid, "g5");
  assert.equal(mapped[2].text, null);
  assert.equal(mapped[2].deliveredAt, null);
  assert.equal(mapped[2].service, null);
  assert.equal(mapped[2].error, 0);
});

test("backupErrorText strips ANSI and keeps the last 300 chars", () => {
  const result = {
    stdout: "",
    stderr: `\x1b[31m${"a".repeat(350)}FAIL-TAIL\x1b[0m`,
  };
  const text = backupErrorText(result);
  assert.equal(text.length, 300);
  assert.ok(text.endsWith("FAIL-TAIL"));
  assert.equal(text.includes("\x1b"), false);
});

test("runSmsSync: success backs up, copies sms.db to a temp dir, maps rows and POSTs", async () => {
  const at = "2026-12-14T10:00:00.000Z";
  const rows = [
    {
      guid: "g1",
      is_from_me: 0,
      date: appleNs(at),
      date_delivered: 0,
      service: "iMessage",
      error: 0,
      text: "Secret message body",
      ab: null,
      cache_has_attachments: 0,
      handle: "+15550123",
      style: 45,
    },
  ];
  const reply = {
    ok: true,
    checked: 1,
    matched: 1,
    missing: 0,
    newMissing: 0,
    failedDelivery: 0,
    skippedNonAgent: 0,
  };
  const h = makeHarness({
    rows,
    fetchHandler: async () => response(reply),
  });
  const startedAt = new Date(h.clock.ms).toISOString();

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.deepEqual(result, { ok: true, error: null });

  // Backup command, timeout and backup dir.
  const backup = h.backupCalls()[0];
  assert.equal(backup.cmd, "/fake/pmd");
  assert.deepEqual(backup.args, [
    "backup2",
    "backup",
    "--udid",
    "UDID-1",
    "--only",
    "sms",
    h.config.smsBackupDir,
  ]);
  assert.equal(backup.options.timeoutMs, 3 * 60 * 60_000);

  // Manifest query + sms query against the temp copy.
  const manifestCall = h.calls.find((call) => String(call.args[0]).endsWith("Manifest.db?immutable=1"));
  assert.equal(manifestCall.cmd, "/fake/sqlite3");
  assert.equal(
    manifestCall.args[0],
    `file:${path.join(h.config.smsBackupDir, "UDID-1", "Manifest.db")}?immutable=1`,
  );
  assert.match(manifestCall.args[1], /relativePath='Library\/SMS\/sms\.db'/);

  assert.equal(h.copiedChecks.length, 1);
  assert.equal(h.copiedChecks[0].exists, true);
  assert.equal(h.copiedChecks[0].content, "fake sms db");
  assert.match(h.copiedChecks[0].copyPath, /\.leadfinder-hub[/\\]tmp[/\\]sms-/);
  assert.ok(h.copiedChecks[0].sql.includes(`m.date >= ${toAppleNs(new Date("2026-12-14T00:00:00-08:00"))}`));

  // Temp dir is removed after the query.
  const tmpDir = path.join(h.home, ".leadfinder-hub", "tmp");
  assert.deepEqual(readdirSync(tmpDir), []);

  // POST body.
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, "http://leadfinder.test/api/hub/v1/sms-sync");
  assert.equal(h.posts[0].method, "POST");
  assert.equal(h.posts[0].headers.Authorization, "Bearer test-token");
  assert.equal(h.posts[0].body.phoneId, "p1");
  assert.equal(h.posts[0].body.udid, "UDID-1");
  assert.equal(h.posts[0].body.ok, true);
  assert.equal(h.posts[0].body.backupStartedAt, startedAt);
  assert.equal(h.posts[0].body.backupFinishedAt, startedAt);
  assert.equal(h.posts[0].body.since, new Date("2026-12-14T00:00:00-08:00").toISOString());
  assert.equal(h.posts[0].body.messages.length, 1);
  assert.equal(h.posts[0].body.messages[0].text, "Secret message body");

  // State + persisted record.
  const smsSync = h.phone().smsSync;
  assert.equal(smsSync.state, "idle");
  assert.equal(smsSync.lastOk, true);
  assert.equal(smsSync.lastError, null);
  assert.deepEqual(smsSync.lastResult, reply);
  assert.equal(smsSync.nextAt, nextRunAt(new Date(h.clock.ms), 3).toISOString());
  const persisted = JSON.parse(
    readFileSync(path.join(h.home, ".leadfinder-hub", "smssync-state.json"), "utf8"),
  );
  assert.equal(persisted.p1.lastOk, true);
  assert.deepEqual(persisted.p1.lastResult, reply);

  // Logs carry counts only, never message text or phone numbers.
  for (const line of h.logs) {
    assert.equal(line.includes("Secret message body"), false);
    assert.equal(line.includes("+15550123"), false);
  }
});

test("runSmsSync: backup failure POSTs ok:false with the ANSI-stripped stderr tail", async () => {
  const reply = { ok: true, checked: 0, matched: 0, missing: 0, newMissing: 0, failedDelivery: 0, skippedNonAgent: 0 };
  const h = makeHarness({
    runHandler: ({ args }) =>
      args[0] === "backup2"
        ? { code: 2, stdout: "", stderr: `\x1b[31m${"a".repeat(350)}FAIL-TAIL\x1b[0m`, timedOut: false }
        : undefined,
    fetchHandler: async () => response(reply),
  });
  const startedAt = new Date(h.clock.ms).toISOString();

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, false);
  assert.equal(h.posts.length, 1);
  const body = h.posts[0].body;
  assert.equal(body.ok, false);
  assert.equal(body.phoneId, "p1");
  assert.equal(body.udid, "UDID-1");
  assert.equal(body.messages.length, 0);
  assert.equal(body.error.length, 300);
  assert.ok(body.error.endsWith("FAIL-TAIL"));
  assert.equal(body.error.includes("\x1b"), false);
  assert.equal(body.backupStartedAt, startedAt);
  assert.equal(body.backupFinishedAt, startedAt);
  assert.equal(body.since, new Date("2026-12-14T00:00:00-08:00").toISOString());

  const smsSync = h.phone().smsSync;
  assert.equal(smsSync.state, "idle");
  assert.equal(smsSync.lastOk, false);
  assert.equal(smsSync.lastError, body.error);
  assert.deepEqual(smsSync.lastResult, reply);
  assert.equal(h.copiedChecks.length, 0);
});

test("runSmsSync: a backup timeout with no output reports a failure", async () => {
  const h = makeHarness({
    runHandler: ({ args }) =>
      args[0] === "backup2"
        ? { code: null, stdout: "", stderr: "", timedOut: true }
        : undefined,
  });

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, false);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].body.ok, false);
  assert.equal(h.posts[0].body.error, "backup timed out");
});

test("runSmsSync: manifest failure after a good backup POSTs ok:false", async () => {
  const h = makeHarness({
    runHandler: ({ args }) =>
      String(args[0]).endsWith("Manifest.db?immutable=1")
        ? { code: 1, stdout: "", stderr: "no Manifest.db here", timedOut: false }
        : undefined,
  });

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, false);
  assert.equal(h.posts.length, 1);
  const body = h.posts[0].body;
  assert.equal(body.ok, false);
  assert.match(body.error, /manifest query failed/);
  assert.match(body.error, /no Manifest.db here/);
  assert.deepEqual(body.messages, []);
  assert.equal(h.phone().smsSync.lastOk, false);
  assert.equal(h.phone().smsSync.lastError, body.error);
});

test("runSmsSync: a failed success POST retries 3 times 1 min apart, then succeeds", async () => {
  let attempts = 0;
  const reply = { ok: true, checked: 0, matched: 0, missing: 0, newMissing: 0, failedDelivery: 0, skippedNonAgent: 0 };
  const h = makeHarness({
    fetchHandler: async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error("network down");
      return response(reply);
    },
  });

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, true);
  assert.equal(attempts, 3);
  assert.deepEqual(h.sleeps, [60_000, 60_000]);
  assert.equal(h.posts.length, 3);
  assert.ok(h.posts.every((post) => post.body.ok === true));
  assert.deepEqual(h.phone().smsSync.lastResult, reply);
});

test("runSmsSync: a POST that fails all retries gives up without sending a failure body", async () => {
  let attempts = 0;
  const h = makeHarness({
    fetchHandler: async () => {
      attempts += 1;
      throw new Error("network down");
    },
  });

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, false);
  assert.equal(attempts, 4);
  assert.deepEqual(h.sleeps, [60_000, 60_000, 60_000]);
  assert.equal(h.posts.length, 4);
  assert.ok(h.posts.every((post) => post.body.ok === true));
  assert.equal(h.phone().smsSync.lastOk, false);
  assert.equal(h.phone().smsSync.lastError, "post failed: network down");
  assert.equal(h.phone().smsSync.lastResult, null);
});

test("runSmsSync: a failure report POST is retried too", async () => {
  let attempts = 0;
  const reply = { ok: true };
  const h = makeHarness({
    runHandler: ({ args }) =>
      args[0] === "backup2"
        ? { code: 1, stdout: "", stderr: "boom", timedOut: false }
        : undefined,
    fetchHandler: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary");
      return response(reply);
    },
  });

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, false);
  assert.equal(attempts, 2);
  assert.deepEqual(h.sleeps, [60_000]);
  assert.equal(h.posts[1].body.ok, false);
  assert.equal(h.posts[1].body.error, "boom");
  assert.equal(h.phone().smsSync.lastOk, false);
  assert.equal(h.phone().smsSync.lastError, "boom");
  assert.deepEqual(h.phone().smsSync.lastResult, reply);
});

test("runSmsSync waits while the phone is re-signing", async () => {
  let checks = 2;
  const h = makeHarness();
  const baseSleep = h.ctx.sleep;
  h.ctx.sleep = async (ms) => {
    await baseSleep(ms);
    if (checks > 0) checks -= 1;
  };
  h.ctx.isResigning = () => checks > 0;

  const result = await runSmsSync(h.ctx, "p1", { reason: "test" });

  assert.equal(result.ok, true);
  assert.deepEqual(h.sleeps, [5_000, 5_000]);
  assert.equal(h.backupCalls().length, 1);
});

test("runSmsSync runs one phone at a time across the hub", async () => {
  let active = 0;
  let maxConcurrent = 0;
  const order = [];
  const h = makeHarness({
    phones: [{ id: "p1" }, { id: "p2" }],
    fetchHandler: async (post) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      order.push(post.body.phoneId);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return response({
        ok: true,
        checked: 0,
        matched: 0,
        missing: 0,
        newMissing: 0,
        failedDelivery: 0,
        skippedNonAgent: 0,
      });
    },
  });

  const [first, second] = await Promise.all([
    runSmsSync(h.ctx, "p1", { reason: "test" }),
    runSmsSync(h.ctx, "p2", { reason: "test" }),
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ["p1", "p2"]);
  assert.equal(h.phone("p1").smsSync.state, "idle");
  assert.equal(h.phone("p2").smsSync.state, "idle");
});

test("nextRunAt: next local hour, across midnight and DST-safe", () => {
  const local = (...parts) => new Date(2026, 0, ...parts);
  assert.equal(nextRunAt(local(1, 0, 30), 3).getTime(), local(1, 3, 0, 0, 0).getTime());
  assert.equal(nextRunAt(local(1, 23, 30), 3).getTime(), local(2, 3, 0, 0, 0).getTime());
  assert.equal(nextRunAt(local(1, 3, 0, 0, 0), 3).getTime(), local(2, 3, 0, 0, 0).getTime());
  assert.equal(nextRunAt(local(1, 2, 30, 0), 0).getHours(), 0);
});

test("scheduler: fires once per day at smsSyncHour, next run tomorrow", async () => {
  const start = new Date(2026, 11, 14, 2, 50, 0);
  const h = makeHarness({ start });
  // Last run 1 h ago: not stale, so only the 3:00 clock can fire it.
  h.seedState({
    p1: {
      lastAt: new Date(start.getTime() - 60 * 60_000).toISOString(),
      lastOk: true,
      lastError: null,
      lastResult: { missing: 0 },
    },
  });
  const scheduler = createSmsSyncScheduler(h.ctx);

  await scheduler.tick();
  assert.equal(h.backupCalls().length, 0);
  assert.equal(scheduler.getNextAt().getTime(), new Date(2026, 11, 14, 3, 0, 0).getTime());

  h.setClock(new Date(2026, 11, 14, 3, 0, 0));
  await scheduler.tick();
  assert.equal(h.backupCalls().length, 1);
  assert.equal(h.phone().smsSync.lastOk, true);
  assert.equal(scheduler.getNextAt().getTime(), new Date(2026, 11, 15, 3, 0, 0).getTime());

  h.setClock(new Date(2026, 11, 14, 3, 0, 30));
  await scheduler.tick();
  assert.equal(h.backupCalls().length, 1);

  h.setClock(new Date(2026, 11, 15, 3, 0, 0));
  await scheduler.tick();
  assert.equal(h.backupCalls().length, 2);
});

test("scheduler: catches up stale phones 5 min after startup", async () => {
  const start = new Date(2026, 11, 14, 15, 0, 0);
  const h = makeHarness({ phones: [{ id: "p1" }, { id: "p2" }], start });
  const oldLastAt = new Date(start.getTime() - 30 * 60 * 60_000).toISOString();
  const recentLastAt = new Date(start.getTime() - 2 * 60 * 60_000).toISOString();
  h.seedState({
    p1: { lastAt: oldLastAt, lastOk: true, lastError: null, lastResult: null },
    p2: { lastAt: recentLastAt, lastOk: true, lastError: null, lastResult: null },
  });
  const scheduler = createSmsSyncScheduler(h.ctx);

  await scheduler.tick();
  assert.equal(h.backupCalls().length, 0);

  h.advance(4 * 60_000);
  await scheduler.tick();
  assert.equal(h.backupCalls().length, 0);

  h.advance(60_000);
  await scheduler.tick();
  assert.equal(h.backupCalls().length, 1);
  const udid = h.backupCalls()[0].args[h.backupCalls()[0].args.indexOf("--udid") + 1];
  assert.equal(udid, "UDID-1");
  assert.equal(h.phone("p1").smsSync.lastOk, true);
  assert.equal(h.phone("p2").smsSync.lastAt, recentLastAt);

  h.advance(60_000);
  await scheduler.tick();
  assert.equal(h.backupCalls().length, 1);
});

test("scheduler: skips paused/unplugged phones and retries an unplugged one once plugged in", async () => {
  const start = new Date(2026, 11, 14, 2, 59, 30);
  const h = makeHarness({
    phones: [{ id: "p1" }, { id: "p2" }, { id: "p3", paused: true }],
    connected: (id) => id !== "p2",
    start,
  });
  const scheduler = createSmsSyncScheduler(h.ctx);

  await scheduler.tick();
  h.setClock(new Date(2026, 11, 14, 3, 0, 0));
  await scheduler.tick();

  const backupUdids = () =>
    h
      .backupCalls()
      .map((call) => call.args[call.args.indexOf("--udid") + 1]);
  assert.deepEqual(backupUdids(), ["UDID-1"]);

  h.phone("p2").usb.connected = true;
  h.setClock(new Date(2026, 11, 14, 3, 0, 30));
  await scheduler.tick();
  assert.deepEqual(backupUdids(), ["UDID-1", "UDID-2"]);
});

test("scheduler: requestSmsSync validates and queues a manual check immediately", async () => {
  const h = makeHarness({
    phones: [{ id: "p1" }, { id: "p2" }],
    connected: (id) => id !== "p1",
  });
  const scheduler = createSmsSyncScheduler(h.ctx);

  assert.deepEqual(scheduler.requestSmsSync("nope"), {
    ok: false,
    error: "unknown phone",
  });
  assert.deepEqual(scheduler.requestSmsSync("p1"), {
    ok: false,
    error: "phone is not plugged in",
  });

  assert.deepEqual(scheduler.requestSmsSync("p2"), { ok: true, started: true });
  assert.equal(h.phone("p2").smsSync.state, "queued");

  for (
    let i = 0;
    i < 200 && (!h.phone("p2").smsSync.lastAt || h.phone("p2").smsSync.state !== "idle");
    i += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(h.phone("p2").smsSync.state, "idle");
  assert.equal(h.phone("p2").smsSync.lastOk, true);
  assert.equal(h.backupCalls().length, 1);
});

test("applySmsSyncState merges persisted records and computes nextAt", async () => {
  const h = makeHarness({ start: new Date(2026, 11, 14, 12, 0, 0) });
  const record = {
    lastAt: "2026-12-13T03:00:00.000Z",
    lastOk: false,
    lastError: "boom",
    lastResult: { missing: 2 },
  };
  applySmsSyncState(h.ctx, { p1: record });

  assert.equal(h.phone().smsSync.state, "idle");
  assert.equal(h.phone().smsSync.lastAt, record.lastAt);
  assert.equal(h.phone().smsSync.lastOk, false);
  assert.equal(h.phone().smsSync.lastError, "boom");
  assert.deepEqual(h.phone().smsSync.lastResult, { missing: 2 });
  assert.equal(h.phone().smsSync.nextAt, nextRunAt(new Date(h.clock.ms), 3).toISOString());

  const empty = makeHarness();
  assert.deepEqual(await loadSmsSyncState(empty.ctx), {});
});

test("runSmsSync restarts the phone's WDA after the backup, whether it succeeded or not", async () => {
  const reply = { ok: true, checked: 0, matched: 0, missing: 0, newMissing: 0, failedDelivery: 0, skippedNonAgent: 0 };
  for (const backupCode of [0, 2]) {
    const restarts = [];
    const h = makeHarness({
      runHandler: ({ args }) =>
        args[0] === "backup2" && backupCode !== 0
          ? { code: backupCode, stdout: "", stderr: "boom", timedOut: false }
          : undefined,
      fetchHandler: async () => response(reply),
    });
    h.ctx.restartWda = async (phoneId, reason) => restarts.push({ phoneId, reason });
    await runSmsSync(h.ctx, "p1", { reason: "test" });
    assert.deepEqual(restarts, [{ phoneId: "p1", reason: "after text-check backup" }]);
  }
});
