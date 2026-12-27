// Hub configuration: load, validate, save, and adopt newly plugged-in phones.
//
// The config lives at ~/.leadfinder-hub/config.json (mode 600). Missing keys
// take the defaults here; a config written by `saveConfig()` is always a full
// object. `adoptPhone()` is the only mutation helper: it appends a phone and
// assigns the next free pair of WDA/MJPEG ports.

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";

/** Signing strategies understood by wda.mjs / resign.mjs. */
export const SIGNING_KINDS = ["free-apple-id", "trollstore", "none"];

/** How wda.mjs reaches WebDriverAgent: USB (default) or Wi-Fi. */
export const WDA_TRANSPORTS = ["usb", "wifi"];

/** Remote ports on a Wi-Fi phone (WDA and its MJPEG stream). */
export const DEFAULT_WDA_REMOTE_PORT = 8100;
export const DEFAULT_MJPEG_REMOTE_PORT = 9100;

/**
 * Defaults for a missing key. Paths are `~`-relative because the hub runs as
 * the phone-control user (the install layout under $HOME).
 */
export const DEFAULTS = Object.freeze({
  url: "https://gallery.lukashahn.art",
  token: "",
  hostId: "",
  bindIps: ["127.0.0.1"],
  port: 8790,
  pmd: "~/wda/venv/bin/pymobiledevice3",
  python: "~/wda/venv/bin/python",
  plumesign: "~/wda/bin/plumesign",
  rcodesign: "~/.cargo/bin/rcodesign",
  plumeKeyGlob: "~/.config/PlumeImpactor/keys",
  wdaApp: "~/wda/wda-ci/WebDriverAgentRunner-Runner.app",
  btctl: "~/phonehub/btctl/btctl",
  resignHour: 1,
  smsSyncHour: 3,
  smsBackupDir: "~/.leadfinder-hub/backups",
  sqlite3: "/usr/bin/sqlite3",
  smsSyncSince: "2026-12-14T00:00:00-08:00",
  smsSyncDays: 7,
  phones: [],
});

/** First WDA port handed to an adopted phone; MJPEG is always +1000. */
export const FIRST_WDA_PORT = 8100;
export const MJPEG_PORT_OFFSET = 1000;

/** `~/.leadfinder-hub/config.json`. */
export function defaultConfigPath() {
  return path.join(os.homedir(), ".leadfinder-hub", "config.json");
}

function str(value) {
  return typeof value === "string" ? value.trim() : "";
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function slugify(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function normalizeUrl(value) {
  const raw = str(value).replace(/\/+$/, "");
  if (!raw) throw new Error("config.url is missing");
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("config.url is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("config.url must use http:// or https://");
  }
  return raw;
}

function normalizeBindIps(value) {
  const list = value === undefined ? DEFAULTS.bindIps : value;
  if (!Array.isArray(list) || list.some((ip) => typeof ip !== "string" || !ip.trim())) {
    throw new Error("config.bindIps must be an array of strings");
  }
  return [...new Set(list.map((ip) => ip.trim()))];
}

function normalizeLine(value) {
  if (value === undefined || value === null) return null;
  const line = str(value);
  if (!line) return null;
  // Line keys become part of LaunchAgent labels and status file paths.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(line)) {
    throw new Error("config phone line must be [a-z0-9-]");
  }
  return line;
}

function isValidWifiHost(host) {
  if (isIPv4(host)) return true;
  // Dotted-numeric strings that aren't a valid IPv4 (e.g. 999.1.1.1) are not hostnames.
  if (/^[\d.]+$/.test(host)) return false;
  if (host.length > 253) return false;
  return host.split(".").every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
}

function normalizePhone(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`config.phones[${index}] must be an object`);
  }

  const label = str(raw.label);
  const id = str(raw.id) || slugify(label);
  if (!id) throw new Error(`config.phones[${index}].id is missing`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error(`config.phones[${index}].id must be [a-z0-9-]`);
  }

  const udid = str(raw.udid);
  if (!udid) throw new Error(`config.phones[${index}].udid is missing`);

  const signing = raw.signing === undefined ? "free-apple-id" : str(raw.signing);
  if (!SIGNING_KINDS.includes(signing)) {
    throw new Error(`config.phones[${index}].signing must be one of ${SIGNING_KINDS.join(", ")}`);
  }

  const wdaPort = raw.wdaPort === undefined || raw.wdaPort === null ? null : Number(raw.wdaPort);
  if (wdaPort !== null && (!Number.isInteger(wdaPort) || wdaPort < 1 || wdaPort > 65535)) {
    throw new Error(`config.phones[${index}].wdaPort must be a TCP port`);
  }
  const mjpegPort =
    raw.mjpegPort === undefined || raw.mjpegPort === null ? null : Number(raw.mjpegPort);
  if (mjpegPort !== null && (!Number.isInteger(mjpegPort) || mjpegPort < 1 || mjpegPort > 65535)) {
    throw new Error(`config.phones[${index}].mjpegPort must be a TCP port`);
  }

  const wdaTransport =
    raw.wdaTransport === undefined || raw.wdaTransport === null
      ? "usb"
      : str(raw.wdaTransport);
  if (!WDA_TRANSPORTS.includes(wdaTransport)) {
    throw new Error(
      `config.phones[${index}].wdaTransport must be one of ${WDA_TRANSPORTS.join(", ")}`,
    );
  }

  let wdaHost = null;
  if (wdaTransport === "wifi") {
    wdaHost = str(raw.wdaHost);
    if (!wdaHost) {
      throw new Error(`config.phones[${index}].wdaHost is required when wdaTransport is "wifi"`);
    }
    if (!isValidWifiHost(wdaHost)) {
      throw new Error(
        `config.phones[${index}].wdaHost must be an IPv4 address or hostname`,
      );
    }
  }

  const wdaRemotePort =
    raw.wdaRemotePort === undefined || raw.wdaRemotePort === null
      ? DEFAULT_WDA_REMOTE_PORT
      : Number(raw.wdaRemotePort);
  if (!Number.isInteger(wdaRemotePort) || wdaRemotePort < 1 || wdaRemotePort > 65535) {
    throw new Error(`config.phones[${index}].wdaRemotePort must be a TCP port`);
  }
  const mjpegRemotePort =
    raw.mjpegRemotePort === undefined || raw.mjpegRemotePort === null
      ? DEFAULT_MJPEG_REMOTE_PORT
      : Number(raw.mjpegRemotePort);
  if (!Number.isInteger(mjpegRemotePort) || mjpegRemotePort < 1 || mjpegRemotePort > 65535) {
    throw new Error(`config.phones[${index}].mjpegRemotePort must be a TCP port`);
  }

  const btAddress = str(raw.btAddress);
  const bundleId = str(raw.bundleId);

  return {
    id,
    label: label || id,
    udid,
    btAddress: btAddress || null,
    line: normalizeLine(raw.line),
    signing,
    bundleId: bundleId || null,
    // Ports are filled below (a missing pair gets the next free one).
    wdaPort,
    mjpegPort,
    wdaTransport,
    wdaHost,
    wdaRemotePort,
    mjpegRemotePort,
    paused: raw.paused === true,
  };
}

