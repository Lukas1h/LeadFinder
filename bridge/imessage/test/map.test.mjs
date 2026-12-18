import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildInboundMessage,
  inboundGuid,
  isIgnoredRecipient,
  normalizeHandle,
  outboundGuid,
  outboundRow,
  parseMapDatetime,
  truncateBody,
} from "../lib/map-messages.mjs";
import { MapClient } from "../lib/map-client.mjs";
import { loadConfig, MAP_BRIDGE_VERSION, runBridge, runJob, waitForPart } from "../map-bridge.mjs";

const FAKE_MAPD = fileURLToPath(new URL("./fake-mapd.mjs", import.meta.url));

const EXPECTED_PHONE = "+19168204640";

function silentLogger() {
  const lines = [];
  const push = (level) => (message) => lines.push({ level, message: String(message) });
  return { lines, info: push("info"), warn: push("warn"), error: push("error") };
}

function waitFor(emitter, event, predicate = () => true, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`timed out waiting for "${event}"`));
    }, timeoutMs);

    function onEvent(payload) {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(payload);
    }

    emitter.on(event, onEvent);
  });
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeSpawn(env = {}) {
  return (command, args, options = {}) =>
    spawn(process.execPath, [FAKE_MAPD, ...args], {
      ...options,
      env: { ...process.env, ...env },
    });
}

function inlineSpawn(script) {
  return (command, args, options = {}) => spawn(process.execPath, ["-e", script], options);
}

function stubApi({ fail = () => false } = {}) {
  const posts = [];
  return {
    posts,
    async post(endpoint, body) {
      posts.push({ endpoint, body });
      if (fail(endpoint, body)) return { ok: false, error: "stub failure", retryable: true };
      return { ok: true, status: 200, data: {} };
    },
  };
}

function stubClient(answer = () => ({ ok: true, handle: "ABCDEF0123456789" })) {
  return {
    connected: true,
    sent: [],
    async send(to, text) {
      this.sent.push({ to, text });
      return answer(to, text, this.sent.length);
    },
  };
}

// ---------------------------------------------------------------------------
// map-messages: pure helpers
// ---------------------------------------------------------------------------

test("parseMapDatetime reads the phone's local time", () => {
  const parsed = parseMapDatetime("20261211T174532");

  assert.ok(parsed instanceof Date);
  assert.equal(parsed.getFullYear(), 2026);
  assert.equal(parsed.getMonth(), 11); // December
  assert.equal(parsed.getDate(), 11);
  assert.equal(parsed.getHours(), 17);
  assert.equal(parsed.getMinutes(), 45);
  assert.equal(parsed.getSeconds(), 32);
  assert.equal(parsed.getTime(), new Date(2026, 11, 11, 17, 45, 32).getTime());

  assert.equal(parseMapDatetime("2026-12-11T17:45:32"), null);
  assert.equal(parseMapDatetime("20261211 174532"), null);
  assert.equal(parseMapDatetime("20261332T174532"), null); // month 13
  assert.equal(parseMapDatetime("20261211T256199"), null); // impossible time
  assert.equal(parseMapDatetime(""), null);
  assert.equal(parseMapDatetime(undefined), null);
});

test("inbound guids are stable and content-addressed", () => {
  const input = {
    expectedPhone: EXPECTED_PHONE,
    handle: "+15413750022",
    datetime: "20261211T174532",
    body: "Heyyy!!!",
  };

  const guid = inboundGuid(input);

  assert.match(guid, /^map-in:[0-9a-f]{40}$/);
  assert.equal(guid, inboundGuid({ ...input }));
  assert.notEqual(guid, inboundGuid({ ...input, body: "Heyyy!!" }));
  assert.notEqual(guid, inboundGuid({ ...input, handle: "+15413750023" }));
  assert.notEqual(guid, inboundGuid({ ...input, datetime: "20261211T174533" }));
});

test("handles normalise phones to E.164 and emails to lowercase e:-free", () => {
  assert.equal(normalizeHandle("+1 (541) 375-0022"), "+15413750022");
  assert.equal(normalizeHandle("5413750022"), "+15413750022");
  assert.equal(normalizeHandle("e:Lukas@X.com"), "lukas@x.com");
  assert.equal(normalizeHandle("E:Hi@Example.COM"), "hi@example.com");
  assert.equal(normalizeHandle("  "), null);
  assert.equal(normalizeHandle(undefined), null);
});

