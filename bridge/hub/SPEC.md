# Phone hub — spec

One long-running process on the phone Mac (the iMac `imac-server`, macOS user
`phonectl`) that keeps every plugged-in iPhone controllable and reports to
LeadFinder. It replaces the MacBook's `~/wda/control/run.sh` bash supervisor,
the per-phone Python control pages (8780/8781) and `resign.sh`.

**What it does NOT do: send texts.** Texts are sent by the per-line
`map-bridge.mjs` LaunchAgents (`com.leadfinder.map-bridge.<line>`), which stay
separate processes so a hub bug can never stop or double a send. The hub only
watches them and can restart them (`launchctl kickstart -k`).

Design rules:
- **USB by default; Wi-Fi only when configured.** Phones are on a USB cable
  unless their config sets `wdaTransport: "wifi"` (a jailbroken/TrollStore WDA
  started on the phone itself — see "Wi-Fi phones" below). No RemotePairing
  mode, no `tcpfwd.py`, no remembered Wi-Fi IPs for USB phones. (Every phone's
  Wi-Fi IP is still shown, read from WDA `/status`.)
- Node ≥ 18, **no npm dependencies** (same as `bridge/imessage`), ESM `.mjs`.
  Runs with the bundled node at `~/leadfinder-bridge/node/bin/node`.
- Every external command goes through `lib/proc.mjs` (timeouts, no shell).
- Never crash the process on one phone's error: catch per phone per tick.
- Tests: `node --test bridge/hub/test/` must pass on a Mac with no phones,
  no pymobiledevice3, no network (inject fake runners / fake fetch).

## Layout

```
bridge/hub/
  hub.mjs                 main: load config, build ctx, start loops + http
  lib/config.mjs          load/save ~/.leadfinder-hub/config.json
  lib/state.mjs           the shared in-memory state object + helpers
  lib/proc.mjs            run(cmd,args,{timeoutMs}) and Supervised child processes
  lib/usb.mjs             usbmux device list, lockdown info, battery over USB
  lib/wda.mjs             per-phone WebDriverAgent supervisor (runner + forwards + health)
  lib/resign.mjs          re-sign + reinstall WDA (free Apple ID), nightly scheduler
  lib/smssync.mjs         nightly sms.db backup + text check, nightly scheduler
  lib/screenshot.mjs      on-demand thread screenshots via WDA (from the web inbox)
  lib/attributed-body.mjs copy of bridge/imessage's attributedBody decoder
  lib/bluetooth.mjs       paired/connected via `btctl list`; connect/pair
  lib/pairing.mjs         pair via btctl + WDA taps the iPhone's alert; Show Notifications
  lib/bridges.mjs         map-bridge LaunchAgents: status file, running, kickstart
  lib/alerts.mjs          raise/clear alerts, push to LeadFinder once per occurrence
  lib/leadfinder.mjs      POST /api/hub/v1/report every 60 s; POST /api/hub/v1/alert
  lib/http.mjs            dashboard + JSON API + WDA/MJPEG proxy
  web/                    dashboard (index.html, app.js, style.css) — static
  btctl/btctl.swift       tiny IOBluetooth CLI (list / connect / pair)
  install.sh              installs on the Mac (LaunchAgent com.leadfinder.phonehub)
  test/*.test.mjs
```

## Config — `~/.leadfinder-hub/config.json` (chmod 600)

