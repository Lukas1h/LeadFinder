// Small wrapper around child_process.spawn. Never uses a shell, so arguments
// are always passed as an array. Timeouts and output caps keep a wedged
// subprocess from taking the bridge down.

import { spawn } from "node:child_process";
import path from "node:path";

export class ExecError extends Error {
  constructor(message, { code = null, stderr = "", timedOut = false } = {}) {
    super(message);
    this.name = "ExecError";
    this.code = code;
    this.stderr = stderr;
    this.timedOut = timedOut;
  }
}

export function run(
  command,
  args,
  { input = null, timeoutMs = 20_000, maxBuffer = 8 * 1024 * 1024, cwd, env } = {},
) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err);
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    let timer = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
    }

    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        overflowed = true;
        kill();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        overflowed = true;
        kill();
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => finish(reject, err));

    // A child that exits before reading stdin can emit EPIPE here; swallow it
    // so a failed helper never crashes the bridge.
    child.stdin.on("error", () => {});

    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (overflowed) {
        finish(
          reject,
          new ExecError(`${path.basename(command)} produced too much output`, {
            code,
            stderr,
            timedOut,
          }),
        );
        return;
      }

      finish(resolve, { code, signal, stdout, stderr, timedOut });
    });

    if (input === null || input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

export async function runOrThrow(command, args, options = {}) {
  const result = await run(command, args, options);
  const name = path.basename(command);

  if (result.timedOut) {
    throw new ExecError(`${name} timed out`, {
      code: result.code,
      stderr: result.stderr,
      timedOut: true,
    });
  }

  if (result.code !== 0) {
    throw new ExecError(`${name} exited with code ${result.code}`, {
      code: result.code,
      stderr: result.stderr,
    });
  }

  return result;
}

/** First non-empty stderr line, for a compact error message. */
export function stderrLine(result) {
  const line = String(result?.stderr ?? "")
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean);
  return line || null;
}