test("ignoreRecipients matches the line's own number or email", () => {
  const ignore = ["lukas@x.com", "+1 (916) 820-4640"];

  assert.equal(isIgnoredRecipient("e:lukas@x.com", ignore), true);
  assert.equal(isIgnoredRecipient("+19168204640", ignore), true);
  assert.equal(isIgnoredRecipient("e:other@x.com", ignore), false);
  assert.equal(isIgnoredRecipient("", ignore), false);
  assert.equal(isIgnoredRecipient("e:lukas@x.com", []), false);
});

test("buildInboundMessage shapes one strict server row", () => {
  const row = buildInboundMessage(
    {
      from: "+15413750022",
      recipient: "e:lukas@x.com",
      datetime: "20261211T174532",
      body: "Heyyy!!!",
    },
    { expectedPhone: EXPECTED_PHONE },
  );

  assert.deepEqual(row, {
    guid: inboundGuid({
      expectedPhone: EXPECTED_PHONE,
      handle: "+15413750022",
      datetime: "20261211T174532",
      body: "Heyyy!!!",
    }),
    handle: "+15413750022",
    direction: "in",
    body: "Heyyy!!!",
    service: null,
    hasAttachments: false,
    sentAt: new Date(2026, 11, 11, 17, 45, 32).toISOString(),
    deliveredAt: null,
    error: 0,
  });

  const email = buildInboundMessage(
    { from: "e:Someone@Example.com", datetime: "", body: "hi" },
    { expectedPhone: EXPECTED_PHONE, now: () => new Date("2026-12-11T00:00:00.000Z") },
  );
  assert.equal(email.handle, "someone@example.com");
  assert.equal(email.sentAt, "2026-12-11T00:00:00.000Z"); // fallback: now

  assert.equal(buildInboundMessage({ from: "", body: "x" }, { expectedPhone: EXPECTED_PHONE }), null);
  assert.equal(buildInboundMessage({ body: "x" }, { expectedPhone: EXPECTED_PHONE }), null);
});

test("outbound rows carry the job guid and the exact part text", () => {
  assert.equal(outboundGuid("job1", 0), "map-out:job1:0");
  assert.equal(outboundGuid("job1", 3), "map-out:job1:3");

  const sentAt = "2026-12-11T17:45:32.000Z";
  assert.deepEqual(
    outboundRow({
      guid: outboundGuid("job1", 2),
      handle: "+15413750022",
      body: "  exact  ",
      sentAt,
    }),
    {
      guid: "map-out:job1:2",
      handle: "+15413750022",
      direction: "out",
      body: "  exact  ",
      service: null,
      hasAttachments: false,
      sentAt,
      deliveredAt: null,
      error: 0,
    },
  );
});

test("truncateBody never logs more than 40 characters", () => {
  assert.equal(truncateBody("short"), "short");
  assert.equal(truncateBody(""), "");

  const long = "x".repeat(100);
  const preview = truncateBody(long);
  assert.equal(preview.length, 40);
  assert.ok(preview.endsWith("…"));
  assert.equal(truncateBody(long, 10).length, 10);
});

test("waitForPart stops as soon as the recipient replies", async () => {
  let checks = 0;
  const interruptedAt = 2;
  const result = await waitForPart({
    delayMs: 1_500,
    isInterrupted: () => {
      checks += 1;
      return checks > interruptedAt;
    },
    sleep: async () => {},
  });

  assert.deepEqual(result, { interrupted: true });
  assert.equal(checks, interruptedAt + 1);
});

// ---------------------------------------------------------------------------
// MapClient against the fake mapd
// ---------------------------------------------------------------------------

