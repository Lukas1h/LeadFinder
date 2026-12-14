// Per-phone WebDriverAgent supervisor.
//
// One `tick()` every 10 s: decide whether this phone should have WDA running,
// keep the three pymobiledevice3 children alive (runner + two usbmux
// forwards), poll /status, restart on repeated failures with backoff, and ask
// resign.mjs for an immediate re-sign when the runner log shows an expired or
// untrusted signing profile.
//
// Every dependency is injected through ctx (run, fetch, Supervised, resign,
// now) so the state machine is testable on a Mac with no phones.

import { open } from "node:fs/promises";
import path from "node:path";

import { Supervised as DefaultSupervised } from "./proc.mjs";
import { hubPaths, phoneState, setWda } from "./state.mjs";

const HEALTH_TIMEOUT_MS = 5_000;
const HEALTH_FAILS_TO_RESTART = 3;
/** "starting" for this long after a start attempt, then "down". */
const STARTING_WINDOW_MS = 90_000;
const DOWN_ALERT_AFTER_MS = 10 * 60_000;
const RESTART_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
const RESIGN_REQUEST_COOLDOWN_MS = 6 * 60 * 60_000;
const LOG_TAIL_BYTES = 64 * 1024;
const MOUNT_TIMEOUT_MS = 2 * 60_000;
/** Texts that mean the installed WDA profile is unusable. */
export const SIGNING_ERROR_PATTERNS = [
  "profile has not been explicitly trusted",
  "expired",
  "ApplicationVerificationFailed",
  "no code signature",
  "Invalid code signature",
];

