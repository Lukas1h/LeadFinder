import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { run, Supervised } from "../lib/proc.mjs";

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = false;
    try {
      value = await predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("run captures stdout, stderr and a non-zero exit code", async () => {
  const result = await run(process.execPath, [
    "-e",
    "process.stdout.write('out');process.stderr.write('err');process.exit(3)",
  ]);
  assert.deepEqual(result, { code: 3, stdout: "out", stderr: "err", timedOut: false });
});

test("run reports a zero exit code and empty output", async () => {
  const result = await run(process.execPath, ["-e", ""]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.equal(result.timedOut, false);
});

test("run kills a hung command at the timeout instead of rejecting", async () => {
  const startedAt = Date.now();
  const result = await run(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
    timeoutMs: 250,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  assert.ok(Date.now() - startedAt < 10_000);
});

test("run reports a missing command as a failed run, not a throw", async () => {
  const result = await run("/definitely-not-a-real-command-lfhub", []);
  assert.equal(result.code, null);
  assert.equal(result.timedOut, false);
  assert.match(result.stderr, /ENOENT|not found/i);
});

test("run honors cwd and extra env", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lfhub-proc-"));
  const result = await run(
    process.execPath,
    ["-e", "process.stdout.write(process.cwd() + '|' + (process.env.LF_TEST_VALUE ?? ''))"],
    { cwd: dir, env: { LF_TEST_VALUE: "hello" } },
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, `${await realpath(dir)}|hello`);
});

test("Supervised appends output, reports running/pid and stop() is idempotent", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lfhub-proc-"));
  const logFile = path.join(dir, "logs", "runner.log");
  const exits = [];

  const child = new Supervised({
    name: "test-runner",
    cmd: process.execPath,
    args: ["-e", "console.log('hello from child');setInterval(() => {}, 1000)"],
    logFile,
    onExit: (info) => exits.push(info),
  });

  assert.equal(child.running, false);
  assert.equal(child.start(), true);
  assert.equal(child.start(), false); // already running
  assert.equal(child.running, true);
  assert.ok(child.pid > 0);
  assert.ok(child.startedAt instanceof Date);

  await waitFor(async () => (await readFile(logFile, "utf8")).includes("hello from child"));
  const pid = child.pid;

  await child.stop();
  assert.equal(child.running, false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].expected, true);
  assert.throws(
    () => process.kill(pid, 0),
    (err) => err.code === "ESRCH",
  );

  // Stopping an already-stopped child must not throw or call onExit again.
  await child.stop();
  assert.equal(exits.length, 1);
});

test("Supervised onExit reports an unexpected crash", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lfhub-proc-"));
  const exits = [];
  const child = new Supervised({
    name: "crasher",
    cmd: process.execPath,
    args: ["-e", "process.exit(7)"],
    logFile: path.join(dir, "crasher.log"),
    onExit: (info) => exits.push(info),
  });

  child.start();
  await waitFor(() => exits.length === 1);
  assert.equal(exits[0].code, 7);
  assert.equal(exits[0].expected, false);
  assert.equal(child.running, false);
});

test("Supervised can be restarted after it exits", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lfhub-proc-"));
  const child = new Supervised({
    name: "once",
    cmd: process.execPath,
    args: ["-e", "process.exit(0)"],
    logFile: path.join(dir, "once.log"),
  });

  child.start();
  await waitFor(() => !child.running);
  assert.equal(child.start(), true);
  await waitFor(() => !child.running);
});
