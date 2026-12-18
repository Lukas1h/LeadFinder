// Client for `mapd` (the Swift Bluetooth MAP helper).
//
// One mapd child serves one line/phone. The protocol is line-delimited JSON:
// mapd writes events on stdout and reads commands on stdin, both one object per
// line. mapd reconnects to the phone by itself forever, so this client only
// respawns the *process* when it dies — it never restarts mapd because of a
// Bluetooth disconnect.
//
// `send()` never rejects: every failure is a `{ ok:false, error }` value, so a
// wedged phone can never take the bridge down.

import { spawn as defaultSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";

import { sanitizeMessage } from "./log.mjs";

const DEFAULT_RESPAWN_MS = 5_000;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const DEFAULT_MARKREAD_TIMEOUT_MS = 15_000;
const DEFAULT_PING_TIMEOUT_MS = 10_000;

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

function describeExit(code, signal) {
  if (signal) return `signal ${signal}`;
  if (code === null || code === undefined) return "unknown status";
  return `code ${code}`;
}

/**
 * @typedef {{ ok: true, handle: string|null } | { ok: false, error: string }} SendResult
 */

export class MapClient extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.mapdPath
   * @param {string} options.address            Bluetooth address to pass to mapd
   * @param {number} [options.channel]          MAP channel, default 2
   * @param {{info: Function, warn: Function, error: Function}} [options.logger]
   * @param {typeof defaultSpawn} [options.spawnFn]
   * @param {number} [options.respawnMs]        delay before respawning a dead
   *   mapd child (default 5 s; tests shorten it)
   */
  constructor({
    mapdPath,
    address,
    channel = 2,
    logger,
    spawnFn = defaultSpawn,
    respawnMs = DEFAULT_RESPAWN_MS,
  }) {
    super();
    this.mapdPath = mapdPath;
    this.address = address;
    this.channel = channel;
    this.logger = logger ?? silentLogger;
    this.spawnFn = spawnFn;
    this.respawnMs = respawnMs;

    this.child = null;
    this.stopped = true;
    this._connected = false;
    this._pending = new Map();
    this._requestSeq = 0;
    this._respawnTimer = null;
  }

  /** Last connection state mapd reported (disconnected before the first status). */
  get connected() {
    return this._connected;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this._spawn();
  }

  /**
   * Spawn mapd. Never throws; a spawn failure schedules a respawn like an exit.
   */
  _spawn() {
    if (this.stopped) return;

    const args = ["--addr", String(this.address), "--channel", String(this.channel)];
    let child;
    try {
      child = this.spawnFn(this.mapdPath, args, {
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.logger.error(`mapd: cannot spawn (${sanitizeMessage(err?.message || err)})`);
      this._scheduleRespawn();
      return;
    }

    this.child = child;

    if (child.stdin) {
      // Writing to a pipe whose child just died raises EPIPE on the stream;
      // without a listener that would be an uncaught exception.
      child.stdin.on("error", (err) => {
        this.logger.warn(`mapd: stdin error (${sanitizeMessage(err?.message || err)})`);
      });
    }
    if (child.stdout) {
      const stdout = createInterface({ input: child.stdout });
      stdout.on("line", (line) => this._onLine(line));
      stdout.on("error", () => {});
    }
    if (child.stderr) {
      const stderr = createInterface({ input: child.stderr });
      stderr.on("line", (line) => {
        const text = String(line ?? "").trim();
        if (text) this.logger.info(`mapd: ${text}`);
      });
      stderr.on("error", () => {});
    }

    child.on("error", (err) => {
      // A spawn error (ENOENT, EACCES) has no usable process behind it.
      if (this.child !== child) return;
      this.logger.error(`mapd: process error (${sanitizeMessage(err?.message || err)})`);
      this.child = null;
      this._handleExit(null, null);
    });

    // `close` fires for both a normal exit and a spawn failure.
    child.on("close", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this._handleExit(code, signal);
    });
  }

  _handleExit(code, signal) {
    this._connected = false;
    const detail = `mapd exited (${describeExit(code, signal)})`;

    if (this.stopped) return;

    this._rejectPending("mapd exited");
    this.emit("status", { connected: false, error: detail });
    this.logger.warn(`mapd: ${detail}; respawning in ${Math.round(this.respawnMs / 1000)}s`);
    this._scheduleRespawn();
  }

  _scheduleRespawn() {
    if (this.stopped || this._respawnTimer) return;
    this._respawnTimer = setTimeout(() => {
      this._respawnTimer = null;
      this._spawn();
    }, this.respawnMs);
  }

  _onLine(line) {
    const text = String(line ?? "").trim();
    if (!text) return;

    let message;
    try {
      message = JSON.parse(text);
    } catch {
      // Never log the raw line: it can carry a message body.
      this.logger.warn(`mapd: ignoring non-JSON stdout line (${text.length} chars)`);
      return;
    }
    if (!message || typeof message !== "object") {
      this.logger.warn("mapd: ignoring stdout line that is not a JSON object");
      return;
    }

    switch (message.ev) {
      case "status": {
        this._connected = Boolean(message.connected);
        this.emit("status", {
          connected: this._connected,
          error: typeof message.error === "string" && message.error ? message.error : undefined,
        });
        break;
      }
      case "inbound": {
        this.emit("inbound", message);
        break;
      }
      case "phone": {
        // Battery/signal/carrier/number read over Hands-Free (see mapd.swift).
        this.emit("phone", message);
        break;
      }
      case "sent": {
        this._resolve(message.req, {
          ok: true,
          handle: typeof message.handle === "string" && message.handle ? message.handle : null,
        });
        break;
      }
      case "send_failed": {
        this._resolve(message.req, {
          ok: false,
          error:
            typeof message.error === "string" && message.error ? message.error : "send failed",
        });
        break;
      }
      case "markread": {
        this._resolve(message.req, {
          ok: true,
          handle: typeof message.handle === "string" && message.handle ? message.handle : null,
          code: typeof message.code === "string" ? message.code : null,
        });
        break;
      }
      case "markread_failed": {
        this._resolve(message.req, {
          ok: false,
          error:
            typeof message.error === "string" && message.error ? message.error : "mark-read failed",
        });
        break;
      }
      case "pong": {
        this._resolve(message.req, { ok: true, connected: Boolean(message.connected) });
        break;
      }
      default: {
        this.logger.warn(`mapd: ignoring unknown event (${sanitizeMessage(message.ev, 40)})`);
      }
    }
  }

  _resolve(req, value) {
    if (typeof req !== "string") return;
    const entry = this._pending.get(req);
    if (!entry) return;
    this._pending.delete(req);
    clearTimeout(entry.timer);
    entry.resolve(value);
  }

  _rejectPending(error) {
    for (const [req, entry] of this._pending) {
      this._pending.delete(req);
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error });
    }
  }

  /**
   * Send one bubble. Never rejects.
   *
   * @param {string} to
   * @param {string} text
   * @param {{timeoutMs?: number}} [options]
   * @returns {Promise<SendResult>}
   */
  send(to, text, { timeoutMs = DEFAULT_SEND_TIMEOUT_MS } = {}) {
    if (!this._connected) {
      return Promise.resolve({ ok: false, error: "phone not connected" });
    }

    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.resolve({ ok: false, error: "mapd not running" });
    }

    const req = `r${++this._requestSeq}`;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pending.delete(req);
        resolve({ ok: false, error: "mapd timeout" });
      }, timeoutMs);

      this._pending.set(req, { resolve, timer });

      try {
        child.stdin.write(`${JSON.stringify({ cmd: "send", req, to, text })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(req);
        resolve({
          ok: false,
          error: `mapd write failed (${sanitizeMessage(err?.message || err, 120)})`,
        });
      }
    });
  }

  /**
   * Mark one inbound message read on the phone (MAP SetMessageStatus), which
   * is what makes the sender see a read receipt. Never rejects.
   *
   * @param {string} handle  the MAP message handle from an inbound event
   * @param {{timeoutMs?: number}} [options]
   * @returns {Promise<{ok: boolean, handle?: string|null, code?: string|null, error?: string}>}
   */
  markRead(handle, { timeoutMs = DEFAULT_MARKREAD_TIMEOUT_MS } = {}) {
    if (typeof handle !== "string" || !handle) {
      return Promise.resolve({ ok: false, error: "handle required" });
    }
    if (!this._connected) {
      return Promise.resolve({ ok: false, error: "phone not connected" });
    }

    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.resolve({ ok: false, error: "mapd not running" });
    }

    const req = `m${++this._requestSeq}`;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pending.delete(req);
        resolve({ ok: false, error: "mapd timeout" });
      }, timeoutMs);

      this._pending.set(req, { resolve, timer });

      try {
        child.stdin.write(`${JSON.stringify({ cmd: "markread", req, handle })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(req);
        resolve({
          ok: false,
          error: `mapd write failed (${sanitizeMessage(err?.message || err, 120)})`,
        });
      }
    });
  }

  /**
   * Ask mapd whether it is still connected. Used by tests/diagnostics; the
   * bridge itself trusts the status events.
   *
   * @param {{timeoutMs?: number}} [options]
   * @returns {Promise<{ok: true, connected: boolean} | {ok: false, error: string}>}
   */
  ping({ timeoutMs = DEFAULT_PING_TIMEOUT_MS } = {}) {
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.resolve({ ok: false, error: "mapd not running" });
    }

    const req = `p${++this._requestSeq}`;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pending.delete(req);
        resolve({ ok: false, error: "mapd timeout" });
      }, timeoutMs);

      this._pending.set(req, { resolve, timer });

      try {
        child.stdin.write(`${JSON.stringify({ cmd: "ping", req })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(req);
        resolve({
          ok: false,
          error: `mapd write failed (${sanitizeMessage(err?.message || err, 120)})`,
        });
      }
    });
  }

  /** Kill the child and stop respawning. Pending sends resolve as failures. */
  stop() {
    this.stopped = true;

    if (this._respawnTimer) {
      clearTimeout(this._respawnTimer);
      this._respawnTimer = null;
    }

    this._rejectPending("mapd stopped");

    const child = this.child;
    this.child = null;
    this._connected = false;

    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
    }
  }
}
