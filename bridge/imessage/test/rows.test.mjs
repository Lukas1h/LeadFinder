import test from "node:test";
import assert from "node:assert/strict";

import { rowsToMessages, sameHandle } from "../lib/chatdb.mjs";

const baseRow = {
  rowId: 1,
  guid: "guid-1",
  handle: "+19168204640",
  isFromMe: 0,
  text: "hello",
  attributedBody: "",
  service: "iMessage",
  hasAttachments: 0,
  date: 800_000_000, // seconds since 2001 (2026)
  dateDelivered: 0,
  error: 0,
  itemType: 0,
  associatedMessageType: 0,
  isGroup: 0,
};

test("maps a normal row to the bridge message shape", () => {
  const { messages, lastRowId } = rowsToMessages([{ ...baseRow }]);
  assert.equal(lastRowId, 1);
  assert.equal(messages.length, 1);
  assert.deepEqual(
    { ...messages[0], sentAt: undefined },
    {
      guid: "guid-1",
      handle: "+19168204640",
    lineCallerId: null,
    lineAccount: null,
      direction: "in",
      body: "hello",
      service: "iMessage",
      hasAttachments: false,
      sentAt: undefined,
      deliveredAt: null,
      error: 0,
    },
  );
  assert.equal(messages[0].sentAt.startsWith("2026-"), true);
});

test("skips system rows, tapbacks, group chats and missing handles, but advances past them", () => {
  const rows = [
    { ...baseRow, rowId: 1 },
    { ...baseRow, rowId: 2, itemType: 1 }, // group rename
    { ...baseRow, rowId: 3, associatedMessageType: 2000 }, // tapback
    { ...baseRow, rowId: 4, handle: null }, // group/system with no handle
    { ...baseRow, rowId: 5, isGroup: 1 }, // group chat
    { ...baseRow, rowId: 6, guid: null }, // unusable guid
    { ...baseRow, rowId: 7, guid: "guid-7", isFromMe: 1, error: 22, hasAttachments: 1 },
  ];

  const { messages, lastRowId } = rowsToMessages(rows);
  assert.equal(lastRowId, 7);
  assert.deepEqual(messages.map((message) => message.guid), ["guid-1", "guid-7"]);
  assert.equal(messages[1].direction, "out");
  assert.equal(messages[1].error, 22);
  assert.equal(messages[1].hasAttachments, true);
});

test("handle comparison tolerates formatting, and emails are case-insensitive", () => {
  assert.equal(sameHandle("+1 (916) 820-4640", "+19168204640"), true);
  assert.equal(sameHandle("9168204640", "+19168204640"), true);
  assert.equal(sameHandle("+19168204641", "+19168204640"), false);
  assert.equal(sameHandle("Bob@Example.com", "bob@example.com"), true);
});
