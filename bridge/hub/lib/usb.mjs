// USB device list and battery level, read through pymobiledevice3.
//
// The hub only ever controls phones on a cable: entries whose
// `ConnectionType` is not "USB" (Wi-Fi / RemotePairing) are dropped, so a
// phone that silently hops onto Wi-Fi looks unplugged instead of being
// driven over the network.

const LIST_TIMEOUT_MS = 30_000;
const BATTERY_TIMEOUT_MS = 30_000;

function parseJson(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // pymobiledevice3 sometimes prints a warning before the payload; take
    // the outermost array/object.
    const start = raw.search(/[[{]/);
    if (start === -1) return null;
    const end = Math.max(raw.lastIndexOf("]"), raw.lastIndexOf("}"));
    if (end <= start) return null;
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

/** Case-insensitive field lookup: pmd has used several spellings over time. */
function field(object, names) {
  if (!object || typeof object !== "object") return undefined;
  for (const name of names) {
    const value = object[name];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  const lowered = new Set(names.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined && value !== null && value !== "" && lowered.has(key.toLowerCase())) {
      return value;
    }
  }
  return undefined;
}

function text(value) {
  if (value === undefined || value === null) return null;
  const str = String(value).trim();
  return str || null;
}

/**
 * Every entry in `pmd usbmux list` output, normalized but unfiltered.
 * Exported because resign.mjs needs the numeric `DeviceID` plumesign takes.
 */
export function parseUsbmuxEntries(jsonText) {
  const data = parseJson(jsonText);
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.devices)
      ? data.devices
      : Array.isArray(data?.data)
        ? data.data
        : [];

  const entries = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const udid = text(field(item, ["Identifier", "UniqueDeviceID", "UDID", "SerialNumber"]));
    if (!udid) continue;
    const deviceId = field(item, ["DeviceID", "DeviceId"]);
    entries.push({
      udid,
      name: text(field(item, ["DeviceName", "Name"])),
      productType: text(field(item, ["ProductType"])),
      iosVersion: text(field(item, ["ProductVersion", "iOSVersion"])),
      connectionType: text(field(item, ["ConnectionType", "Connection"])),
      deviceId: Number.isFinite(Number(deviceId)) && deviceId !== "" ? Number(deviceId) : null,
    });
  }
  return entries;
}

/** `[]` for no phones, and only entries on a USB cable. */
export function parseUsbmuxList(jsonText) {
  return parseUsbmuxEntries(jsonText)
    .filter((entry) => (entry.connectionType ?? "").toUpperCase() === "USB")
    .map(({ udid, name, productType, iosVersion, connectionType }) => ({
      udid,
      name,
      productType,
      iosVersion,
      connectionType,
    }));
}

function toBoolean(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (lowered === "true" || lowered === "yes" || lowered === "1") return true;
    if (lowered === "false" || lowered === "no" || lowered === "0") return false;
  }
  return null;
}

/** Parse `pmd diagnostics battery single` output; null when it has no level. */
export function parseBattery(jsonText) {
  const data = parseJson(jsonText);
  const root =
    data && typeof data === "object" && !Array.isArray(data)
      ? data.Diagnostics && typeof data.Diagnostics === "object"
        ? data.Diagnostics
        : data
      : null;
  if (!root) return null;

  const rawLevel = field(root, ["CurrentCapacity", "BatteryLevel", "Capacity"]);
  const level = Number(rawLevel);
  if (!Number.isFinite(level)) return null;

  const charging =
    toBoolean(field(root, ["IsCharging", "ExternalChargeCapable", "ExternalConnected"])) ?? false;

  return {
    level: Math.max(0, Math.min(100, Math.round(level))),
    charging,
  };
}

/** USB phones from `pmd usbmux list`. Throws when the command itself fails. */
export async function listUsb(ctx) {
  const pmd = requireCommand(ctx, "pmd");
  const result = await ctx.run(pmd, ["usbmux", "list"], { timeoutMs: LIST_TIMEOUT_MS });
  if (result.timedOut) throw new Error("usbmux list timed out");
  if (result.code !== 0) {
    throw new Error(`usbmux list failed (${result.code}): ${oneLine(result.stderr || result.stdout)}`);
  }
  return parseUsbmuxList(result.stdout);
}

/** Battery over USB (lockdown); null when the phone did not report a level. */
export async function battery(ctx, udid) {
  const pmd = requireCommand(ctx, "pmd");
  const result = await ctx.run(pmd, ["diagnostics", "battery", "single", "--udid", udid], {
    timeoutMs: BATTERY_TIMEOUT_MS,
  });
  if (result.timedOut) throw new Error("battery read timed out");
  if (result.code !== 0) {
    throw new Error(`battery read failed (${result.code}): ${oneLine(result.stderr || result.stdout)}`);
  }
  return parseBattery(result.stdout);
}

function requireCommand(ctx, key) {
  const command = ctx?.config?.[key];
  if (typeof command !== "string" || !command.trim()) {
    throw new Error(`config.${key} is not set`);
  }
  return command;
}

function oneLine(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}