```json
{
  "url": "https://gallery.lukashahn.art",
  "token": "<hub token>",
  "hostId": "imac-server",
  "bindIps": ["127.0.0.1", "100.113.63.78"],
  "port": 8790,
  "pmd": "/Users/phonectl/wda/venv/bin/pymobiledevice3",
  "python": "/Users/phonectl/wda/venv/bin/python",
  "plumesign": "/Users/phonectl/wda/bin/plumesign",
  "rcodesign": "/Users/phonectl/.cargo/bin/rcodesign",
  "plumeKeyGlob": "/Users/phonectl/.config/PlumeImpactor/keys",
  "wdaApp": "/Users/phonectl/wda/wda-ci/WebDriverAgentRunner-Runner.app",
  "btctl": "/Users/phonectl/phonehub/btctl/btctl",
  "resignHour": 1,
  "smsSyncHour": 3,
  "smsBackupDir": "/Users/phonectl/.leadfinder-hub/backups",
  "sqlite3": "/usr/bin/sqlite3",
  "smsSyncSince": "2026-12-14T00:00:00-08:00",
  "smsSyncDays": 7,
  "phones": [
    {
      "id": "iphone-12-pro", "label": "iPhone 12 Pro",
      "udid": "00008101-0013554C3498801E",
      "btAddress": "E8-A7-30-12-CF-D3",
      "line": "sac",
      "signing": "free-apple-id",
      "bundleId": "com.lfphone.wda.xctrunner",
      "wdaPort": 8101, "mjpegPort": 9101,
      "paused": false
    },
    {
      "id": "iphone-se-2", "label": "iPhone SE 2",
      "udid": "00008030-000A454E2290402E",
      "btAddress": "60-7E-C9-C0-A1-48",
      "line": "pdx",
      "signing": "trollstore",
      "bundleId": "com.facebook.WebDriverAgentRunner.xctrunner",
      "wdaPort": 8100, "mjpegPort": 9100,
      "paused": false
    }
  ]
}
```

- `line` = the map-bridge line key: its LaunchAgent is
  `com.leadfinder.map-bridge.<line>`, config `~/.leadfinder-map-<line>.json`,
  status file `~/.leadfinder-map-<line>-status.json`. null = no line.
- `signing`: `"free-apple-id"` (re-signed nightly, 7-day profile),
  `"trollstore"` (never expires, never re-signed), `"none"` (no WDA).
- `paused: true` = the hub stops WDA for that phone and leaves it alone
  (for testing by hand). Toggled from the dashboard, saved to config.
- Defaults for missing keys live in `config.mjs`; `saveConfig()` writes
  atomically (tmp + rename) with mode 600.
- Unknown phone on USB (udid not in config) → listed in `state.unknownUsb`;
  the dashboard's "Adopt" posts `{id,label,signing,bundleId}` and the hub
  appends it with the next free ports (wdaPort from 8100 up, mjpegPort =
  wdaPort + 1000).

## Wi-Fi phones

A phone can opt out of USB WDA management with per-phone config fields:

```json
{
  "id": "iphone-6s-plus", "signing": "trollstore",
  "wdaPort": 8102, "mjpegPort": 9102,
  "wdaTransport": "wifi",
  "wdaHost": "192.168.1.39",
  "wdaRemotePort": 8100, "mjpegRemotePort": 9100
}
```

- `wdaTransport` is `"usb"` (default) or `"wifi"`. `wdaHost` (IPv4 or
  hostname) is required for `"wifi"` and `null` for USB. `wdaRemotePort`
  (default 8100) and `mjpegRemotePort` (default 9100) are the ports on the
  phone. `wdaPort`/`mjpegPort` stay the local ports and are required too.
  `saveConfig()` writes all of these back (adopt/pause do).
- `wda.mjs` does not require USB and never starts the pymobiledevice3 runner,
  mounter or usbmux forwards for a Wi-Fi phone (TrollStore starts WDA on the
  phone; the hub cannot relaunch it). Instead it keeps two in-process TCP
  forwards up via `lib/tcpforward.mjs`: `127.0.0.1:<wdaPort> ->
  <wdaHost>:<wdaRemotePort>` and `127.0.0.1:<mjpegPort> ->
  <wdaHost>:<mjpegRemotePort>`. The HTTP proxy, MJPEG stream and screenshot
  module therefore keep talking to `127.0.0.1` unchanged. `ctx.createTcpForward`
  injects the factory for tests.
- Health is the usual `GET http://127.0.0.1:<wdaPort>/status` (`value.ready ===
  true`). Ready → `"ready"` (plus `wifiIp` from `value.ios.ip`); not ready →
  `"starting"` for the first 90 s after the forwards came up, then `"down"`
  with `lastError`. There is no restart/backoff of WDA itself: a stopped
  forward is simply re-created. `paused` and `signing: "none"` behave as for
  USB; re-signing never applies. The state passed to `setWda` carries
  `transport: "usb" | "wifi"` and, for Wi-Fi, `host` (the current target host).
