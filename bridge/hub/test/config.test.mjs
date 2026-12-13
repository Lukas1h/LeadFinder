import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
  adoptPhone,
  defaultConfigPath,
  DEFAULTS,
  loadConfig,
  saveConfig,
} from "../lib/config.mjs";

const dirs = [];

async function tmpDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-config-"));
  dirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeConfig(dir, value) {
  const file = path.join(dir, "config.json");
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

test("default config path is under ~/.leadfinder-hub", () => {
  assert.equal(defaultConfigPath(), path.join(os.homedir(), ".leadfinder-hub", "config.json"));
});

test("loadConfig fills defaults and expands ~ paths", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, { url: "http://127.0.0.1:9/", token: " tok " });

  const config = await loadConfig(file);

  assert.equal(config.url, "http://127.0.0.1:9");
  assert.equal(config.token, "tok");
  assert.equal(config.hostId, os.hostname());
  assert.deepEqual(config.bindIps, ["127.0.0.1"]);
  assert.equal(config.port, 8790);
  assert.equal(config.resignHour, 1);
  assert.deepEqual(config.phones, []);
  assert.equal(config.btctl, path.join(os.homedir(), "phonehub/btctl/btctl"));
  assert.equal(config.pmd, path.join(os.homedir(), "wda/venv/bin/pymobiledevice3"));
  assert.equal(config.configPath, file);
  // internal path never becomes part of the JSON
  assert.equal(Object.keys(config).includes("configPath"), false);
});

test("loadConfig rejects malformed files", async () => {
  const dir = await tmpDir();

  await assert.rejects(loadConfig(path.join(dir, "missing.json")), /config file not found/);
  await assert.rejects(loadConfig(await writeConfig(dir, "{not json")), /not valid JSON/);
  await assert.rejects(loadConfig(await writeConfig(dir, "[]")), /must be a JSON object/);
});

test("loadConfig validates phones and fills missing ports", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, {
    url: "http://127.0.0.1:9",
    token: "t",
    phones: [
      { id: "p1", udid: "u1", wdaPort: 8100 },
      { label: "iPhone SE 2", udid: "u2", signing: "trollstore" },
    ],
  });

  const config = await loadConfig(file);

  assert.equal(config.phones[0].label, "p1");
  assert.equal(config.phones[0].mjpegPort, 9100);
  assert.equal(config.phones[1].id, "iphone-se-2");
  assert.equal(config.phones[1].wdaPort, 8101);
  assert.equal(config.phones[1].mjpegPort, 9101);
  assert.equal(config.phones[1].line, null);
  assert.equal(config.phones[1].paused, false);
});

test("loadConfig rejects invalid signing, duplicate ids and bad lines", async () => {
  const dir = await tmpDir();
  const base = { url: "http://127.0.0.1:9", token: "t" };

  await assert.rejects(
    loadConfig(await writeConfig(dir, { ...base, phones: [{ id: "a", udid: "u", signing: "pirate" }] })),
    /signing must be one of/,
  );
  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [
          { id: "a", udid: "u1" },
          { id: "a", udid: "u2" },
        ],
      }),
    ),
    /duplicate id/,
  );
  await assert.rejects(
    loadConfig(await writeConfig(dir, { ...base, phones: [{ id: "a", udid: "u", line: "../x" }] })),
    /line must be/,
  );
});

test("saveConfig writes atomically with mode 600 and no configPath", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, {
    url: "http://127.0.0.1:9",
    token: "secret",
    phones: [{ id: "p1", udid: "u1", wdaPort: 8100, mjpegPort: 9100 }],
  });

  const config = await loadConfig(file);
  config.phones[0].paused = true;
  await saveConfig(config);

  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.token, "secret");
  assert.equal(saved.phones[0].paused, true);
  assert.equal("configPath" in saved, false);
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  const entries = await readdir(dir);
  assert.equal(entries.filter((name) => name.endsWith(".tmp")).length, 0);
});

test("adoptPhone assigns the next free port pair", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, {
    url: "http://127.0.0.1:9",
    token: "t",
    phones: [
      { id: "p1", udid: "u1", wdaPort: 8100, mjpegPort: 9100 },
      { id: "p2", udid: "u2", wdaPort: 8101, mjpegPort: 9101 },
    ],
  });
  const config = await loadConfig(file);

  const phone = adoptPhone(config, {
    udid: "00008101-000000000000001E",
    label: "iPhone 13 Mini",
    signing: "trollstore",
  });

  assert.equal(phone.id, "iphone-13-mini");
  assert.equal(phone.label, "iPhone 13 Mini");
  assert.equal(phone.wdaPort, 8102);
  assert.equal(phone.mjpegPort, 9102);
  assert.equal(phone.signing, "trollstore");
  assert.equal(phone.line, null);
  assert.equal(phone.paused, false);
  assert.equal(config.phones.length, 3);

  // The next adoption gets the next pair and a unique slug.
  const second = adoptPhone(config, { udid: "u4", label: "iPhone 13 Mini" });
  assert.equal(second.id, "iphone-13-mini-2");
  assert.equal(second.wdaPort, 8103);

  await saveConfig(config);
  const saved = await loadConfig(file);
  assert.deepEqual(
    saved.phones.map((p) => p.id),
    ["p1", "p2", "iphone-13-mini", "iphone-13-mini-2"],
  );
});

test("adoptPhone validates its input", async () => {
  const config = { ...DEFAULTS, phones: [] };
  assert.throws(() => adoptPhone(config, { label: "x" }), /udid is required/);
  assert.throws(() => adoptPhone(config, { udid: "u", signing: "nope" }), /signing must be/);
});
