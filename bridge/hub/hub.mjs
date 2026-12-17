#!/usr/bin/env node
// LeadFinder phone hub.
//
// One process on the phone Mac that keeps every USB iPhone's WebDriverAgent
// alive, watches the per-line MAP bridges, and reports hardware state to
// LeadFinder. It never sends texts: map-bridge.mjs processes own that.
//
//   node hub.mjs [--config ~/.leadfinder-hub/config.json]
//
// Every loop (USB, battery, WDA, re-sign, Bluetooth, bridges, report, host) is
// independent, never overlaps itself, and catches its own errors: one phone
// or one missing command must never crash the hub.

import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

import { createAlerts } from "./lib/alerts.mjs";
import { connect as btConnect, pollBluetooth } from "./lib/bluetooth.mjs";
import { pollBridges, restartBridge } from "./lib/bridges.mjs";
import { adoptPhone, defaultConfigPath, loadConfig, saveConfig } from "./lib/config.mjs";
import { createServer } from "./lib/http.mjs";
import { createReporter } from "./lib/leadfinder.mjs";
import { pairPhone, showNotifications } from "./lib/pairing.mjs";
import { run } from "./lib/proc.mjs";
import { createScreenshotController } from "./lib/screenshot.mjs";
import {
  createResignController,
  createResignScheduler,
  resignPhone,
} from "./lib/resign.mjs";
import { createSmsSyncScheduler } from "./lib/smssync.mjs";
import { createState } from "./lib/state.mjs";
import { battery, listUsb } from "./lib/usb.mjs";
import { createWdaSupervisor } from "./lib/wda.mjs";

const HUB_MODULE = "hub";

function createLogger() {
  const line = (stream, level, message) => {
    const text = `${new Date().toISOString()} [${HUB_MODULE}] ${message}`;
    if (level === "error") stream.error(text);
    else if (level === "warn") stream.warn(text);
    else stream.log(text);
  };
  return {
    info: (message) => line(console, "info", message),
    warn: (message) => line(console, "warn", message),
    error: (message) => line(console, "error", message),
  };
}

const log = createLogger();

function errorText(err, max = 300) {
  return String(err?.message ?? err ?? "unknown error").split("\n")[0].slice(0, max);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp() {
  process.stdout.write(
    "leadfinder phone hub\n\n" +
      "Usage: node hub.mjs [--config PATH]\n\n" +
      `  --config PATH   config file (default ${defaultConfigPath()})\n` +
      "  -h, --help      show this help\n",
  );
}

function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  return values;
}