- The 10-minute `wda-down` alert is kept; for Wi-Fi its body says it is a
  Wi-Fi phone and WDA must be reopened on the phone (TrollStore app).
- **IP drift:** when `wdaHost` is an IPv4 address and the phone has been
  not-ready for 3 consecutive checks, at most every 10 minutes the supervisor
  probes `http://<a.b.c>.1-254:<wdaRemotePort>/status` on the same /24
  (concurrency ≤ 32, 1.5 s timeout, `ctx.fetch`). Hosts answering
  `value.ready === true` are kept, minus any IP equal to another configured
  phone's current `state.phones[*].wifiIp`. Exactly one candidate → the
  forwards' target is switched (`setTarget`), `phone.wdaHostResolved` is set in
  state, the config's `wdaHost` is updated and saved via `ctx.saveConfig`, and
  the change is logged at info. Zero or multiple → warn and do nothing.
- `smssync.mjs` and `resign.mjs` need USB: a Wi-Fi phone is skipped/refused with
  `Wi-Fi phone: needs USB` (never re-signed). `screenshot.mjs` only gates on
  `wda.state === "ready"`, so it works through the forward. `hub.mjs`
  `pollUsbOnce` is unchanged; `state.mjs` seeds `wdaTransport` per phone.

## Shared state (`lib/state.mjs`) — also the dashboard's `/api/state` body

```js
{
  version: "hub-1.0.0",
  startedAt, now,                         // ISO strings
  host: { hostname, macos, uptimeSec, loadavg:[3], memTotalBytes, memFreeBytes,
          diskFreeBytes, tailscaleIp },
  phones: [ PhoneState ],                 // config order
  unknownUsb: [ { udid, name, productType, iosVersion } ],
  leadfinder: { lastReportAt, lastOk, lastError },
  alerts: [ { key, phoneId|null, title, body, since } ],   // currently raised
}

PhoneState = {
  id, label, udid, btAddress, line, signing, paused,
  usb:  { connected, name, productType, iosVersion, since } ,
  battery: { level /*0-100*/, charging, at } | null,       // over USB (lockdown)
  wifiIp: string|null,                                     // from WDA /status
  wda:  { state: "unplugged"|"paused"|"starting"|"ready"|"down"|"resigning"|"disabled",
          since, lastError, restarts24h, lastReadyAt, wdaPort, mjpegPort },
  resign: { lastAt, lastOk, lastError, nextAt, profileExpiresAt } | null,
  smsSync: { state: "idle"|"queued"|"running", lastAt, lastOk, lastError,
             lastResult, nextAt },                         // lastResult = server reply
  bluetooth: { paired, connected, name } | null,           // from btctl list (ACL link)
  pairing: { state: "pairing"|"ok"|"failed", at, error } | null,  // last BT pairing run
  screenshot: { state: "capturing"|"done"|"failed", at, error } | null,  // last thread screenshot
  map: { bridgeLoaded, bridgeRunning, pid, connected, connectedSince,
         lastDisconnectAt, lastError, statusAt, snapshot } | null,
  assignment: { lineId, linePhone, marketKey, marketLabel, autoSend, pausedReason } | null,
                                                           // from LeadFinder's report response
  queue: { pending: [QueueItem], upcoming: [QueueItem], sentToday, cap,
           nextSendAt, at } | null,                        // from LeadFinder, see below
  stats: LineStats | null,                                 // from LeadFinder, see below
}
QueueItem = { id, kind /* "manual" | "auto_cold" | "cold_queue" */, name, to,
              preview, status, createdAt, city /* cold_queue: listing city; else null */ }

// The line's numbers for the wall dashboard (src/lib/phoneHub/lineStats.ts).
// Names are first name + last initial only ("Jane D."); it hangs on a wall.
LineStats = {
  at,                                   // when LeadFinder computed it
  sentToday, cap, sent7d, failed7d,     // auto_cold sends (same counts as /server)
  repliesToday, replies7d,              // distinct numbers that texted the line in (local today / 7 d)
  replyRate7d, replyRate30d,            // { texts, replied, rate|null }: auto_cold texts sent in the
                                        // window and ≥ 12 h old, answered by an inbound text on the line
  recentReplies: [ { who|null, preview /* ≤ 60 chars */, at, intent|null } ],  // newest inbound per
                                        // number, newest first, 5, last 30 d
  booked7d, booked30d, bookedTotal,     // bookings created after their contact agent got a cold
                                        // text from this line
  due: { reason /* off|paused|outside_window|cap_reached|waiting_gap|due */, nextAt|null },
                                        // pacing.ts coldSendDue(): why/when the next cold text goes
  status: { autoSend, pausedReason, lastSeenAt /* map-bridge heartbeat */,
            bluetoothConnected|null, connectedSince|null, disconnects24h|null },
  errors: [ { at, kind, severity /* warn|error */, title, detail|null } ],  // bridge_events for the
                                        // line or phone, last 24 h, newest 5
  failedToday, lastFailure: { at, error|null } | null,  // failed outbox rows since local midnight
}
```

