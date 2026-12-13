import test from "node:test";
import assert from "node:assert/strict";

import { battery, listUsb, parseBattery, parseUsbmuxEntries, parseUsbmuxList } from "../lib/usb.mjs";

const USB_ENTRY = {
  Identifier: "00008101-0013554C3498801E",
  DeviceID: 12,
  DeviceName: "iPhone 12 Pro",
  ProductType: "iPhone13,3",
  ProductVersion: "17.4.1",
  ConnectionType: "USB",
};

const NETWORK_ENTRY = {
  UniqueDeviceID: "00008030-000A454E2290402E",
  DeviceID: 13,
  DeviceName: "iPhone SE",
  ProductType: "iPhone12,8",
  ProductVersion: "16.7.8",
  ConnectionType: "Network",
};

test("usbmux list: an empty array means no phones", () => {
  assert.deepEqual(parseUsbmuxList("[]"), []);
  assert.deepEqual(parseUsbmuxList(""), []);
  assert.deepEqual(parseUsbmuxList("   "), []);
});

test("usbmux list: keeps USB entries and drops Network entries", () => {
  const phones = parseUsbmuxList(JSON.stringify([USB_ENTRY, NETWORK_ENTRY]));
  assert.deepEqual(phones, [
    {
      udid: "00008101-0013554C3498801E",
      name: "iPhone 12 Pro",
      productType: "iPhone13,3",
      iosVersion: "17.4.1",
      connectionType: "USB",
    },
  ]);
});

test("usbmux list: accepts Identifier or UniqueDeviceID and any key casing", () => {
  const phones = parseUsbmuxList(
    JSON.stringify([
      USB_ENTRY,
      { ...NETWORK_ENTRY, ConnectionType: "USB" },
      {
        identifier: "LOWER-CASE-UDID",
        deviceName: "Lower",
        productType: "iPhone15,2",
        productVersion: "18.1",
        connectionType: "usb",
      },
    ]),
  );
  assert.equal(phones.length, 3);
  assert.equal(phones[1].udid, NETWORK_ENTRY.UniqueDeviceID);
  assert.equal(phones[2].udid, "LOWER-CASE-UDID");
  assert.equal(phones[2].name, "Lower");
});

test("usbmux list: drops entries with no udid or an unknown connection type", () => {
  const phones = parseUsbmuxList(
    JSON.stringify([
      { DeviceName: "no udid", ConnectionType: "USB" },
      { Identifier: "SOME-UDID", DeviceName: "no type" },
      { Identifier: "DISK", ConnectionType: "Thunderbolt" },
      USB_ENTRY,
    ]),
  );
  assert.deepEqual(
    phones.map((phone) => phone.udid),
    [USB_ENTRY.Identifier],
  );
});

test("usbmux list: ignores warnings printed before the JSON payload", () => {
  const text = `WARNING: something noisy\n${JSON.stringify([USB_ENTRY])}\n`;
  assert.equal(parseUsbmuxList(text).length, 1);
});

test("usbmux list: malformed JSON is treated as no phones", () => {
  assert.deepEqual(parseUsbmuxList("not json"), []);
  assert.deepEqual(parseUsbmuxList('{"devices": "nope"}'), []);
});

test("usbmux entries keep the numeric DeviceID plumesign needs", () => {
  const entries = parseUsbmuxEntries(JSON.stringify([USB_ENTRY, NETWORK_ENTRY]));
  assert.equal(entries[0].deviceId, 12);
  assert.equal(entries[1].deviceId, 13);
  assert.equal(entries[1].connectionType, "Network");
});

test("battery: CurrentCapacity + IsCharging", () => {
  assert.deepEqual(parseBattery('{"CurrentCapacity":82,"IsCharging":true}'), {
    level: 82,
    charging: true,
  });
  assert.deepEqual(parseBattery('{"CurrentCapacity":41,"IsCharging":false}'), {
    level: 41,
    charging: false,
  });
});

test("battery: string numbers and ExternalChargeCapable fallback", () => {
  assert.deepEqual(parseBattery('{"CurrentCapacity":"55","ExternalChargeCapable":1}'), {
    level: 55,
    charging: true,
  });
  assert.deepEqual(parseBattery('{"CurrentCapacity":"9","ExternalChargeCapable":0}'), {
    level: 9,
    charging: false,
  });
});

test("battery: IsCharging wins over ExternalChargeCapable", () => {
  assert.deepEqual(
    parseBattery('{"CurrentCapacity":30,"IsCharging":false,"ExternalChargeCapable":true}'),
    { level: 30, charging: false },
  );
});

test("battery: clamps to 0-100 and rounds", () => {
  assert.equal(parseBattery('{"CurrentCapacity":150}').level, 100);
  assert.equal(parseBattery('{"CurrentCapacity":-2}').level, 0);
  assert.equal(parseBattery('{"CurrentCapacity":49.6}').level, 50);
});

test("battery: missing level or invalid JSON is null", () => {
  assert.equal(parseBattery("{}"), null);
  assert.equal(parseBattery('{"Foo":1}'), null);
  assert.equal(parseBattery(""), null);
  assert.equal(parseBattery("nope"), null);
});

test("battery: reads a nested Diagnostics payload defensively", () => {
  assert.deepEqual(parseBattery('{"Diagnostics":{"CurrentCapacity":77,"IsCharging":1}}'), {
    level: 77,
    charging: true,
  });
});

test("listUsb calls pmd usbmux list and filters to USB", async () => {
  const calls = [];
  const ctx = {
    config: { pmd: "/fake/pmd" },
    run: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return {
        code: 0,
        stdout: JSON.stringify([USB_ENTRY, NETWORK_ENTRY]),
        stderr: "",
        timedOut: false,
      };
    },
  };

  const phones = await listUsb(ctx);
  assert.equal(phones.length, 1);
  assert.equal(phones[0].udid, USB_ENTRY.Identifier);
  assert.deepEqual(calls, [
    { cmd: "/fake/pmd", args: ["usbmux", "list"], options: { timeoutMs: 30_000 } },
  ]);
});

test("listUsb throws when pmd itself fails (caller keeps the last state)", async () => {
  const ctx = {
    config: { pmd: "/fake/pmd" },
    run: async () => ({ code: 1, stdout: "", stderr: "usbmuxd not running", timedOut: false }),
  };
  await assert.rejects(() => listUsb(ctx), /usbmuxd not running/);
});

test("battery reads pmd diagnostics battery single for one udid", async () => {
  const calls = [];
  const ctx = {
    config: { pmd: "/fake/pmd" },
    run: async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: '{"CurrentCapacity":66,"IsCharging":true}', stderr: "", timedOut: false };
    },
  };

  const level = await battery(ctx, "UDID-1");
  assert.deepEqual(level, { level: 66, charging: true });
  assert.deepEqual(calls[0].args, ["diagnostics", "battery", "single", "--udid", "UDID-1"]);
});