async function main() {
  process.stdout.on("error", () => {});
  process.on("unhandledRejection", (err) => {
    log.error(`unhandled rejection: ${errorText(err)}`);
  });
  process.on("uncaughtException", (err) => {
    log.error(`uncaught exception: ${errorText(err)}`);
  });

  let options;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (err) {
    log.error(`bad arguments: ${errorText(err)}`);
    return 2;
  }
  if (options.help) {
    printHelp();
    return 0;
  }

  const configPath = options.config ? path.resolve(options.config) : defaultConfigPath();
  let config;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    log.error(`config: ${errorText(err)} (${configPath})`);
    return 1;
  }

  const state = createState(config);
  const ctx = {
    config,
    state,
    log,
    run,
    saveConfig,
    now: () => new Date(),
    // Shared with http.mjs: the reporter asks for queues only while the
    // dashboard was polled in the last 2 min.
    dashboard: { lastAt: 0 },
  };

  // One ctx for every module: resign.mjs keys its "one at a time" queue by ctx
  // identity, and wda.mjs reads ctx.resign.

  const alerts = createAlerts(ctx);
  ctx.alert = alerts.alert;
  ctx.clearAlert = alerts.clearAlert;
  ctx.pendingPushes = alerts.pendingPushes;
  ctx.markPushed = alerts.markPushed;

  const resignScheduler = createResignScheduler(ctx);
  ctx.resign = createResignController(ctx);
  const smsSyncScheduler = createSmsSyncScheduler(ctx);

  const supervisors = new Map();
  // A backup revokes WebDriverAgent's UI-testing authorization on iOS 26
  // ("Not authorized for performing UI testing actions") and it never comes
  // back on its own, so smssync restarts the phone's WDA after each backup.
  ctx.restartWda = (phoneId, reason) => supervisors.get(phoneId)?.restart(reason);
  function addSupervisor(phone) {
    if (supervisors.has(phone.id)) return supervisors.get(phone.id);
    const supervisor = createWdaSupervisor(ctx, phone.id);
    supervisors.set(phone.id, supervisor);
    return supervisor;
  }
  for (const phone of config.phones) addSupervisor(phone);

  ctx.wdaTick = async (phoneId) => {
    const supervisor = supervisors.get(phoneId);
    if (supervisor) await supervisor.tick();
  };

  // Thread screenshots arrive in each report reply (lib/screenshot.mjs);
  // the reporter hands them to this queue, which captures one at a time.
  const screenshotController = createScreenshotController(ctx);
  ctx.onScreenshots = (list) => screenshotController.enqueue(list);

  const hubReporter = createReporter(ctx);

  const stopping = { value: false };
  const timers = [];

  function startLoop(name, intervalMs, fn) {
    let busy = false;
    const runOnce = async () => {
      if (busy || stopping.value) return;
      busy = true;
      try {
        await fn();
      } catch (err) {
        log.error(`${name}: ${errorText(err)}`);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => {
      void runOnce();
    }, intervalMs);
    timers.push(timer);
    // Run once at startup so the dashboard is populated immediately.
    void runOnce();
    return runOnce;
  }

  async function pollUsbOnce() {
    const devices = await listUsb(ctx);
    const nowIso = new Date().toISOString();
    const byUdid = new Map(
      (Array.isArray(devices) ? devices : [])
        .filter((device) => device?.udid)
        .map((device) => [device.udid, device]),
    );

    for (const configPhone of config.phones) {
      const phone = state.phones.find((entry) => entry.id === configPhone.id);
      if (!phone) continue;
      const hit = byUdid.get(configPhone.udid);
      const was = phone.usb?.connected === true;

      if (hit) {
        if (!was) {
          const detail = [
            hit.productType || null,
            hit.iosVersion ? `iOS ${hit.iosVersion}` : null,
          ]
            .filter(Boolean)
            .join(", ");
          log.info(`usb: ${configPhone.id} connected${detail ? ` (${detail})` : ""}`);
        }
        phone.usb = {
          connected: true,
          name: hit.name ?? null,
          productType: hit.productType ?? null,
          iosVersion: hit.iosVersion ?? null,
          since: was ? phone.usb?.since ?? nowIso : nowIso,
        };
      } else {
        if (was) log.info(`usb: ${configPhone.id} disconnected`);
        phone.usb = {
          connected: false,
          name: null,
          productType: null,
          iosVersion: null,
          since: null,
        };
      }
    }

    const configured = new Set(config.phones.map((phone) => phone.udid));
    state.unknownUsb = (Array.isArray(devices) ? devices : [])
      .filter((device) => device?.udid && !configured.has(device.udid))
      .map((device) => ({
        udid: device.udid,
        name: device.name ?? null,
        productType: device.productType ?? null,
        iosVersion: device.iosVersion ?? null,
      }));
    state.now = nowIso;
  }

  async function pollBatteryOnce() {
    for (const configPhone of config.phones) {
      const phone = state.phones.find((entry) => entry.id === configPhone.id);
      if (!phone?.usb?.connected) continue;
      try {
        const reading = await battery(ctx, configPhone.udid);
        if (reading && Number.isFinite(Number(reading.level))) {
          phone.battery = {
            level: Math.max(0, Math.min(100, Math.round(Number(reading.level)))),
            charging: reading.charging === true,
            at: new Date().toISOString(),
          };
        } else {
          phone.battery = null;
        }
      } catch (err) {
        log.warn(`battery: ${configPhone.id}: ${errorText(err)}`);
      }
    }
  }

  async function tickWdaOnce() {
    await Promise.all(
      [...supervisors.values()].map(async (supervisor) => {
        try {
          await supervisor.tick();
        } catch (err) {
          log.error(`wda: ${errorText(err)}`);
        }
      }),
    );
  }

  async function tickResignOnce() {
    await resignScheduler.tick();
  }

  async function tickSmsSyncOnce() {
    await smsSyncScheduler.tick();
  }

  async function pollBluetoothOnce() {
    await pollBluetooth(ctx);
  }

  async function pollBridgesOnce() {
    await pollBridges(ctx);
  }

  async function reportOnce() {
    await hubReporter.tick();
  }

  async function collectHostOnce() {
    const host = {
      hostname: os.hostname(),
      macos: `${os.type()} ${os.release()}`,
      uptimeSec: Math.round(os.uptime()),
      loadavg: os.loadavg().slice(0, 3),
      memTotalBytes: os.totalmem(),
      memFreeBytes: os.freemem(),
      diskFreeBytes: state.host?.diskFreeBytes ?? null,
      tailscaleIp: state.host?.tailscaleIp ?? null,
    };

    const tailscaleIp = (config.bindIps ?? []).find(
      (ip) => ip && ip !== "127.0.0.1" && ip !== "::1" && ip !== "localhost" && ip !== "0.0.0.0",
    );
    if (tailscaleIp) host.tailscaleIp = tailscaleIp;

    try {
      const df = await run("df", ["-k", "/"], { timeoutMs: 5_000 });
      if (df && df.code === 0 && !df.timedOut) {
        const lines = String(df.stdout ?? "").trim().split("\n");
        const fields = lines[lines.length - 1]?.trim().split(/\s+/);
        const available = Number(fields?.[3]);
        if (Number.isFinite(available)) host.diskFreeBytes = available * 1024;
      }
    } catch {
      // df is informational only
    }

    state.host = host;
    state.now = new Date().toISOString();
  }

  async function setPaused(phoneId, paused) {
    const configPhone = config.phones.find((phone) => phone.id === phoneId);
    if (!configPhone) return { ok: false, error: "unknown phone" };
    const phone = state.phones.find((entry) => entry.id === phoneId);
    if (configPhone.paused === paused) return { ok: true };

    configPhone.paused = paused;
    if (phone) phone.paused = paused;
    try {
      await saveConfig(config);
    } catch (err) {
      configPhone.paused = !paused;
      if (phone) phone.paused = !paused;
      return { ok: false, error: `cannot save config: ${errorText(err)}` };
    }
    log.info(`${paused ? "pause" : "resume"}: ${phoneId}`);
    // Apply on the next WDA tick; nudge it so the dashboard reacts at once.
    const supervisor = supervisors.get(phoneId);
    if (supervisor) void supervisor.tick().catch(() => {});
    return { ok: true };
  }

  async function adopt(body) {
    const phone = adoptPhone(config, body ?? {});
    try {
      await saveConfig(config);
    } catch (err) {
      config.phones.pop();
      throw err;
    }

    // Reuse the same builder createState() uses for configured phones.
    const created = createState({ ...config, phones: [phone] }).phones[0];
    state.phones.push(created);
    state.unknownUsb = (state.unknownUsb ?? []).filter((device) => device.udid !== phone.udid);
    addSupervisor(phone);
    log.info(
      `adopt: added ${phone.id} (${phone.udid}) on wda ${phone.wdaPort}/mjpeg ${phone.mjpegPort}`,
    );
    return { ok: true, phone };
  }

  async function requestResign(phoneId) {
    if (!config.phones.some((phone) => phone.id === phoneId)) {
      return { ok: false, error: "unknown phone" };
    }
    const work = resignPhone(ctx, phoneId, { reason: "dashboard" }).catch((err) => ({
      ok: false,
      error: errorText(err),
    }));
    // Surface an immediate validation error (unknown phone / not plugged in /
    // wrong signing) but do not hold the HTTP request for a five-minute
    // install; the dashboard follows progress in /api/state.
    const immediate = await Promise.race([work, sleep(1_500).then(() => null)]);
    if (immediate) return immediate;
    void work.then((result) => {
      if (result && result.ok === false) log.warn(`resign: ${phoneId}: ${result.error}`);
    });
    return { ok: true, queued: true };
  }

  const actions = {
    restartWda: async (phoneId) => {
      const supervisor = supervisors.get(phoneId);
      if (!supervisor) return { ok: false, error: "unknown phone" };
      return supervisor.restart("dashboard");
    },
    resign: requestResign,
    restartBridge: (phoneId) => restartBridge(ctx, phoneId),
    btConnect: (phoneId) => btConnect(ctx, phoneId),
    pairBluetooth: (phoneId) => pairPhone(ctx, phoneId),
    showNotifications: (phoneId) => showNotifications(ctx, phoneId),
    smsSync: (phoneId) => smsSyncScheduler.requestSmsSync(phoneId),
    pause: (phoneId) => setPaused(phoneId, true),
    resume: (phoneId) => setPaused(phoneId, false),
    adopt,
  };

  const server = createServer(ctx, { actions });
  await server.start();
  if (server.port === null) {
    log.warn("http: no address is up yet; retrying every 30 s");
  } else {
    log.info(`http: serving on ${server.urls.join(", ")}`);
  }

  log.info(
    `leadfinder phone hub starting (hostId=${config.hostId}, ` +
      `${config.phones.length} phone(s), config=${configPath})`,
  );

  // The first USB scan must finish before anything that decides a phone is
  // "not plugged in" (the re-sign catch-up pushed false alerts at startup).
  try {
    await pollUsbOnce();
  } catch (err) {
    log.error(`usb: ${errorText(err)}`);
  }
  startLoop("usb", 10_000, pollUsbOnce);
  startLoop("battery", 60_000, pollBatteryOnce);
  startLoop("wda", 10_000, tickWdaOnce);
  startLoop("resign", 30_000, tickResignOnce);
  startLoop("smssync", 30_000, tickSmsSyncOnce);
  startLoop("bluetooth", 15_000, pollBluetoothOnce);
  startLoop("bridges", 15_000, pollBridgesOnce);
  startLoop("report", 60_000, reportOnce);
  startLoop("host", 60_000, collectHostOnce);

  const shutdown = async (signal) => {
    if (stopping.value) return;
    stopping.value = true;
    log.info(`received ${signal}; shutting down`);

    for (const timer of timers) clearInterval(timer);
    timers.length = 0;

    await server.stop().catch((err) => log.warn(`http: stop: ${errorText(err)}`));
    await Promise.all(
      [...supervisors.values()].map((supervisor) =>
        supervisor.stop().catch((err) => log.warn(`wda: stop: ${errorText(err)}`)),
      ),
    );
    log.info("shutdown complete");
    process.exit(0);
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  return 0;
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(entryPoint).href) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((err) => {
      log.error(`fatal: ${errorText(err)}`);
      process.exitCode = 1;
    });
}