## Module contracts

Every module gets one `ctx`:
`{ config, state, log, run, alert, clearAlert, saveConfig, now: () => Date }`.
`log.info/warn/error(msg)` prints `ISO-time [module] msg`.

### proc.mjs
- `run(cmd, args, { timeoutMs = 30000, env, cwd }) → Promise<{ code, stdout, stderr, timedOut }>`
  (never rejects for a non-zero exit; `execFile` style, no shell).
- `class Supervised { constructor({ name, cmd, args, logFile, onExit }) start() stop() running pid startedAt }`
  — spawns detached into its own process group, appends stdout/stderr to
  `logFile`, `stop()` sends SIGTERM to the group then SIGKILL after 5 s.
  On hub exit (SIGTERM/SIGINT) every Supervised child is stopped.

### usb.mjs
- `listUsb(ctx) → [{ udid, name, productType, iosVersion, connectionType }]`
  from `pmd usbmux list` (JSON array; `[]` when none; keep only
  `ConnectionType === "USB"`). Field names in pymobiledevice3 11.x output:
  `Identifier`/`UniqueDeviceID`, `DeviceName`, `ProductType`, `ProductVersion`,
  `ConnectionType` — parse defensively, accept either key.
- `battery(ctx, udid) → { level, charging } | null` from
  `pmd diagnostics battery single --udid <udid>` (JSON; keys
  `CurrentCapacity`, `IsCharging`/`ExternalChargeCapable` — defensive).
- Polled every 10 s (list) and 60 s (battery, only connected phones).

### wda.mjs — `createWdaSupervisor(ctx, phoneId)` → `{ tick(), restart(reason), stop(), isBusy }`
Called every 10 s. Per tick, for its phone:
1. `paused` → stop children, state `paused`. `signing: "none"` → `disabled`.
2. Not on USB → stop children, state `unplugged`.
3. A re-sign is running → state `resigning`, do nothing else.
4. Ensure children (each a `Supervised`, logs in `~/.leadfinder-hub/logs/<id>-*.log`):
   - runner: `pmd developer dvt xcuitest <bundleId> --udid <udid>` plus
     `--userspace` when iOS major ≥ 17. Before the first start on a USB
     connect: `pmd mounter auto-mount --udid <udid>` (ignore failure for 17+).
   - forwards: `pmd usbmux forward --udid <udid> <wdaPort> 8100` and
     `... <mjpegPort> 9100`.
5. Health: `GET http://127.0.0.1:<wdaPort>/status` (5 s timeout). `value.ready === true`
   → `ready`, record `wifiIp` from `value.ios.ip`. Otherwise count failures; at
   3 in a row (or a child exited) restart all three children, with backoff
   30 s → 1 m → 2 m → 5 m (cap) between restarts; state `starting` for the first
   90 s after a start, `down` after.
6. Alerts: `wda-down:<id>` raised when on USB, not paused, and not ready for
   10 min; cleared when ready. If the runner log's last 50 lines contain
   any of `profile has not been explicitly trusted`, `expired`,
   `ApplicationVerificationFailed`, `no code signature`, `Invalid code signature`
   (case-insensitive) and the phone is `free-apple-id` → ask resign.mjs for an
   immediate re-sign (at most once per 6 h).

