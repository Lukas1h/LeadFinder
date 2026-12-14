// Bluetooth paired/connected state for every configured phone.
//
// `btctl list` (our tiny IOBluetooth CLI) is the source of truth; when it is
// not built/available we fall back to `system_profiler -json
// SPBluetoothDataType`. Addresses are compared case/separator-insensitively.
// `connect`/`pair` are the dashboard's manual buttons.

/** Last time the fallback failure was logged (avoid a warning every 15 s). */
let lastFailureLogAt = 0;
const FAILURE_LOG_INTERVAL_MS = 5 * 60 * 1000;

const silent = {
  info() {},
  warn() {},
  error() {},
};

/** E8-A7-30-12-CF-D3 / e8:a7:30:12:cf:d3 / e8a73012cfd3 → E8A73012CFD3. */
export function normalizeAddress(value) {
  return String(value ?? "")
    .toUpperCase()
    .replace(/[^0-9A-F]/g, "");
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function parseJsonLoose(input, open, close) {
  if (input && typeof input === "object") return input;
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // btctl may print a warning line before its JSON; take the outermost span.
    const start = raw.indexOf(open);
    const end = raw.lastIndexOf(close);
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

/**
 * Parse `btctl list` output:
 * `[{ "address": "E8-A7-...", "name": "…", "connected": true, "paired": true }]`
 */
export function parseBtctlList(text) {
  const data = parseJsonLoose(text, "[", "]");
  if (!Array.isArray(data)) return [];

  const devices = [];
  for (const entry of data) {
    const item = asObject(entry);
    if (!item) continue;
    const address = String(item.address ?? item.Address ?? "").trim();
    if (!address) continue;
    devices.push({
      address,
      name: typeof item.name === "string" ? item.name : typeof item.Name === "string" ? item.Name : null,
      connected: item.connected === true,
      paired: item.paired === undefined ? true : item.paired === true,
    });
  }
  return devices;
}

/**
 * Parse `system_profiler -json SPBluetoothDataType`. Accepts the JSON string or
 * the already-parsed object.
 */
export function parseSystemProfiler(input) {
  const data = parseJsonLoose(input, "{", "}");
  if (!data) return [];

  const groups = data.SPBluetoothDataType;
  if (!Array.isArray(groups)) return [];

  const devices = [];
  for (const group of groups) {
    const item = asObject(group);
    if (!item) continue;
    for (const [key, connected] of [
      ["device_connected", true],
      ["device_not_connected", false],
    ]) {
      const rawList = item[key];
      const list = Array.isArray(rawList) ? rawList : asObject(rawList) ? [rawList] : [];
      for (const wrapped of list) {
        const holder = asObject(wrapped);
        if (!holder) continue;
        for (const [name, info] of Object.entries(holder)) {
          const detail = asObject(info);
          const address = String(detail?.device_address ?? "").trim();
          if (!address) continue;
          devices.push({ address, name: String(name), connected, paired: true });
        }
      }
    }
  }
  return devices;
}

/**
 * Parse btctl's `{ "ok": true }` / `{ "ok": false, "error": "…" }` result from
 * the last JSON line of stdout. Returns null when stdout has no such object.
 */
export function parseBtctlPairResult(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") {
      return {
        ok: parsed.ok,
        error: typeof parsed.error === "string" && parsed.error ? parsed.error : null,
      };
    }
  }
  return null;
}