function assignMissingPorts(phones) {
  const used = new Set();
  for (const phone of phones) {
    if (phone.wdaPort !== null) used.add(phone.wdaPort);
    if (phone.mjpegPort !== null) used.add(phone.mjpegPort);
  }
  for (const phone of phones) {
    if (phone.wdaPort !== null) {
      if (phone.mjpegPort === null) phone.mjpegPort = phone.wdaPort + MJPEG_PORT_OFFSET;
      continue;
    }
    let port = FIRST_WDA_PORT;
    while (used.has(port) || used.has(port + MJPEG_PORT_OFFSET)) port += 1;
    phone.wdaPort = port;
    phone.mjpegPort = port + MJPEG_PORT_OFFSET;
    used.add(port);
    used.add(phone.mjpegPort);
  }
}

function normalizeConfig(parsed) {
  if (parsed.phones !== undefined && !Array.isArray(parsed.phones)) {
    throw new Error("config.phones must be an array");
  }

  const port =
    parsed.port === undefined || parsed.port === null ? DEFAULTS.port : Number(parsed.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("config.port must be a TCP port");
  }

  const resignHour =
    parsed.resignHour === undefined || parsed.resignHour === null
      ? DEFAULTS.resignHour
      : Number(parsed.resignHour);
  if (!Number.isInteger(resignHour) || resignHour < 0 || resignHour > 23) {
    throw new Error("config.resignHour must be an integer between 0 and 23");
  }

  const smsSyncHour =
    parsed.smsSyncHour === undefined || parsed.smsSyncHour === null
      ? DEFAULTS.smsSyncHour
      : Number(parsed.smsSyncHour);
  if (!Number.isInteger(smsSyncHour) || smsSyncHour < 0 || smsSyncHour > 23) {
    throw new Error("config.smsSyncHour must be an integer between 0 and 23");
  }

  const smsSyncDays =
    parsed.smsSyncDays === undefined || parsed.smsSyncDays === null
      ? DEFAULTS.smsSyncDays
      : Number(parsed.smsSyncDays);
  if (!Number.isFinite(smsSyncDays) || smsSyncDays <= 0) {
    throw new Error("config.smsSyncDays must be a positive number");
  }

  const smsSyncSince = str(parsed.smsSyncSince) || DEFAULTS.smsSyncSince;
  if (!Number.isFinite(Date.parse(smsSyncSince))) {
    throw new Error("config.smsSyncSince must be an ISO date");
  }

  const phones = (parsed.phones ?? []).map((phone, index) => normalizePhone(phone, index));
  const ids = new Set();
  const udids = new Set();
  for (const phone of phones) {
    if (ids.has(phone.id)) throw new Error(`config.phones has duplicate id ${phone.id}`);
    if (udids.has(phone.udid)) throw new Error(`config.phones has duplicate udid ${phone.udid}`);
    ids.add(phone.id);
    udids.add(phone.udid);
  }
  assignMissingPorts(phones);

  const config = {
    url: normalizeUrl(parsed.url === undefined ? DEFAULTS.url : parsed.url),
    token: typeof parsed.token === "string" ? parsed.token.trim() : DEFAULTS.token,
    hostId: str(parsed.hostId) || os.hostname(),
    bindIps: normalizeBindIps(parsed.bindIps),
    port,
    pmd: expandHome(str(parsed.pmd) || DEFAULTS.pmd),
    python: expandHome(str(parsed.python) || DEFAULTS.python),
    plumesign: expandHome(str(parsed.plumesign) || DEFAULTS.plumesign),
    rcodesign: expandHome(str(parsed.rcodesign) || DEFAULTS.rcodesign),
    plumeKeyGlob: expandHome(str(parsed.plumeKeyGlob) || DEFAULTS.plumeKeyGlob),
    wdaApp: expandHome(str(parsed.wdaApp) || DEFAULTS.wdaApp),
    btctl: expandHome(str(parsed.btctl) || DEFAULTS.btctl),
    resignHour,
    smsSyncHour,
    smsBackupDir: expandHome(str(parsed.smsBackupDir) || DEFAULTS.smsBackupDir),
    sqlite3: expandHome(str(parsed.sqlite3) || DEFAULTS.sqlite3),
    smsSyncSince,
    smsSyncDays,
    phones,
  };
  return config;
}

