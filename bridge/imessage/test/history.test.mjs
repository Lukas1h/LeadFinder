import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { countMessagesWithPhone, fetchRecentOutboundTo } from "../lib/chatdb.mjs";

function tempChatDb() {
  const dir = mkdtempSync(join(tmpdir(), "lf-history-"));
  const dbPath = join(dir, "chat.db");
  execFileSync("/usr/bin/sqlite3", [
    dbPath,
    `CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
     CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER,
       is_from_me INTEGER DEFAULT 0, error INTEGER DEFAULT 0,
       account TEXT, destination_caller_id TEXT);
     INSERT INTO handle (ROWID, id) VALUES
       (1, '+15035550000'), (2, '+15035550001'), (3, '+15035550002');
     INSERT INTO message (handle_id, is_from_me, error) VALUES
       (1, 0, 0), (1, 1, 0), (1, 1, 22), (2, 1, 22);
     INSERT INTO message (handle_id, is_from_me, error, account, destination_caller_id) VALUES
       (3, 1, 0, 'E:lukas@example.com', '+19714803552');`,
  ]);
  return { dir, dbPath };
}

test("undelivered outbound attempts do not count as Messages history", async () => {
  const { dir, dbPath } = tempChatDb();
  try {
    // One inbound and one delivered outbound count; the failed iMessage doesn't.
    assert.equal(await countMessagesWithPhone("+15035550000", { dbPath }), 2);
    // Only a failed attempt: no history, so a retry is allowed.
    assert.equal(await countMessagesWithPhone("+1 503-555-0001", { dbPath }), 0);
    // The outbound rows identify the number that owns the thread.
    const latest = await fetchRecentOutboundTo("+15035550002", { dbPath });
    assert.equal(latest[0]?.destinationCallerId, "+19714803552");
    assert.equal(latest[0]?.account, "E:lukas@example.com");
    assert.deepEqual(await fetchRecentOutboundTo("+15035550009", { dbPath }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