test("MapClient sends a bubble, answers ping and forwards mapd logs", async () => {
  const logger = silentLogger();
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    channel: 2,
    logger,
    spawnFn: fakeSpawn({ FAKE_NOISE: "1" }),
    respawnMs: 50,
  });

  try {
    const connected = waitFor(client, "status", (status) => status.connected === true);
    client.start();
    await connected;

    assert.equal(client.connected, true);

    const sent = await client.send("+15413750022", "hello");
    assert.equal(sent.ok, true);
    assert.match(sent.handle, /^[0-9A-F]+$/);

    const pong = await client.ping();
    assert.deepEqual(pong, { ok: true, connected: true });

    assert.ok(
      logger.lines.some(
        (line) => line.level === "info" && line.message.startsWith("mapd: fake-mapd:"),
      ),
      "stderr is forwarded as an info log",
    );
    assert.ok(
      logger.lines.some(
        (line) => line.level === "warn" && line.message.includes("non-JSON"),
      ),
      "non-JSON stdout lines are warned about, not parsed",
    );
  } finally {
    client.stop();
  }
});

test("MapClient reports send_failed as a value", async () => {
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger: silentLogger(),
    spawnFn: fakeSpawn(),
    respawnMs: 50,
  });

  try {
    const connected = waitFor(client, "status", (status) => status.connected === true);
    client.start();
    await connected;

    const result = await client.send("+15413750022", "please FAIL");
    assert.deepEqual(result, { ok: false, error: "fake send failed" });
  } finally {
    client.stop();
  }
});

test("MapClient markRead resolves ok and failure as values", async () => {
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger: silentLogger(),
    spawnFn: fakeSpawn(),
    respawnMs: 50,
  });

  try {
    const connected = waitFor(client, "status", (status) => status.connected === true);
    client.start();
    await connected;

    assert.deepEqual(await client.markRead("ABCDEF0123456789"), {
      ok: true,
      handle: "ABCDEF0123456789",
      code: "0xA0",
    });
    assert.deepEqual(await client.markRead("BADHANDLE"), {
      ok: false,
      error: "fake mark-read failed",
    });
    assert.deepEqual(await client.markRead(""), { ok: false, error: "handle required" });
  } finally {
    client.stop();
  }
});

test("MapClient refuses to write when the phone is not connected", async () => {
  let spawned = false;
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger: silentLogger(),
    spawnFn: (...args) => {
      spawned = true;
      return fakeSpawn()(...args);
    },
  });

  const result = await client.send("+15413750022", "hi");
  assert.deepEqual(result, { ok: false, error: "phone not connected" });
  assert.equal(spawned, false);
  assert.equal(client.connected, false);
});

test("MapClient turns a silent mapd into a timeout, never a rejection", async () => {
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger: silentLogger(),
    spawnFn: inlineSpawn(
      'process.stdout.write(JSON.stringify({ev:"status",connected:true})+"\\n");setInterval(()=>{},1000);',
    ),
  });

  try {
    const connected = waitFor(client, "status", (status) => status.connected === true);
    client.start();
    await connected;

    const result = await client.send("+15413750022", "hello", { timeoutMs: 100 });
    assert.deepEqual(result, { ok: false, error: "mapd timeout" });
  } finally {
    client.stop();
  }
});

test("MapClient respawns mapd after it exits, and stop() ends respawning", async () => {
  let spawns = 0;
  const logger = silentLogger();
  const statuses = [];
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger,
    respawnMs: 30,
    spawnFn: (...args) => {
      spawns += 1;
      return inlineSpawn(
        'process.stdout.write(JSON.stringify({ev:"status",connected:true})+"\\n");setTimeout(()=>process.exit(0),40);',
      )(...args);
    },
  });
  client.on("status", (status) => statuses.push(Boolean(status.connected)));

  try {
    const disconnected = waitFor(client, "status", (status) => status.connected === false);
    client.start();
    await disconnected;

    // The respawned child connects again.
    await waitUntil(() => statuses.filter(Boolean).length >= 2);
    assert.ok(spawns >= 2);

    await waitUntil(() => client.connected === false);
    client.stop();

    const afterStop = spawns;
    await sleep(150);
    assert.equal(spawns, afterStop);
    assert.ok(logger.lines.some((line) => line.message.includes("respawning")));
  } finally {
    client.stop();
  }
});

