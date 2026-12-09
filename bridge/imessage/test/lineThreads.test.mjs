import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fetchRowsAfter, rowsToMessages } from "../lib/chatdb.mjs";
import { selectLineMessages } from "../lib/line-threads.mjs";

const LINE = "+19714803552"; // Portland 971
const PERSONAL = "+15414303372"; // Lukas's personal 541
const AGENT = "+15035550000";

// Apple-epoch nanoseconds; each value is one second after the previous one.
const BEFORE = 799_999_999_000_000_000;
const FIRST_TEXT = 800_000_000_000_000_000;
const REPLY = 800_000_001_000_000_000;
const LATER = 800_000_002_000_000_000;
const LATER_STILL = 800_000_003_000_000_000;

function sqlValue(value) {
  if (value == null) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

function tempChatDb(rows) {
  const dir = mkdtempSync(join(tmpdir(), "lf-line-thread-"));
  const dbPath = join(dir, "chat.db");
  const values = rows
    .map(
      (row, index) =>
        `(${index + 1}, ${sqlValue(row.guid)}, ${row.handleId ?? 1}, ${row.isFromMe ? 1 : 0}, ` +
        `${sqlValue(row.account)}, ${sqlValue(row.destination)}, 'body', NULL, ` +
        `${sqlValue(row.service ?? "iMessage")}, 0, ${row.date}, 0, 0, 0, 0)`,
    )
    .join(",\n");
  execFileSync("/usr/bin/sqlite3", [
    dbPath,
    `CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
     CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, style INTEGER);
     CREATE TABLE chat_message_join (message_id INTEGER, chat_id INTEGER);
     CREATE TABLE message (
       ROWID INTEGER PRIMARY KEY, guid TEXT, handle_id INTEGER,
       is_from_me INTEGER DEFAULT 0, account TEXT, destination_caller_id TEXT,
       text TEXT, attributedBody BLOB, service TEXT,
       cache_has_attachments INTEGER DEFAULT 0, date INTEGER,
       date_delivered INTEGER DEFAULT 0, error INTEGER DEFAULT 0,
       item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
     INSERT INTO handle (ROWID, id) VALUES
       (1, ${sqlValue(AGENT)}), (2, ${sqlValue("lukas@example.com")});
     INSERT INTO message (ROWID, guid, handle_id, is_from_me, account,
       destination_caller_id, text, attributedBody, service,
       cache_has_attachments, date, date_delivered, error, item_type,
       associated_message_type) VALUES
     ${values};`,
  ]);
  return { dir, dbPath };
}

/** The same path the bridge uses: chat.db rows -> messages -> line selection. */
async function selectedGuids(rows) {
  const { dir, dbPath } = tempChatDb(rows);
  try {
    const raw = await fetchRowsAfter(0, 200, { dbPath });
    const { messages } = rowsToMessages(raw);
    const selected = await selectLineMessages(messages, { expectedPhone: LINE, dbPath });
    return selected.map((message) => message.guid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("971 cold text then 541-tagged RCS reply and later 541 send are kept", async () => {
  const kept = await selectedGuids([
    { guid: "971-cold", isFromMe: 1, account: "E:lukas@example.com", destination: LINE, date: FIRST_TEXT },
    { guid: "541-reply", isFromMe: 0, account: "E:lukas@example.com", destination: PERSONAL, date: REPLY },
    { guid: "541-send", isFromMe: 1, account: "E:lukas@example.com", destination: PERSONAL, date: LATER },
  ]);
  assert.deepEqual(kept, ["971-cold", "541-reply", "541-send"]);
});

test("541 messages to the same handle before the first 971 text are dropped", async () => {
  const kept = await selectedGuids([
    { guid: "541-before", isFromMe: 1, account: "E:lukas@example.com", destination: PERSONAL, date: BEFORE },
    { guid: "971-cold", isFromMe: 1, account: "E:lukas@example.com", destination: LINE, date: FIRST_TEXT },
    { guid: "541-after", isFromMe: 0, account: "E:lukas@example.com", destination: PERSONAL, date: REPLY },
    // A later 971 send must not move the cutoff forward: the whole thread
    // starts at the first one, so the 541 reply above still belongs.
    { guid: "971-later", isFromMe: 1, account: "E:lukas@example.com", destination: LINE, date: LATER_STILL },
  ]);
  assert.deepEqual(kept, ["971-cold", "541-after", "971-later"]);
});

test("a handle the 971 never texted stays excluded", async () => {
  const kept = await selectedGuids([
    { guid: "541-only", isFromMe: 0, account: "E:lukas@example.com", destination: PERSONAL, date: FIRST_TEXT },
    { guid: "541-out", isFromMe: 1, account: "E:lukas@example.com", destination: PERSONAL, date: LATER },
  ]);
  assert.deepEqual(kept, []);
});

test("an SMS cold text in account starts the thread too", async () => {
  const kept = await selectedGuids([
    { guid: "971-sms", isFromMe: 1, account: `P:${LINE}`, destination: null, service: "SMS", date: FIRST_TEXT },
    { guid: "541-reply", isFromMe: 0, account: "E:lukas@example.com", destination: PERSONAL, service: "RCS", date: REPLY },
  ]);
  assert.deepEqual(kept, ["971-sms", "541-reply"]);
});

test("the cutoff compares old seconds-scale rows with nanosecond rows", async () => {
  const kept = await selectedGuids([
    // Old chat.db rows store Apple-epoch seconds, modern rows nanoseconds.
    { guid: "971-old", isFromMe: 1, account: "E:lukas@example.com", destination: LINE, date: 800_000_000 },
    { guid: "541-reply", isFromMe: 0, account: "E:lukas@example.com", destination: PERSONAL, date: REPLY },
  ]);
  assert.deepEqual(kept, ["971-old", "541-reply"]);
});

test("an email handle is excluded instead of failing the batch", async () => {
  const kept = await selectedGuids([
    { guid: "email-handle", handleId: 2, isFromMe: 0, account: "E:lukas@example.com", destination: LINE, date: FIRST_TEXT },
  ]);
  assert.deepEqual(kept, []);
});
