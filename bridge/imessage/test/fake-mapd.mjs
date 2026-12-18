#!/usr/bin/env node
// Fake mapd for the map bridge tests.
//
// Speaks the same line-delimited JSON protocol as the real helper:
//   - status connected at start (and to stderr one startup log line)
//   - answers send with `sent` (random hex handle) or, when the text contains
//     "FAIL", with `send_failed`
//   - answers ping with pong
//   - emits one inbound event after 200 ms when FAKE_INBOUND is set
//   - writes a non-JSON stdout line when FAKE_NOISE is set, so the client's
//     "ignore non-JSON" path is exercised
//
// It is not a test file itself: `map.test.mjs` spawns it with
// `process.execPath` through a small spawnFn wrapper.

import { randomBytes } from "node:crypto";
import process from "node:process";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);

function argValue(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  return value === undefined ? fallback : value;
}

const address = argValue("--addr", "");
const channel = argValue("--channel", "2");

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

process.stderr.write(`fake-mapd: addr=${address} channel=${channel}\n`);

emit({ ev: "status", connected: true });

if (process.env.FAKE_NOISE) {
  process.stdout.write("this line is not json\n");
}

if (process.env.FAKE_INBOUND) {
  setTimeout(() => {
    emit({
      ev: "inbound",
      handle: "C5A402CC8C036FA",
      from: "+15413750022",
      name: "Hu",
      recipient: "e:lukas@x.com",
      datetime: "20261211T174532",
      body: "Heyyy!!!",
      type: "SMS_GSM",
    });
  }, 200);
}

const lines = createInterface({ input: process.stdin });

lines.on("line", (line) => {
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    return; // a real mapd would log and ignore too
  }

  if (command?.cmd === "ping") {
    emit({ ev: "pong", req: command.req, connected: true });
    return;
  }

  if (command?.cmd === "markread") {
    if (command.handle === "BADHANDLE") {
      emit({ ev: "markread_failed", req: command.req, error: "fake mark-read failed" });
      return;
    }
    emit({ ev: "markread", req: command.req, handle: command.handle, code: "0xA0" });
    return;
  }

  if (command?.cmd === "send") {
    const text = String(command.text ?? "");
    if (text.includes("FAIL")) {
      emit({ ev: "send_failed", req: command.req, error: "fake send failed" });
      return;
    }
    emit({
      ev: "sent",
      req: command.req,
      handle: randomBytes(8).toString("hex").toUpperCase(),
    });
  }
});