test("MapClient emits inbound events from mapd", async () => {
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger: silentLogger(),
    spawnFn: fakeSpawn({ FAKE_INBOUND: "1" }),
    respawnMs: 50,
  });

  try {
    const startedAt = Date.now();
    const inbound = waitFor(client, "inbound");
    client.start();
    const event = await inbound;

    assert.equal(event.ev, "inbound");
    assert.equal(event.from, "+15413750022");
    assert.equal(event.recipient, "e:lukas@x.com");
    assert.equal(event.datetime, "20261211T174532");
    assert.equal(event.body, "Heyyy!!!");
    assert.ok(Date.now() - startedAt >= 150);
  } finally {
    client.stop();
  }
});

// ---------------------------------------------------------------------------
// runJob against a stub ApiClient / client
// ---------------------------------------------------------------------------

test("runJob sends 3 parts, uploads 3 outbound rows and posts an ok result", async () => {
  const api = stubApi();
  const client = stubClient();
  const logger = silentLogger();

  const { result } = await runJob({
    job: {
      id: "jobA",
      kind: "auto_cold",
      to: "+1 (541) 375-0022",
      parts: ["one", "two", "three"],
      delays: [0, 10, 10],
    },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger,
    sleep: async () => {},
    now: () => new Date("2026-12-11T17:45:32.000Z"),
  });

  assert.deepEqual(result, {
    id: "jobA",
    ok: true,
    sentParts: 3,
    guids: ["map-out:jobA:0", "map-out:jobA:1", "map-out:jobA:2"],
  });

  assert.deepEqual(client.sent, [
    { to: "+15413750022", text: "one" },
    { to: "+15413750022", text: "two" },
    { to: "+15413750022", text: "three" },
  ]);

  const messagePosts = api.posts.filter((post) => post.endpoint === "messages");
  assert.equal(messagePosts.length, 3);
  for (const post of messagePosts) assert.equal(post.body.messages.length, 1);

  const rows = messagePosts.map((post) => post.body.messages[0]);
  assert.deepEqual(rows, [
    {
      guid: "map-out:jobA:0",
      handle: "+15413750022",
      direction: "out",
      body: "one",
      service: null,
      hasAttachments: false,
      sentAt: "2026-12-11T17:45:32.000Z",
      deliveredAt: null,
      error: 0,
    },
    {
      guid: "map-out:jobA:1",
      handle: "+15413750022",
      direction: "out",
      body: "two",
      service: null,
      hasAttachments: false,
      sentAt: "2026-12-11T17:45:32.000Z",
      deliveredAt: null,
      error: 0,
    },
    {
      guid: "map-out:jobA:2",
      handle: "+15413750022",
      direction: "out",
      body: "three",
      service: null,
      hasAttachments: false,
      sentAt: "2026-12-11T17:45:32.000Z",
      deliveredAt: null,
      error: 0,
    },
  ]);

  const resultPosts = api.posts.filter((post) => post.endpoint === "result");
  assert.equal(resultPosts.length, 1);
  assert.deepEqual(resultPosts[0].body, result);
});

test("runJob refuses an attachment job without sending anything", async () => {
  const api = stubApi();
  const client = stubClient();

  const { result } = await runJob({
    job: {
      id: "jobB",
      to: "+15413750022",
      parts: ["one"],
      attachments: [{ url: "https://example.test/a.jpg", name: "a.jpg" }],
    },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
  });

  assert.deepEqual(result, {
    id: "jobB",
    ok: false,
    error: "attachments not supported over Bluetooth",
  });
  assert.equal(client.sent.length, 0);
  assert.equal(api.posts.filter((post) => post.endpoint === "messages").length, 0);
  assert.deepEqual(
    api.posts.filter((post) => post.endpoint === "result").map((post) => post.body),
    [result],
  );
});

test("runJob reports ok+interrupted when a later part fails", async () => {
  const api = stubApi();
  const client = stubClient((to, text, count) =>
    count === 1 ? { ok: true, handle: "AAAA" } : { ok: false, error: "phone not connected" },
  );

  const { result } = await runJob({
    job: {
      id: "jobC",
      to: "+15413750022",
      parts: ["one", "two", "three"],
      delays: [0, 10, 10],
    },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
    sleep: async () => {},
  });

  assert.deepEqual(result, {
    id: "jobC",
    ok: true,
    interrupted: true,
    sentParts: 1,
    error: "send failed: phone not connected",
    guids: ["map-out:jobC:0"],
  });
  assert.equal(client.sent.length, 2); // part 1 and the failed part 2
  assert.equal(api.posts.filter((post) => post.endpoint === "messages").length, 1);
});

