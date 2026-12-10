import test from "node:test";
import assert from "node:assert/strict";

import {
  parseDfKOutput,
  parseTailscaleStatus,
  parseUsbIphones,
  parseWhoOutput,
} from "../lib/host.mjs";

// Real macOS df -k output (the container reports the same size for both rows).
const DF_OUTPUT = `Filesystem     1024-blocks      Used Available Capacity iused     ifree %iused  Mounted on
/dev/disk3s5     482797652 344905952  96850352    79% 3939708 968503520    0%   /System/Volumes/Data
/dev/disk3s1s1   482797652  19813040  96850352    17%  426713 968503520    0%   /
`;

test("df -k rows become byte counts keyed by mount point", () => {
  const disks = parseDfKOutput(DF_OUTPUT);

  assert.deepEqual(disks, [
    {
      mount: "/System/Volumes/Data",
      totalBytes: 482797652 * 1024,
      usedBytes: 344905952 * 1024,
      freeBytes: 96850352 * 1024,
    },
    {
      mount: "/",
      totalBytes: 482797652 * 1024,
      usedBytes: 19813040 * 1024,
      freeBytes: 96850352 * 1024,
    },
  ]);
});

test("df -k accepts the classic five-column form and spaces in mounts", () => {
  const disks = parseDfKOutput(`Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/disk4s1 1000 400 600 40% /Volumes/Time Machine
`);

  assert.deepEqual(disks, [
    {
      mount: "/Volumes/Time Machine",
      totalBytes: 1024000,
      usedBytes: 409600,
      freeBytes: 614400,
    },
  ]);
});

test("df -k header and garbage lines are ignored", () => {
  assert.deepEqual(parseDfKOutput(""), []);
  assert.deepEqual(parseDfKOutput("Filesystem 1024-blocks Used Available Capacity Mounted on\n"), []);
  assert.deepEqual(parseDfKOutput("df: /System/Volumes/Data: No such file or directory\n"), []);
  assert.deepEqual(parseDfKOutput(null), []);
});

const WHO_OUTPUT = `lukas    console  Dec 10 09:12
lukas    ttys000  Dec 10 09:14 (tmux(1234).%0)
sender   ttys001  Dec 10 09:15
lukas    ttys002  Dec 10 09:16
_screen  ttys003  Dec 10 09:17
`;

test("who output is de-duplicated and sorted", () => {
  assert.deepEqual(parseWhoOutput(WHO_OUTPUT), [
    "_screen",
    "lukas",
    "sender",
  ]);
  assert.deepEqual(parseWhoOutput(""), []);
  assert.deepEqual(parseWhoOutput(null), []);
});

const TAILSCALE_STATUS = {
  Version: "1.58.2-t123",
  Self: {
    HostName: "mac-mini",
    TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"],
    OS: "macOS",
    Online: true,
  },
  Peer: {
    "nodekey:1111111111111111": {
      HostName: "iphone",
      TailscaleIPs: ["100.64.0.7", "fd7a:115c:a1e0::7"],
      OS: "iOS",
      Online: true,
      LastSeen: "0001-01-01T00:00:00Z",
    },
    "nodekey:2222222222222222": {
      HostName: "macbook-air",
      TailscaleIPs: ["100.64.0.9"],
      OS: "macOS",
      Online: false,
      LastSeen: "2026-12-09T18:35:12.123456Z",
    },
  },
};

test("tailscale status keeps self and both peers", () => {
  const status = parseTailscaleStatus(TAILSCALE_STATUS);

  assert.deepEqual(status, {
    selfName: "mac-mini",
    selfIp: "100.101.102.103",
    peers: [
      {
        name: "iphone",
        ips: ["100.64.0.7", "fd7a:115c:a1e0::7"],
        os: "iOS",
        online: true,
        // Zero-time LastSeen for online peers normalizes to null.
        lastSeenAt: null,
      },
      {
        name: "macbook-air",
        ips: ["100.64.0.9"],
        os: "macOS",
        online: false,
        lastSeenAt: "2026-12-09T18:35:12.123456Z",
      },
    ],
  });
});

test("tailscale status tolerates missing sections", () => {
  assert.equal(parseTailscaleStatus(null), null);
  assert.equal(parseTailscaleStatus(undefined), null);
  assert.equal(parseTailscaleStatus("nope"), null);

  assert.deepEqual(parseTailscaleStatus({}), {
    selfName: null,
    selfIp: null,
    peers: [],
  });
});

const SYSTEM_PROFILER_USB = `USB:

    USB 3.1 Bus:

      Host Controller Driver: AppleT8122USBXHCI

        iPhone 12 Pro:

          Product ID: 0x12a8
          Vendor ID: 0x05ac (Apple Inc.)
          Version: 17.02
          Serial Number: F2LX9A1N0G5N
          Speed: Up to 480 Mb/s
          Manufacturer: Apple Inc.
          Location ID: 0x00100000 / 2

    USB 3.1 Bus:

      Host Controller Driver: AppleT8122USBXHCI

        Magic Keyboard:

          Product ID: 0x0267
          Vendor ID: 0x05ac (Apple Inc.)
          Serial Number: ABC123456789
          Manufacturer: Apple Inc.
          Location ID: 0x00200000
`;

test("system_profiler keeps only the iPhone block", () => {
  assert.deepEqual(parseUsbIphones(SYSTEM_PROFILER_USB), [
    {
      name: "iPhone 12 Pro",
      serial: "F2LX9A1N0G5N",
      productId: "0x12a8",
    },
  ]);
});

test("an iPhone heading is enough even without a known product id", () => {
  const text = `USB:

    iPhone:

      Product ID: 0x1290
      Serial Number: 000081010013554C3498801E
      Manufacturer: Apple Inc.
`;

  assert.deepEqual(parseUsbIphones(text), [
    {
      name: "iPhone",
      serial: "000081010013554C3498801E",
      productId: "0x1290",
    },
  ]);
});

test("no USB devices means an empty list", () => {
  assert.deepEqual(parseUsbIphones(""), []);
  assert.deepEqual(parseUsbIphones(null), []);
  assert.deepEqual(
    parseUsbIphones(`USB:

    USB31Bus:

      Host Controller Driver: AppleT8103USBXHCI
`),
    [],
  );
});