/**
 * Read and normalize a config file. Throws a short, user-facing Error for a
 * missing/invalid file (the hub logs it and exits; launchd retries).
 *
 * The returned object carries a non-enumerable `configPath` so `saveConfig()`
 * knows where to write without polluting the JSON.
 */
export async function loadConfig(configPath = defaultConfigPath()) {
  const file = path.resolve(expandHome(String(configPath)));

  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") throw new Error(`config file not found (${file})`);
    throw new Error(`cannot read config (${err?.code || err?.message || err})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("config is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("config must be a JSON object");
  }

  const config = normalizeConfig(parsed);
  Object.defineProperty(config, "configPath", {
    value: file,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return config;
}

/**
 * Write the config atomically (temp file in the same directory + rename) with
 * mode 600.
 */
export async function saveConfig(config, configPath = config?.configPath) {
  const file = typeof configPath === "string" && configPath ? path.resolve(configPath) : null;
  if (!file) throw new Error("config has no path (load it with loadConfig first)");

  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });

  const body = `${JSON.stringify(config, null, 2)}\n`;
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  await writeFile(tmp, body, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  // rename() keeps the temp file's mode, but an existing file could have been
  // created with a wider mode and copied over in unusual cases.
  await chmod(file, 0o600);
  return config;
}

/**
 * Append an unknown-but-plugged-in phone to the config with the next free
 * ports (wdaPort from 8100 up, mjpegPort = wdaPort + 1000).
 *
 * Returns the new config phone; the caller saves the config.
 */
export function adoptPhone(config, { udid, id, label, signing, bundleId } = {}) {
  if (!config || !Array.isArray(config.phones)) throw new Error("invalid config");

  const deviceUdid = str(udid);
  if (!deviceUdid) throw new Error("udid is required");
  if (config.phones.some((phone) => phone.udid === deviceUdid)) {
    throw new Error("phone is already configured");
  }

  const desiredId = str(id) || slugify(label) || "phone";
  let uniqueId = desiredId;
  for (let n = 2; config.phones.some((phone) => phone.id === uniqueId); n += 1) {
    uniqueId = `${desiredId}-${n}`;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(uniqueId)) {
    throw new Error("id must be [a-z0-9-]");
  }

  const kind = signing === undefined ? "free-apple-id" : str(signing);
  if (!SIGNING_KINDS.includes(kind)) {
    throw new Error(`signing must be one of ${SIGNING_KINDS.join(", ")}`);
  }

  const used = new Set();
  for (const phone of config.phones) {
    if (phone.wdaPort) used.add(Number(phone.wdaPort));
    if (phone.mjpegPort) used.add(Number(phone.mjpegPort));
  }
  let wdaPort = FIRST_WDA_PORT;
  while (used.has(wdaPort) || used.has(wdaPort + MJPEG_PORT_OFFSET)) wdaPort += 1;

  const phone = {
    id: uniqueId,
    label: str(label) || uniqueId,
    udid: deviceUdid,
    btAddress: null,
    line: null,
    signing: kind,
    bundleId: str(bundleId) || null,
    wdaPort,
    mjpegPort: wdaPort + MJPEG_PORT_OFFSET,
    wdaTransport: "usb",
    wdaHost: null,
    wdaRemotePort: DEFAULT_WDA_REMOTE_PORT,
    mjpegRemotePort: DEFAULT_MJPEG_REMOTE_PORT,
    paused: false,
  };
  config.phones.push(phone);
  return phone;
}