test("runJob fails the job when part 1 fails", async () => {
  const api = stubApi();
  const client = stubClient(() => ({ ok: false, error: "mapd timeout" }));

  const { result } = await runJob({
    job: { id: "jobD", to: "+15413750022", parts: ["one", "two"], delays: [0, 10] },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
  });

  assert.deepEqual(result, { id: "jobD", ok: false, error: "send failed: mapd timeout" });
  assert.equal(client.sent.length, 1);
  assert.equal(api.posts.filter((post) => post.endpoint === "messages").length, 0);
});

test("runJob rejects an invalid job but still reports it", async () => {
  const api = stubApi();
  const client = stubClient();

  const missingTo = await runJob({
    job: { id: "jobE", to: "not a phone", parts: ["one"] },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
  });
  assert.deepEqual(missingTo.result, { id: "jobE", ok: false, error: "invalid job" });

  const emptyParts = await runJob({
    job: { id: "jobF", to: "+15413750022", parts: [] },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
  });
  assert.deepEqual(emptyParts.result, { id: "jobF", ok: false, error: "invalid job" });

  assert.equal(client.sent.length, 0);
  assert.equal(api.posts.filter((post) => post.endpoint === "messages").length, 0);
  assert.equal(api.posts.filter((post) => post.endpoint === "result").length, 2);
});

test("runJob stops before part 2 when the recipient replies mid-job", async () => {
  const api = stubApi();
  const client = stubClient();

  const { result } = await runJob({
    job: { id: "jobG", to: "+15413750022", parts: ["one", "two"], delays: [0, 500] },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
    sleep: async () => {},
    isInterrupted: () => client.sent.length >= 1,
  });

  assert.deepEqual(result, {
    id: "jobG",
    ok: true,
    interrupted: true,
    sentParts: 1,
    guids: ["map-out:jobG:0"],
  });
  assert.equal(client.sent.length, 1);
  assert.equal(api.posts.filter((post) => post.endpoint === "messages").length, 1);
});

test("runJob queues a result that could not be posted", async () => {
  const api = stubApi({ fail: (endpoint) => endpoint === "result" });
  const pendingResults = [];

  await runJob({
    job: { id: "jobH", to: "+15413750022", parts: ["one"] },
    client: stubClient(),
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
    pendingResults,
  });

  assert.equal(pendingResults.length, 1);
  assert.equal(pendingResults[0].id, "jobH");
  assert.equal(pendingResults[0].ok, true);
});