### resign.mjs
- `resignPhone(ctx, phoneId, { reason }) → { ok, error }` — only for
  `signing: "free-apple-id"`, phone must be on USB. Marks the phone
  `resigning` (wda supervisor stops its children while it runs), then the same
  steps as the MacBook's `resign.sh` (see SPEC appendix A), working in
  `~/.leadfinder-hub/resign/<id>/` (fresh each time), each step with its own
  timeout (plumesign 5 min). The usbmux numeric DeviceID for plumesign comes
  from `pmd usbmux list` (`DeviceID`). Success requires "Installation complete"
  in plumesign's output. Then reads `profileExpiresAt` from the signed app's
  `embedded.mobileprovision` (`security cms -D -i <file>` → plist
  `ExpirationDate`). Writes the result to `state.phones[i].resign` and persists
  `{ lastAt, lastOk, lastError, profileExpiresAt }` per phone in
  `~/.leadfinder-hub/resign-state.json` (survives restarts).
  After it finishes, the wda supervisor restarts the runner; the re-sign only
  counts as ok once WDA reports ready within 3 min (else `ok: false`,
  `error: "installed but WebDriverAgent did not start"`).
- Only one re-sign at a time across all phones (a queue).
- **Scheduler**: every day at `resignHour`:00 local time, re-sign every
  `free-apple-id` phone that is on USB and not paused, one after another.
  `nextAt` = next 01:00. A phone not on USB at 01:00 → alert
  `resign:<id>` "couldn't re-sign: not plugged in". Missed run (hub was down at
  01:00) → run at start if `lastAt` is older than 24 h.
- Failure → alert `resign:<id>` with the error (first 300 chars). Success clears it.
- Extra alert `profile-expiring:<id>` when `profileExpiresAt` is under 48 h away.
- Pure helper exported for tests: `nextRunAt(now, hour) → Date`.

### smssync.mjs
- **Scheduler**: every day at `smsSyncHour`:00 local time (default 3), check
  every configured phone that is on USB and not paused, one phone at a time
  across the hub. A phone that is re-signing (`isResigning`) is waited for.
  Missed run: 5 min after startup, check phones whose `lastAt` is over 26 h old.
  A phone unplugged at the hour is retried on a later tick once plugged in.
  Pure helper exported for tests: `nextRunAt(now, hour) → Date`.
- **One check** for a phone:
  1. `run(config.pmd, ["backup2","backup","--udid",udid,"--only","sms",backupDir], { timeoutMs: 3h })`
     into `config.smsBackupDir` (default `~/.leadfinder-hub/backups`, incremental,
     kept between runs). Non-zero/timeout → failure: error = last 300 chars of
     stderr/stdout, ANSI stripped.
     Afterwards (success or not) `ctx.restartWda(phoneId)`: on iOS 26 the backup
     leaves WDA "Not authorized for performing UI testing actions" until it
     restarts. `--only sms` still transfers the whole backup (~16 min for the
     12 Pro); it only discards the rest locally.
  2. Find sms.db via `sqlite3 "file:<backupDir>/<udid>/Manifest.db?immutable=1" "select
     fileID from Files where domain='HomeDomain' and relativePath='Library/SMS/sms.db'"`
     → `<backupDir>/<udid>/<fileID[0:2]>/<fileID>` (expected
     `3d0d7e5fb2ce288813306e4d4636395e047a3d28`).
  3. Copy sms.db (+ `-wal`/`-shm` if present) to a fresh temp dir under
     `~/.leadfinder-hub/tmp/`, query the copy with `config.sqlite3 -json`
     (default `/usr/bin/sqlite3`), delete the temp dir in `finally`. Apple dates
     are ns since 2001-01-01 UTC (< 1e12 = seconds); `date_delivered` 0 → null.
     `since` = max(`config.smsSyncSince` default `2026-12-14T00:00:00-08:00`,
     now − `config.smsSyncDays` default 7 days).
  4. Map rows: skip style 43 (group chats), missing handles and duplicate guids;
     text = `m.text` if non-empty, else decoded with the copied attributed-body
     decoder, else null.
  5. POST `/api/hub/v1/sms-sync` with `{ phoneId, udid, ok: true,
     backupStartedAt, backupFinishedAt, since, messages }` (failure in steps
     1–4 → `ok: false, error, messages: []`). A failed POST is retried up to 3
     times, 1 min apart, then logged and given up. Logs carry counts only —
     never message text or phone numbers.