const SIGNING_ERROR_RE = new RegExp(
  SIGNING_ERROR_PATTERNS.map((pattern) => pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  "i",
);

/** The offending line from the last 50 log lines, or null. */
export function signingErrorLine(text) {
  if (typeof text !== "string" || !text) return null;
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  for (const line of lines.slice(-50)) {
    if (SIGNING_ERROR_RE.test(line)) return line.trim();
  }
  return null;
}

/** iOS "17.4.1" → 17; null when the version is unknown. */
export function parseIosMajor(version) {
  const match = /^\s*(\d+)/.exec(String(version ?? ""));
  return match ? Number(match[1]) : null;
}

async function readTail(file, maxBytes) {
  let handle;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    if (!size) return "";
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

class WdaSupervisor {
  constructor(ctx, phoneId) {
    this.ctx = ctx;
    this.phoneId = phoneId;
    this.children = null;
    this.ticking = false;
    this.failures = 0;
    this.startedAt = null;
    this.phaseStartAt = null;
    this.nextStartAt = 0;
    this.restartIndex = 0;
    this.restartTimes = [];
    this.notReadySince = null;
    this.lastResignAskAt = 0;
    this.mounted = false;
    this.lastError = null;
    this.downAlertRaised = false;
  }

  get isBusy() {
    return this.ticking;
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.#tickOnce();
    } catch (err) {
      this.#warn(`tick failed: ${err?.message ?? err}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Force a fresh set of children (dashboard button / API). */
  async restart(reason = "manual") {
    const phone = phoneState(this.ctx.state, this.phoneId);
    if (!phone) return { ok: false, error: "unknown phone" };
    this.failures = 0;
    this.restartIndex = 0;
    this.nextStartAt = 0;
    this.phaseStartAt = null;
    await this.#stopChildren(`restart: ${reason}`);
    this.#info(`restart requested (${reason})`);
    await this.tick();
    return { ok: true };
  }

  async stop() {
    await this.#stopChildren("stop");
  }

  async #tickOnce() {
    const phone = phoneState(this.ctx.state, this.phoneId);
    if (!phone) {
      await this.#stopChildren("phone removed from config");
      return;
    }
    const now = this.#now();
    const active = await this.#route(phone, now);
    if (active) await this.#updateDownAlert(now, phone);
  }

  /** Returns true when WDA is supposed to be running on this phone. */
  async #route(phone, now) {
    if (phone.paused) {
      await this.#stopChildren("paused");
      this.notReadySince = null;
      this.#setState("paused");
      await this.#clearDown();
      return false;
    }

    if (phone.signing === "none") {
      await this.#stopChildren("signing is none");
      this.notReadySince = null;
      this.#setState("disabled");
      await this.#clearDown();
      return false;
    }

    if (!phone.usb?.connected) {
      await this.#stopChildren("not on USB");
      this.mounted = false;
      this.failures = 0;
      this.restartIndex = 0;
      this.nextStartAt = 0;
      this.phaseStartAt = null;
      this.notReadySince = null;
      this.#setState("unplugged");
      await this.#clearDown();
      return false;
    }

    if (this.ctx.resign?.isResigning?.(this.phoneId)) {
      await this.#stopChildren("resigning");
      this.notReadySince = null;
      this.#setState("resigning");
      return false;
    }

    if (this.children) {
      if (!this.#allRunning()) {
        await this.#scheduleRestart(this.lastError ?? "child exited", now);
      } else {
        await this.#healthCheck(phone, now);
      }
    } else if (now >= this.nextStartAt) {
      await this.#start(now);
    } else {
      this.#updatePhase(now);
    }

    await this.#checkSigningLog(phone, now);
    return true;
  }

  async #start(now) {
    const cfg = this.#configPhone();
    const phone = phoneState(this.ctx.state, this.phoneId);
    if (!cfg || !phone) return;

    const pmd = this.ctx.config?.pmd;
    if (typeof pmd !== "string" || !pmd) {
      this.#setState("down", { lastError: "config.pmd is not set" });
      this.nextStartAt = now + RESTART_BACKOFF_MS[0];
      return;
    }
    if (!cfg.udid || !cfg.bundleId) {
      this.#setState("down", { lastError: "phone is missing udid/bundleId in config" });
      this.nextStartAt = now + RESTART_BACKOFF_MS[0];
      return;
    }
    if (!Number.isFinite(Number(cfg.wdaPort)) || !Number.isFinite(Number(cfg.mjpegPort))) {
      this.#setState("down", { lastError: "phone is missing wdaPort/mjpegPort in config" });
      this.nextStartAt = now + RESTART_BACKOFF_MS[0];
      return;
    }

    // The developer disk image is only needed below iOS 17; asking anyway is
    // harmless and auto-mount is idempotent.
    if (!this.mounted) {
      this.mounted = true;
      try {
        const mounted = await this.ctx.run(
          pmd,
          ["mounter", "auto-mount", "--udid", cfg.udid],
          { timeoutMs: MOUNT_TIMEOUT_MS },
        );
        if (mounted.code !== 0 || mounted.timedOut) {
          this.#warn(`auto-mount failed: ${short(mounted.stderr || mounted.stdout, 160)}`);
        }
      } catch (err) {
        this.#warn(`auto-mount failed: ${err?.message ?? err}`);
      }
    }

    const logDir = hubPaths(this.ctx).logs;
    const runnerArgs = ["developer", "dvt", "xcuitest", cfg.bundleId, "--udid", cfg.udid];
    const iosMajor = parseIosMajor(phone.usb?.iosVersion);
    if (iosMajor !== null && iosMajor >= 17) runnerArgs.push("--userspace");

    const make = (suffix, name, args) =>
      new (this.ctx.Supervised ?? DefaultSupervised)({
        name: `${this.phoneId}-${name}`,
        cmd: pmd,
        args,
        logFile: path.join(logDir, `${this.phoneId}-${suffix}.log`),
        onExit: (info) => this.#onChildExit(name, info),
      });

    this.children = {
      wda: make("wda-forward", "wda-forward", [
        "usbmux",
        "forward",
        "--udid",
        cfg.udid,
        String(cfg.wdaPort),
        "8100",
      ]),
      mjpeg: make("mjpeg-forward", "mjpeg-forward", [
        "usbmux",
        "forward",
        "--udid",
        cfg.udid,
        String(cfg.mjpegPort),
        "9100",
      ]),
      runner: make("runner", "runner", runnerArgs),
    };

    // Forwards first, so the first /status poll has a port to connect to.
    for (const child of [this.children.wda, this.children.mjpeg, this.children.runner]) {
      try {
        child.start();
      } catch (err) {
        this.#warn(`cannot start ${child.name}: ${err?.message ?? err}`);
      }
    }

    this.startedAt = now;
    this.phaseStartAt = now;
    this.failures = 0;
    this.nextStartAt = 0;
    this.#setState("starting");
    this.#info("children started");
  }

  async #healthCheck(phone, now) {
    const cfg = this.#configPhone();
    const port = Number(cfg?.wdaPort);
    let error = "no wdaPort";
    let wifiIp = null;
    let ready = false;

    if (Number.isFinite(port)) {
      try {
        const fetchImpl = this.ctx.fetch ?? globalThis.fetch;
        const signal =
          typeof AbortSignal?.timeout === "function"
            ? AbortSignal.timeout(HEALTH_TIMEOUT_MS)
            : undefined;
        const response = await fetchImpl(`http://127.0.0.1:${port}/status`, { signal });
        if (response?.ok) {
          const body = await response.json();
          const value = body?.value;
          if (value?.ready === true) {
            ready = true;
            wifiIp = typeof value?.ios?.ip === "string" ? value.ios.ip : null;
          } else {
            error = "status not ready";
          }
        } else {
          error = `HTTP ${response?.status ?? "error"}`;
        }
      } catch (err) {
        error = err?.message ?? String(err);
      }
    }

    if (ready) {
      this.failures = 0;
      this.restartIndex = 0;
      this.nextStartAt = 0;
      this.lastError = null;
      this.notReadySince = null;
      this.#setState("ready", { lastError: null, lastReadyAt: new Date(now).toISOString() });
      if (wifiIp) phone.wifiIp = wifiIp;
      await this.#clearDown();
      return;
    }

    this.failures++;
    this.lastError = error;
    if (this.failures >= HEALTH_FAILS_TO_RESTART) {
      await this.#scheduleRestart(`health check failed ${this.failures}x: ${error}`, now);
      return;
    }
    this.#updatePhase(now, error);
  }

  /**
   * Stop all children and wait out the backoff before the next start.
   * 30 s → 1 m → 2 m → 5 m, reset by a healthy /status.
   */
  async #scheduleRestart(reason, now) {
    this.lastError = reason;
    await this.#stopChildren(reason);
    this.restartTimes.push(now);
    const delay = RESTART_BACKOFF_MS[Math.min(this.restartIndex, RESTART_BACKOFF_MS.length - 1)];
    this.restartIndex = Math.min(this.restartIndex + 1, RESTART_BACKOFF_MS.length - 1);
    this.nextStartAt = now + delay;
    this.phaseStartAt = now;
    this.#setState("starting", { lastError: reason });
    this.#warn(`restart in ${Math.round(delay / 1000)}s (${reason})`);
  }

  #updatePhase(now, error) {
    if (this.phaseStartAt === null) this.phaseStartAt = now;
    const phase = now - this.phaseStartAt < STARTING_WINDOW_MS ? "starting" : "down";
    const extra = {};
    if (error !== undefined) extra.lastError = error;
    this.#setState(phase, extra);
  }

  /** One full-file read per tick would grow with the log, so only the tail. */
  async #checkSigningLog(phone, now) {
    if (phone.signing !== "free-apple-id") return;
    if (phone.wda?.state === "ready") return;
    if (typeof this.ctx.resign?.requestResign !== "function") return;

    const logFile = path.join(hubPaths(this.ctx).logs, `${this.phoneId}-runner.log`);
    const text = await readTail(logFile, LOG_TAIL_BYTES);
    const line = signingErrorLine(text);
    if (!line) return;

    if (now - this.lastResignAskAt < RESIGN_REQUEST_COOLDOWN_MS) return;
    this.lastResignAskAt = now;
    this.lastError = short(line, 300);
    this.#warn(`signing error, requesting resign: ${short(line, 160)}`);
    try {
      await this.ctx.resign.requestResign(this.phoneId, "signing error in runner log");
    } catch (err) {
      this.#warn(`requestResign failed: ${err?.message ?? err}`);
    }
  }

  async #updateDownAlert(now, phone) {
    if (phone.wda?.state === "ready") {
      this.notReadySince = null;
      await this.#clearDown();
      return;
    }
    if (this.notReadySince === null) this.notReadySince = now;
    if (now - this.notReadySince < DOWN_ALERT_AFTER_MS) return;
    if (this.downAlertRaised) return;

    this.downAlertRaised = true;
    const detail = phone.wda?.lastError ? `: ${phone.wda.lastError}` : "";
    const body = `not ready for 10 min (${phone.wda?.state ?? "unknown"}${detail})`;
    this.#warn(`raising wda-down alert: ${body}`);
    try {
      await this.ctx.alert?.(`wda-down:${this.phoneId}`, {
        phoneId: this.phoneId,
        title: `WDA down: ${phone.label ?? this.phoneId}`,
        body: short(body, 500),
      });
    } catch (err) {
      this.#warn(`alert failed: ${err?.message ?? err}`);
    }
  }

  async #clearDown() {
    // A re-sign that installed fine but timed out waiting for WDA (e.g. the
    // developer wasn't trusted on the phone yet) is resolved once WDA is up.
    const resignKey = `resign:${this.phoneId}`;
    const stale = (this.ctx.state?.alerts ?? []).find(
      (alert) => alert?.key === resignKey && /did not start/.test(alert?.body ?? ""),
    );
    if (stale && this.ctx.state?.phones?.find((p) => p.id === this.phoneId)?.wda?.state === "ready") {
      try {
        await this.ctx.clearAlert?.(resignKey);
      } catch (err) {
        this.#warn(`clearAlert failed: ${err?.message ?? err}`);
      }
    }
    const key = `wda-down:${this.phoneId}`;
    const stillListed = (this.ctx.state?.alerts ?? []).some((alert) => alert?.key === key);
    if (!this.downAlertRaised && !stillListed) return;
    this.downAlertRaised = false;
    try {
      await this.ctx.clearAlert?.(key);
    } catch (err) {
      this.#warn(`clearAlert failed: ${err?.message ?? err}`);
    }
  }

  async #stopChildren(reason) {
    const children = this.children;
    this.children = null;
    this.startedAt = null;
    if (!children) return;
    this.#info(`stopping children (${reason})`);
    const stops = [children.runner, children.wda, children.mjpeg]
      .filter(Boolean)
      .map((child) => Promise.resolve().then(() => child.stop()));
    await Promise.allSettled(stops);
  }

  #allRunning() {
    const children = this.children;
    return Boolean(children?.runner?.running && children?.wda?.running && children?.mjpeg?.running);
  }

  #onChildExit(name, info) {
    if (info?.expected) return;
    const detail = info?.code !== null ? `exit ${info?.code}` : `signal ${info?.signal}`;
    this.lastError = `${name} ${detail}`;
    this.#warn(`${name} exited unexpectedly (${detail})`);
  }

  #setState(state, extra = {}) {
    const cfg = this.#configPhone();
    setWda(this.ctx.state, this.phoneId, {
      state,
      since: new Date(this.#now()).toISOString(),
      wdaPort: cfg?.wdaPort ?? null,
      mjpegPort: cfg?.mjpegPort ?? null,
      restarts24h: this.#restarts24h(),
      ...extra,
    });
  }

  #restarts24h() {
    const now = this.#now();
    this.restartTimes = this.restartTimes.filter((at) => now - at < 24 * 60 * 60_000);
    return this.restartTimes.length;
  }

  #configPhone() {
    const phones = Array.isArray(this.ctx.config?.phones) ? this.ctx.config.phones : [];
    return phones.find((phone) => phone.id === this.phoneId);
  }

  #now() {
    const value = typeof this.ctx.now === "function" ? this.ctx.now() : Date.now();
    const date = value instanceof Date ? value : new Date(value);
    return date.getTime();
  }

  #info(message) {
    try {
      this.ctx.log?.info?.(`[wda:${this.phoneId}] ${message}`);
    } catch {
      // logging must never break the supervisor
    }
  }

  #warn(message) {
    try {
      this.ctx.log?.warn?.(`[wda:${this.phoneId}] ${message}`);
    } catch {
      // ditto
    }
  }
}

function short(text, max) {
  const oneLine = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export function createWdaSupervisor(ctx, phoneId) {
  return new WdaSupervisor(ctx, phoneId);
}