function findConfigPhone(config, phoneId) {
  return (config?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

function findStatePhone(state, phoneId) {
  return (state?.phones ?? []).find((phone) => phone.id === phoneId) ?? null;
}

async function runOr(ctx, cmd, args, timeoutMs) {
  if (!cmd) return null;
  try {
    return await ctx.run(cmd, args, { timeoutMs });
  } catch {
    return null;
  }
}

function runError(result) {
  if (!result) return "command did not run";
  if (result.timedOut) return "timed out";
  const text = String(result.stderr || result.stdout || "").trim().split("\n")[0];
  return text || `exit ${result.code ?? "?"}`;
}

function describeFailure(ctx, message) {
  const now = Date.now();
  if (now - lastFailureLogAt < FAILURE_LOG_INTERVAL_MS) return;
  lastFailureLogAt = now;
  (ctx.log ?? silent).warn(message);
}

/**
 * Refresh `state.phones[i].bluetooth` for every configured phone.
 *
 * @returns {Promise<Array<{address: string, name: string|null, connected: boolean, paired: boolean}>>}
 */
export async function pollBluetooth(ctx) {
  const config = ctx?.config ?? {};
  const state = ctx?.state ?? {};

  let devices = null;
  let btctlError = null;

  if (config.btctl) {
    const result = await runOr(ctx, config.btctl, ["list"], 15_000);
    if (result && result.code === 0 && !result.timedOut) {
      devices = parseBtctlList(result.stdout);
    } else {
      btctlError = runError(result);
    }
  } else {
    btctlError = "btctl is not configured";
  }

  if (devices === null) {
    const result = await runOr(ctx, "system_profiler", ["-json", "SPBluetoothDataType"], 60_000);
    if (result && result.code === 0 && !result.timedOut) {
      devices = parseSystemProfiler(result.stdout);
    } else {
      describeFailure(
        ctx,
        `bluetooth: btctl unavailable (${btctlError}); system_profiler failed (${runError(result)})`,
      );
      return [];
    }
  }

  const byAddress = new Map();
  for (const device of devices) {
    const key = normalizeAddress(device.address);
    if (key) byAddress.set(key, device);
  }

  for (const configPhone of config.phones ?? []) {
    const phone = findStatePhone(state, configPhone.id);
    if (!phone) continue;
    const key = normalizeAddress(configPhone.btAddress);
    const match = key ? byAddress.get(key) : null;
    phone.bluetooth = match
      ? {
          paired: match.paired !== false,
          connected: match.connected === true,
          name: match.name ?? null,
        }
      : null;
  }

  return devices;
}

/** Connect a configured phone's Bluetooth ACL: `btctl connect <addr>`. */
export async function connect(ctx, phoneId) {
  const config = ctx?.config ?? {};
  const phone = findConfigPhone(config, phoneId);
  if (!phone) return { ok: false, error: "unknown phone" };
  if (!phone.btAddress) return { ok: false, error: "phone has no btAddress" };
  if (!config.btctl) return { ok: false, error: "btctl is not configured" };

  const result = await runOr(ctx, config.btctl, ["connect", phone.btAddress], 30_000);
  if (!result || result.code !== 0 || result.timedOut) {
    const error = runError(result);
    (ctx.log ?? silent).warn(`bt: connect ${phone.btAddress} failed (${error})`);
    return { ok: false, error };
  }

  (ctx.log ?? silent).info(`bt: connect requested for ${phone.btAddress}`);
  return { ok: true };
}

/**
 * Pair a Bluetooth address: `btctl pair <addr>`.
 *
 * This only confirms the Mac side. Pairing a phone also needs the iPhone's
 * "Pair" alert tapped, which `pairing.mjs` (`pairPhone`) does through WDA; the
 * dashboard uses that instead of this raw call.
 */
export async function pair(ctx, address) {
  const addr = String(address ?? "").trim();
  if (!addr) return { ok: false, error: "address is required" };
  const btctl = ctx?.config?.btctl;
  if (!btctl) return { ok: false, error: "btctl is not configured" };

  const result = await runOr(ctx, btctl, ["pair", addr], 60_000);
  const parsed = parseBtctlPairResult(result?.stdout);
  if (parsed) {
    if (parsed.ok) {
      (ctx.log ?? silent).info(`bt: pair requested for ${addr}`);
      return { ok: true };
    }
    const error = parsed.error || "pairing failed";
    (ctx.log ?? silent).warn(`bt: pair ${addr} failed (${error})`);
    return { ok: false, error };
  }

  if (!result || result.code !== 0 || result.timedOut) {
    const error = runError(result);
    (ctx.log ?? silent).warn(`bt: pair ${addr} failed (${error})`);
    return { ok: false, error };
  }

  (ctx.log ?? silent).info(`bt: pair requested for ${addr}`);
  return { ok: true };
}
