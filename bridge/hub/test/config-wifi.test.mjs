import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { adoptPhone, loadConfig, saveConfig } from "../lib/config.mjs";

const dirs = [];

async function tmpDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hub-config-wifi-"));
  dirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeConfig(dir, value) {
  const file = path.join(dir, "config.json");
  await writeFile(file, JSON.stringify(value));
  return file;
}

const base = { url: "http://127.0.0.1:9", token: "t" };

test("config: usb is the default transport; wifi fields default when present", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, {
    ...base,
    phones: [
      { id: "usb1", udid: "u1", wdaPort: 8100 },
      {
        id: "wifi1",
        udid: "u2",
        signing: "trollstore",
        wdaPort: 8101,
        mjpegPort: 9101,
        wdaTransport: "wifi",
        wdaHost: "192.168.1.39",
      },
      {
        id: "wifi2",
        udid: "u3",
        signing: "trollstore",
        wdaTransport: "wifi",
        wdaHost: "hahn-6s.local",
        wdaRemotePort: 8200,
        mjpegRemotePort: 9200,
      },
    ],
  });

  const config = await loadConfig(file);
  const [usb, wifi1, wifi2] = config.phones;

  assert.equal(usb.wdaTransport, "usb");
  assert.equal(usb.wdaHost, null);
  assert.equal(usb.wdaRemotePort, 8100);
  assert.equal(usb.mjpegRemotePort, 9100);

  assert.equal(wifi1.wdaTransport, "wifi");
  assert.equal(wifi1.wdaHost, "192.168.1.39");
  assert.equal(wifi1.wdaRemotePort, 8100);
  assert.equal(wifi1.mjpegRemotePort, 9100);
  assert.equal(wifi1.wdaPort, 8101);
  assert.equal(wifi1.mjpegPort, 9101);

  assert.equal(wifi2.wdaHost, "hahn-6s.local");
  assert.equal(wifi2.wdaRemotePort, 8200);
  assert.equal(wifi2.mjpegRemotePort, 9200);
  // Local ports stay required/auto-assigned for wifi phones too.
  assert.equal(wifi2.wdaPort, 8102);
  assert.equal(wifi2.mjpegPort, 9102);
});

test("config: usb phones normalize wdaHost to null", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, {
    ...base,
    phones: [{ id: "p1", udid: "u1", wdaTransport: "usb", wdaHost: "192.168.1.9" }],
  });
  const config = await loadConfig(file);
  assert.equal(config.phones[0].wdaTransport, "usb");
  assert.equal(config.phones[0].wdaHost, null);
});

test("config: rejects bad transport, missing/bad host and bad remote ports", async () => {
  const dir = await tmpDir();

  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [{ id: "a", udid: "u", wdaTransport: "bluetooth" }],
      }),
    ),
    /wdaTransport must be/,
  );
  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [{ id: "a", udid: "u", wdaTransport: "wifi" }],
      }),
    ),
    /wdaHost is required/,
  );
  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [{ id: "a", udid: "u", wdaTransport: "wifi", wdaHost: "http://x" }],
      }),
    ),
    /wdaHost must be/,
  );
  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [{ id: "a", udid: "u", wdaTransport: "wifi", wdaHost: "999.1.1.1" }],
      }),
    ),
    /wdaHost must be/,
  );
  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [
          {
            id: "a",
            udid: "u",
            wdaTransport: "wifi",
            wdaHost: "192.168.1.39",
            wdaRemotePort: 70000,
          },
        ],
      }),
    ),
    /wdaRemotePort must be a TCP port/,
  );
  await assert.rejects(
    loadConfig(
      await writeConfig(dir, {
        ...base,
        phones: [
          {
            id: "a",
            udid: "u",
            wdaTransport: "wifi",
            wdaHost: "192.168.1.39",
            mjpegRemotePort: 0,
          },
        ],
      }),
    ),
    /mjpegRemotePort must be a TCP port/,
  );
});

test("config: saveConfig round-trips wifi fields; adopt gets usb defaults", async () => {
  const dir = await tmpDir();
  const file = await writeConfig(dir, {
    ...base,
    phones: [
      {
        id: "wifi1",
        label: "iPhone 6s Plus",
        udid: "u1",
        signing: "trollstore",
        wdaPort: 8102,
        mjpegPort: 9102,
        wdaTransport: "wifi",
        wdaHost: "192.168.1.39",
        wdaRemotePort: 8100,
        mjpegRemotePort: 9100,
      },
    ],
  });

  const config = await loadConfig(file);
  const adopted = adoptPhone(config, {
    udid: "u2",
    label: "iPhone 14",
    signing: "trollstore",
  });
  assert.equal(adopted.wdaTransport, "usb");
  assert.equal(adopted.wdaHost, null);
  assert.equal(adopted.wdaRemotePort, 8100);
  assert.equal(adopted.mjpegRemotePort, 9100);

  config.phones[0].paused = true;
  await saveConfig(config);

  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.phones[0].wdaTransport, "wifi");
  assert.equal(saved.phones[0].wdaHost, "192.168.1.39");
  assert.equal(saved.phones[0].wdaRemotePort, 8100);
  assert.equal(saved.phones[0].mjpegRemotePort, 9100);

  const reloaded = await loadConfig(file);
  assert.equal(reloaded.phones[0].paused, true);
  assert.equal(reloaded.phones[0].wdaTransport, "wifi");
  assert.equal(reloaded.phones[0].wdaHost, "192.168.1.39");
  assert.equal(reloaded.phones[1].wdaTransport, "usb");
});
