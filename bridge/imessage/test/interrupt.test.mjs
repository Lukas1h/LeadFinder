import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { countInboundAfter } from "../lib/chatdb.mjs";
import { INTERRUPT_POLL_MS, waitBeforePart } from "../lib/interrupt.mjs";

function recorder() {
  const sleeps = [];
  return {
    sleeps,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
}

test("polls about every 700 ms and checks once more right before the part", async () => {
  assert.equal(INTERRUPT_POLL_MS, 700);

  const { sleeps, sleep } = recorder();
  let checks = 0;
  const result = await waitBeforePart({
    delayMs: 3000,
    startRow: 42,
    recipient: "+15035550000",
    sleep,
    countInbound: async (startRow, recipient) => {
      checks += 1;
      assert.equal(startRow, 42);
      assert.equal(recipient, "+15035550000");
      return 0;
    },
  });

  assert.deepEqual(result, { interrupted: false });
  assert.deepEqual(sleeps, [700, 700, 700, 700, 200]);
  assert.equal(checks, 6); // at 0, 700, 1400, 2100, 2800 and 3000 ms
});

test("stops at once when the recipient has already replied", async () => {
  const { sleeps, sleep } = recorder();
  const result = await waitBeforePart({
    delayMs: 5000,
    startRow: 1,
    recipient: "+15035550000",
    sleep,
    countInbound: async () => 1,
  });

  assert.deepEqual(result, { interrupted: true });
  assert.deepEqual(sleeps, []);
});

test("stops as soon as a reply lands during the pause", async () => {
  const { sleeps, sleep } = recorder();
  let calls = 0;
  const result = await waitBeforePart({
    delayMs: 3000,
    startRow: 1,
    recipient: "+15035550000",
    sleep,
    countInbound: async () => {
      calls += 1;
      return calls >= 3 ? 1 : 0;
    },
  });

  assert.deepEqual(result, { interrupted: true });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [700, 700]);
});

test("a part with no delay is still checked once, right before sending", async () => {
  const { sleeps, sleep } = recorder();
  let checks = 0;
  const result = await waitBeforePart({
    delayMs: 0,
    startRow: 1,
    recipient: "+15035550000",
    sleep,
    countInbound: async () => {
      checks += 1;
      return 0;
    },
  });

  assert.deepEqual(result, { interrupted: false });
  assert.equal(checks, 1);
  assert.deepEqual(sleeps, []);
});

test("a chat.db read error does not drop the job", async () => {
  const { sleeps, sleep } = recorder();
  const errors = [];
  const result = await waitBeforePart({
    delayMs: 700,
    startRow: 1,
    recipient: "+15035550000",
    sleep,
    countInbound: async () => {
      throw new Error("database is locked");
    },
    onError: (err) => errors.push(err.message),
  });

  assert.deepEqual(result, { interrupted: false });
  assert.deepEqual(sleeps, [700]);
  assert.deepEqual(errors, ["database is locked", "database is locked"]);
});

function tempChatDb() {
  const dir = mkdtempSync(join(tmpdir(), "lf-inbound-"));
  const dbPath = join(dir, "chat.db");
  execFileSync("/usr/bin/sqlite3", [
    dbPath,
    `CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
     CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER,
       is_from_me INTEGER DEFAULT 0);
     INSERT INTO handle (ROWID, id) VALUES
       (1, '+15035550000'), (2, '+15035550001');
     INSERT INTO message (ROWID, handle_id, is_from_me) VALUES
       (1, 1, 1), (2, 1, 0), (3, 2, 0), (4, 1, 1);`,
  ]);
  return { dir, dbPath };
}

test("chat.db reader counts only new inbound rows from the recipient", async () => {
  const { dir, dbPath } = tempChatDb();
  try {
    assert.equal(await countInboundAfter(0, "+15035550000", { dbPath }), 1);
    assert.equal(await countInboundAfter(1, "+1 (503) 555-0000", { dbPath }), 1);
    assert.equal(await countInboundAfter(2, "+15035550000", { dbPath }), 0);
    assert.equal(await countInboundAfter(0, "+15035550001", { dbPath }), 1);
    await assert.rejects(() => countInboundAfter(-1, "+15035550000", { dbPath }));
    await assert.rejects(() => countInboundAfter(0, "not-a-phone", { dbPath }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
