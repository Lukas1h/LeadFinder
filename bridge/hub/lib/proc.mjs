// Process helpers for the phone hub.
//
// Every external command on the hub Mac goes through `run()` or a
// `Supervised` child: no shell, always a timeout, and a killed child never
// takes the hub down with it. `Supervised` children run in their own process
// group so a wrapper (pymobiledevice3) and its helper processes die together.

import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import path from "node:path";

/** Children that are alive right now; stopped on hub SIGTERM/SIGINT. */
const live = new Set();
let signalHandlersInstalled = false;

/**
 * Run a command without a shell and capture its output.
 * Never rejects for a non-zero exit or a timeout.
 *
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean}>}
 */
export function run(cmd, args = [], { timeoutMs = 30_000, env, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timedOut = false;
    const finish = (code, stdout, stderr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "", timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGKILL");
      } catch {
        // already gone
      }
      // execFile's callback normally fires right after the kill; this is the
      // belt-and-braces path for a child that is stuck in the kernel.
      setTimeout(() => finish(null, "", "command timed out"), 1_000).unref?.();
    }, Math.max(1, timeoutMs));

    try {
      child = execFile(
        cmd,
        args,
        {
          cwd,
          env: env ? { ...process.env, ...env } : process.env,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          let code = 0;
          if (err) {
            code = typeof err.code === "number" ? err.code : null;
          }
          // Spawn errors (ENOENT) and timeouts leave stderr empty; keep the
          // message instead of an empty string.
          if (code === null && !stderr) stderr = String(err?.message ?? "");
          finish(code, stdout, stderr);
        },
      );
      child.on("error", (err) => {
        // Spawn failures (ENOENT) also land in the callback above on some
        // Node versions; finish() is idempotent.
        finish(null, "", String(err?.message ?? err));
      });
    } catch (err) {
      finish(null, "", String(err?.message ?? err));
    }
  });
}

/**
 * A long-running child (WDA runner, usbmux forward) with its output appended
 * to a log file. Detached into its own process group so `stop()` can signal
 * the whole wrapper tree.
 */
export class Supervised {
  #child = null;
  #stream = null;
  #startedAt = null;
  #exited = false;
  #expected = false;
  #stopPromise = null;
  #resolveStop = null;
  #killTimer = null;
  #finalized = false;
  #exitCode = null;
  #signal = null;
  #runToken = 0;
  #onExit;

  constructor({ name, cmd, args = [], logFile, onExit }) {
    this.name = String(name ?? "child");
    this.cmd = cmd;
    this.args = args;
    this.logFile = logFile;
    this.#onExit = typeof onExit === "function" ? onExit : null;
  }

  get running() {
    return Boolean(this.#child) && !this.#exited;
  }

  get pid() {
    return this.#child?.pid ?? null;
  }

  get startedAt() {
    return this.#startedAt;
  }

  /** Spawn the child. Returns false when it is already running. */
  start() {
    if (this.running) return false;
    if (!this.cmd) throw new Error(`${this.name}: no command`);
    if (this.logFile) mkdirSync(path.dirname(this.logFile), { recursive: true });

    this.#exited = false;
    this.#expected = false;
    this.#finalized = false;
    this.#exitCode = null;
    this.#signal = null;
    this.#startedAt = new Date();
    this.#stopPromise = null;
    this.#resolveStop = null;
    const token = ++this.#runToken;

    // A restart can start before the previous child's `close` event (a
    // grandchild holding stdio delays it); drop the old stream ourselves so
    // that late event cannot end the new run's log.
    try {
      this.#stream?.end();
    } catch {
      // ignore
    }
    this.#stream = null;

    if (this.logFile) {
      const stream = createWriteStream(this.logFile, { flags: "a", mode: 0o644 });
      stream.on("error", () => {});
      this.#stream = stream;
    }

    const child = spawn(this.cmd, this.args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#child = child;
    installSignalHandlers();
    live.add(this);

    const write = (chunk) => {
      if (this.#stream && !this.#stream.destroyed) {
        try {
          this.#stream.write(chunk);
        } catch {
          // logging is best effort
        }
      }
    };
    child.stdout?.on("data", write);
    child.stderr?.on("data", write);

    child.once("error", (err) => {
      if (token !== this.#runToken) return;
      write(`\n[supervised] spawn error: ${err?.message ?? err}\n`);
    });
    child.once("exit", (code, signal) => {
      if (token !== this.#runToken) return;
      this.#exited = true;
      this.#exitCode = code;
      this.#signal = signal;
    });
    child.once("close", (code, signal) => {
      if (token !== this.#runToken) return;
      this.#exited = true;
      this.#finalize({ code, signal });
    });

    return true;
  }

  /**
   * SIGTERM the whole process group, SIGKILL after 5 s. Idempotent; the
   * returned promise resolves once the child is gone (or after a safety
   * window, so a wedged kill can never hang a tick forever).
   */
  stop() {
    if (this.#stopPromise) return this.#stopPromise;
    if (!this.#child || this.#exited) return Promise.resolve();

    this.#expected = true;
    const child = this.#child;
    this.#stopPromise = new Promise((resolve) => {
      this.#resolveStop = resolve;
      // The close event normally resolves this long before the safety timer.
      setTimeout(() => resolve(), 7_000).unref?.();
    });

    const send = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };

    send("SIGTERM");
    clearTimeout(this.#killTimer);
    this.#killTimer = setTimeout(() => send("SIGKILL"), 5_000);
    this.#killTimer.unref?.();
    return this.#stopPromise;
  }

  #finalize({ code, signal }) {
    if (this.#finalized) return;
    this.#finalized = true;
    this.#exited = true;
    clearTimeout(this.#killTimer);
    live.delete(this);
    try {
      this.#stream?.end();
    } catch {
      // ignore
    }
    this.#stream = null;

    const info = {
      code: code ?? null,
      signal: signal ?? null,
      expected: this.#expected,
    };
    try {
      this.#onExit?.(info);
    } catch {
      // a supervisor callback must never break the child bookkeeping
    }
    this.#resolveStop?.();
    this.#resolveStop = null;
  }

  /** Exit code of the last run, once it has exited. */
  get exitCode() {
    return this.#exitCode ?? null;
  }

  /** Signal of the last run, once it has exited. */
  get exitSignal() {
    return this.#signal ?? null;
  }
}

/** Stops every live Supervised child when the hub is asked to exit. */
function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;

  const shutdown = async () => {
    // hub.mjs has its own graceful shutdown (HTTP server, supervisors) and
    // exits on its own; this is the safety net for the children. Do not exit
    // immediately or we would preempt that shutdown. The unref'd timer only
    // fires if something else is still holding the process open.
    await Promise.allSettled([...live].map((child) => child.stop()));
    setTimeout(() => process.exit(0), 2_000).unref?.();
  };

  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.once("SIGINT", () => {
    void shutdown();
  });
}