test("runJob in dry-run never sends or posts", async () => {
  const api = stubApi();
  const client = {
    connected: true,
    sent: [],
    async send() {
      this.sent.push("called");
      return { ok: true, handle: "AAAA" };
    },
  };

  const { result } = await runJob({
    job: { id: "jobI", to: "+15413750022", parts: ["one", "two"], delays: [0, 10] },
    client,
    api,
    config: { expectedPhone: EXPECTED_PHONE },
    logger: silentLogger(),
    dryRun: true,
    sleep: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(client.sent.length, 0);
  assert.equal(api.posts.length, 0);
});

// ---------------------------------------------------------------------------
// Status file (phone hub, SPEC appendix B)
// ---------------------------------------------------------------------------

test("runBridge writes the status file and rewrites it on disconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lf-map-status-"));
  const logger = silentLogger();
  const client = new MapClient({
    mapdPath: "fake-mapd",
    address: "E8-A7-30-12-CF-D3",
    logger,
    spawnFn: fakeSpawn(),
    respawnMs: 50,
  });

  try {
    const configPath = writeConfig(dir, {}, ".leadfinder-map-sac.json");
    const config = await loadConfig(configPath);
    const statusPath = config.statusPath;

    assert.equal(statusPath, join(dir, ".leadfinder-map-sac-status.json"));

    const readStatus = () => JSON.parse(readFileSync(statusPath, "utf8"));

    // once: connect to the fake mapd, one heartbeat/next pass, then exit.
    const code = await runBridge({
      config,
      configPath,
      statePath: config.statePath,
      logger,
      client,
      api: stubApi(),
      once: true,
    });
    assert.equal(code, 0);

    // The fake mapd reports `connected: true` immediately.
    await waitUntil(() => existsSync(statusPath) && readStatus().connected === true);

    const connected = readStatus();
    assert.equal(connected.connected, true);
    assert.equal(connected.line, "sac");
    assert.equal(connected.pid, process.pid);
    assert.equal(connected.version, MAP_BRIDGE_VERSION);
    assert.ok(connected.connectedSince);
    assert.equal(connected.lastDisconnectAt, null);
    assert.equal(connected.lastError, null);
    assert.equal(connected.snapshot, null);
    assert.ok(!Number.isNaN(Date.parse(connected.updatedAt)));
    assert.equal(statSync(statusPath).mode & 0o777, 0o600);

    // The phone drops: the bridge's status listener must rewrite the file.
    client.emit("status", { connected: false, error: "channel closed by phone" });
    await waitUntil(() => {
      try {
        return readStatus().connected === false;
      } catch {
        return false;
      }
    });

    const dropped = readStatus();
    assert.equal(dropped.connected, false);
    assert.equal(dropped.connectedSince, null);
    assert.ok(dropped.lastDisconnectAt);
    assert.equal(dropped.lastError, "channel closed by phone");
  } finally {
    client.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function writeConfig(dir, overrides = {}, fileName = "line.json") {
  const configPath = join(dir, fileName);
  writeFileSync(
    configPath,
    JSON.stringify({
      url: "https://example.test/",
      token: "t".repeat(32),
      expectedPhone: EXPECTED_PHONE,
      btAddress: "E8-A7-30-12-CF-D3",
      mapdPath: "/opt/leadfinder/mapd",
      ...overrides,
    }),
  );
  return configPath;
}

test("loadConfig validates a line and derives the default state path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lf-map-config-"));

  try {
    const configPath = writeConfig(dir);
    const config = await loadConfig(configPath);

    assert.equal(MAP_BRIDGE_VERSION, "map-1.3.0");
    assert.equal(config.url, "https://example.test");
    assert.equal(config.expectedPhone, EXPECTED_PHONE);
    assert.equal(config.btAddress, "E8-A7-30-12-CF-D3");
    assert.equal(config.channel, 2);
    assert.equal(config.mapdPath, "/opt/leadfinder/mapd");
    assert.equal(config.statePath, join(dir, "line-state.json"));
    // Not a `.leadfinder-map-<line>.json` file, so there is no line key.
    assert.equal(config.statusPath, join(dir, "line-status.json"));
    assert.equal(config.line, null);
    assert.deepEqual(config.ignoreRecipients, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig honours channel, statePath and ignoreRecipients", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lf-map-config-"));

  try {
    const configPath = writeConfig(dir, {
      channel: 4,
      statePath: join(dir, "custom-state.json"),
      statusPath: join(dir, "custom-status.json"),
      ignoreRecipients: ["e:lukas@x.com", " "],
    });
    const config = await loadConfig(configPath);

    assert.equal(config.channel, 4);
    assert.equal(config.statePath, join(dir, "custom-state.json"));
    assert.equal(config.statusPath, join(dir, "custom-status.json"));
    assert.deepEqual(config.ignoreRecipients, ["e:lukas@x.com"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig gives clear errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lf-map-config-"));

  try {
    await assert.rejects(() => loadConfig(join(dir, "missing.json")), /config file not found/);

    const shortToken = writeConfig(dir, { token: "short" });
    await assert.rejects(() => loadConfig(shortToken), /at least 32/);

    const badPhone = writeConfig(dir, { expectedPhone: "nope" });
    await assert.rejects(() => loadConfig(badPhone), /E\.164/);

    const noMapd = writeConfig(dir, { mapdPath: "" });
    await assert.rejects(() => loadConfig(noMapd), /mapdPath/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