- State: `state.phones[i].smsSync = { state, lastAt, lastOk, lastError,
  lastResult, nextAt }`; persists `{ lastAt, lastOk, lastError, lastResult }`
  per phone in `~/.leadfinder-hub/smssync-state.json`.
- `requestSmsSync(phoneId)` → `{ ok: true, started: true }` immediately
  (`{ ok: false, error }` for unknown/unplugged), used by the dashboard's
  "Check texts" button (`POST /api/phones/:id/sms-sync`). A manual check is
  queued behind a running one.

### screenshot.mjs — `createScreenshotController(ctx)` → `{ enqueue(list), pendingCount }`
On-demand thread screenshots (since 2026-12-17), requested from the web inbox
(`screenshot_requests` in LeadFinder; the hub never creates requests). The
report reply's `screenshots: [{ id, phoneId, handle }]` is handed to
`ctx.onScreenshots` by leadfinder.mjs; `enqueue` queues them (deduped by id
while queued or running) and drains one capture at a time across the hub:
1. Refuse a paused phone or one whose `wda.state !== "ready"`; wait (up to
   60 s) while that phone is `pairing.state === "pairing"` or
   `ctx.resign.isResigning(phoneId)`, then fail with that in the error.
2. `POST /wda/unlock` (best-effort), open a WDA session with no bundleId
   (pairing.mjs's exported `WdaClient`; Messages refuses a bundleId launch —
   FBSOpenApplicationServiceErrorDomain InvalidRequest), then
   `POST /session/:id/url` with `sms:<handle>` (opens Messages on the existing
   thread), settle 4 s, drag the keyboard down (`/wda/dragfromtoforduration`
   from 62% to 85% of the window height — the deep link leaves it up), settle
   1 s, `GET /session/:id/screenshot`.
3. Always clean up (`POST /wda/homescreen`, delete the session), then POST
   the result to `/api/hub/v1/screenshot-result`: `{ id, phoneId, ok: true,
   imageBase64 }` or `{ id, phoneId, ok: false, error }` (120 s timeout).
   A failed delivery of a good capture is logged, never re-reported as a
   failed capture — the server-side request simply expires.
`screenshot` state on the phone is updated at capture start/finish. Injectable
for tests: `ctx.fetch`, `ctx.sleep`, and `options.postResult`.

### bluetooth.mjs
- `btctl list` prints JSON `[{ "address": "E8-A7-30-12-CF-D3", "name": "…", "connected": true, "paired": true }]`
  (paired devices only). Polled every 15 s → `phone.bluetooth`
  (match by address, case/separator-insensitive).
- `connect(ctx, phoneId)` → `btctl connect <addr>`; `pair(ctx, addr)` → `btctl pair <addr>`
  (Mac side only — the dashboard's pairing button goes through pairing.mjs,
  because the iPhone's alert also needs a tap). Results are btctl's last JSON
  line (`parseBtctlPairResult`).
- Fallback when btctl is missing: `system_profiler -json SPBluetoothDataType`
  (`device_connected` / `device_not_connected` arrays of `{ "<name>": { device_address: "E8:A7:…" } }`).

### pairing.mjs — `pairPhone(ctx, phoneId, { btAddress })` → `{ ok, error, code }`
`btctl pair` only works as a child of the hub (its LaunchAgent is inside the
logged-in GUI session). The iPhone then shows a springboard alert ("… would
like to pair …" plus a numeric code); the phone only completes the pairing when
that alert's "Pair" is tapped within ~20 s, which WebDriverAgent does.
- Requires `phone.wda.state === "ready"`, else
  `WebDriverAgent not ready — pairing needs it to tap Pair on the phone`.
- Address: the `btAddress` argument, the phone's configured `btAddress`, or —
  when both are missing — `pmd lockdown info --udid <udid>` key
  `BluetoothAddress`, normalized to `7C-24-99-DE-73-56` and saved to the config
  (`saveConfig`).
- Steps: WDA session on `com.apple.Preferences`, tap the "Bluetooth" cell, start
  `btctl pair <addr>` (`ctx.run`, 90 s, not awaited), poll `GET /alert/text`
  every 500 ms for up to 40 s, accept `{"name":"Pair"}`; a leftover "Pairing
  Unsuccessful" alert is dismissed with `{}`; a "Forget this device" alert is
  accepted with `{"name":"Forget Device"}` and the whole pairing retried once.
  Then await btctl's last JSON line on stdout, press home
  (`POST /wda/homescreen`) and delete the WDA session.
- One pairing at a time across the hub (a second call gets
  `another pairing is already running`); per phone it writes
  `state.phones[i].pairing = { state, at, error }`.
- `showNotifications(ctx, phoneId, { name })` → `{ ok, error, alreadyOn }`: the
  same Settings > Bluetooth screen, taps the (i) button of the row whose label
  contains this Mac's name (`os.hostname()` without `.local`, plus
  "Lukas’s iMac"; override with `name` / `names`), and turns on the switch
  labelled "Show Notifications" when it is off.
- Injectable for tests: `ctx.run`, `ctx.fetch`, `ctx.now`, `ctx.sleep`.

### bridges.mjs
- Per phone with a `line`: `launchctl print gui/<uid>/com.leadfinder.map-bridge.<line>`
  → loaded? running? pid (parse `state = running`, `pid = 123`). Every 15 s.
- Reads `~/.leadfinder-map-<line>-status.json` (written by map-bridge, see
  appendix B) → `map.connected`, `connectedSince`, `lastDisconnectAt`,
  `lastError`, `snapshot`, `statusAt`. Status older than 2 min while the
  bridge runs → treat `connected` as null (unknown).
- `restartBridge(ctx, phoneId)` → `launchctl kickstart -k gui/<uid>/<label>`.
- Alerts: `bridge-down:<id>` when the LaunchAgent is not running for 3 min;
  `map-down:<id>` when Bluetooth ACL is connected but MAP has been
  disconnected for 10 min (LeadFinder already alerts "phone off Bluetooth",
  so don't duplicate the plain BT-off case).

### alerts.mjs
- `alert(key, { phoneId, title, body })`: if not already raised → add to
  `state.alerts` and POST it to LeadFinder (`/api/hub/v1/alert`, retried on the
  next report tick until it succeeds). Raised again after clearing = new push.
  Same key never pushes more than once per 6 h even if it flaps.
- `clearAlert(key)`: removes it (no push).

### leadfinder.mjs
- Every 60 s: `POST {url}/api/hub/v1/report`, `Authorization: Bearer <token>`,
  body = `{ version, host, phones: [PhoneState minus assignment/queue], unknownUsb, alerts, wantQueues }`.
  `wantQueues` = the dashboard fetched `/api/state` in the last 2 min (keeps
  Neon transfer low when nobody is looking).
- Response `{ ok, phones: [{ id, label, assignment }], queues?: { [phoneId]: queue },
  stats?: { [phoneId]: LineStats } }` → copied onto `state.phones[i].assignment` /
  `.queue` / `.stats` (a response without queues/stats leaves the last ones).
  `assignment`, `queue` and `stats` are never sent back in the report. A label
  from LeadFinder overrides the config label in state (not in the file). A
  `screenshots` array in the response (pending thread-screenshot requests for
  the reported phones' lines) goes to `ctx.onScreenshots` (screenshot.mjs).
- Errors → `state.leadfinder.lastError`, retried next tick; never throws.
- `POST /api/hub/v1/alert` body `{ key, phoneId, title, body }`.
- Exports `postJson(ctx, path, body, timeoutMs)` for other modules (sms-sync).

### http.mjs — listens on every `bindIps` entry, `port`
- `GET /` → `web/index.html`; `GET /web/*` static (no directory traversal).
  The dashboard is a wall display for the always-on iMac: monochrome,
  iOS 6-style skeuomorphic (linen, recessed panels, flip-tile numbers, a
  dot-matrix clock and a dot-matrix ticker; color only in status lights).
  One panel per phone: market name and number, status + next-text
  countdown, sent today / replies / 7-day rate, the live screen (all phones
  scaled to the same height) with Home and Wake only — Wake =
  `POST /p/:id/wda/wda/unlock`, falling back to the session route; tap/drag
  on the screen still works — and one warning line only when something is
  wrong. Plus a "Recent replies" list (5, first name + last initial). Sized in
  rem off the viewport (2560×1440 native, 1920×1080 scales). The other
  action endpoints below are
  no longer in the UI but stay for scripts and the /server page.
- `GET /api/state` → state JSON (marks "dashboard active").
- `POST /api/phones/:id/restart-wda` | `/resign` | `/restart-bridge` |
  `/bt-connect` | `/pair-bluetooth` | `/show-notifications` | `/pause` |
  `/resume` → `{ ok, error? }` (`pair-bluetooth` also returns `code`,
  `show-notifications` `alreadyOn`).
- `POST /api/adopt` `{ udid, id, label, signing, bundleId }`.
- `ANY /p/:id/wda/*` → proxy to `127.0.0.1:<wdaPort>/*` (JSON, 60 s timeout, 502 on error).
- `GET /p/:id/stream` → pipe the MJPEG stream from `127.0.0.1:<mjpegPort>/`
  (same headers as the old `server.py`); client disconnect closes upstream.
- No auth: it is bound to localhost and the Tailscale IP only.

## LeadFinder side (`src/app/api/hub/v1/*`)
- Auth: `Authorization: Bearer <token>` → `phone_hosts` row by sha256(token).
- `report`: store `last_report` + `last_seen_at`; upsert hardware fields
  (`udid`, `model`, `ios_version`, `bt_address`, `host_id`) onto `phones` rows
  matched by id; reply with each phone's assignment (phone → line → market)
  and, if `wantQueues`, per line: pending/sending `imessage_outbox` rows
  (newest 10) + the first 10 `queue_snapshot` entries (sliced in SQL, never the
  whole snapshot) + sentToday/cap/nextSendAt, and `stats` (LineStats above:
  small aggregates and capped lists only — `last_seen_info` is read
  path-by-path, never whole). Every reply also carries `screenshots`: pending
  `screenshot_requests` (lib/threadScreenshot.ts, oldest 20) for the reported
  phones' lines, each with its hub `phoneId`.
- `alert`: push kind `phone-hub` (title, body, url `/server`).
- `screenshot-result`: `{ id, phoneId, ok, imageBase64?, error? }` → completes
  the `screenshot_requests` row (done with the PNG, or failed with the error);
  an already-completed id is a no-op success, an unknown id 404s.

## Appendix A — resign steps (from the MacBook's resign.sh)
```
W = work dir; APP = config.wdaApp; KEY = first <plumeKeyGlob>/*/key.pem
1. cp -R APP W/r1/Payload/ ; (cd W/r1 && zip -qr ../r1.ipa Payload)
2. plumesign sign -p r1.ipa --apple-id --custom-identifier <bundleId> -o r1-signed.ipa
3. unzip r1-signed.ipa into r1x; codesign -d --extract-certificates=cert r1x/Payload/*.app/WebDriverAgentRunner-Runner
   (run with cwd r1x) ; openssl x509 -inform DER -in r1x/cert0 -out cert.pem
4. cp -R APP W/work/Payload/ ;
   rcodesign sign --pem-file KEY --pem-file cert.pem work/Payload/WebDriverAgentRunner-Runner.app/PlugIns/WebDriverAgentRunner.xctest
5. (cd work && zip -qr ../wda-signed-in.ipa Payload)
6. plumesign sign -p wda-signed-in.ipa --apple-id --custom-identifier <bundleId> --register-and-install --udid <usbmux DeviceID> -o final.ipa
   → must print "Installation complete"
```

## Appendix B — map-bridge status file
map-bridge.mjs writes `<config without .json>-status.json` (e.g.
`~/.leadfinder-map-sac-status.json`) atomically whenever the MAP link changes
and at least every 30 s:
`{ pid, line, updatedAt, connected, connectedSince, lastDisconnectAt, lastError, snapshot, version }`.
