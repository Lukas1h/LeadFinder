# LeadFinder iMessage bridge

A small, zero-dependency Node (>= 20, ESM) program that runs on a macOS user
signed into one Apple ID in Messages. It connects **outbound only** to
LeadFinder over HTTPS and:

- sends a **heartbeat every 60 s** (account check + aliases + version),
- asks for the next outbox job **every 10 s** and sends it through Messages,
  falling back to SMS when the recipient has no iMessage,
- downloads and sends any **attachments** on that job (images, PDFs) after the
  text, on the same service,
- reads `~/Library/Messages/chat.db` **every 5 s** and uploads new messages,
- stops a multi-part text when the recipient replies mid-job, so later parts
  are never sent over the agent,
- retries failed network calls with exponential backoff (max 60 s) and never
  crashes on a network error.

It tries **iMessage first**. If Messages reports the recipient has no iMessage
(or refuses part 1), the same job falls back to **SMS sent from the same line
number through the line iPhone's Text Message Forwarding**.

---

## 1. Requirements

- macOS with Messages signed in to the line's Apple ID.
- Node.js 20 or newer (`node --version`).
- Messages signed into the line's own Apple ID (`expectedAppleId` in the
  config), with "Start new conversations from" set to the line's number
  (`expectedPhone`). The account check reads chat.db: the newest outbound
  message must have left from that number under that Apple ID, and every send
  is verified the same way. A mismatch fails the send and pauses the line.
- The Mac stays awake and the user stays logged in. LaunchAgents do not run
  while the user is logged out or the Mac is asleep.
- The line iPhone stays signed in, powered on and reachable, with
  **Text Message Forwarding** enabled for this Mac. This is what lets the Mac
  send SMS as the line number for Android recipients.
- Full Disk Access for the `node` binary (to read `chat.db`).
- Automation permission for Messages (to send Apple events via `osascript`).

This should be a **dedicated macOS user** for the line. `chat.db` contains
every 1:1 message that Apple ID sees; the bridge uploads those to LeadFinder
(group chats and tapbacks are skipped).

---

## 2. Install

Run everything below as the macOS user that is signed into the line's Apple ID
(the schema calls this the line's own user, e.g. `sender`), not necessarily your
main account.

From the repo root:

```bash
mkdir -p ~/leadfinder-bridge
cp -R bridge/imessage/. ~/leadfinder-bridge/
```

That gives you:

```
~/leadfinder-bridge/
├── bridge.mjs
├── com.leadfinder.imessage-bridge.plist
├── README.md
├── lib/
│   ├── accounts.mjs
│   ├── api.mjs
│   ├── attachments.mjs
│   ├── attributed-body.mjs
│   ├── chatdb.mjs
│   ├── dates.mjs
│   ├── delays.mjs
│   ├── exec.mjs
│   ├── interrupt.mjs
│   ├── log.mjs
│   ├── routing.mjs
│   ├── send.mjs
│   └── version.mjs
└── test/
    ├── attachments.test.mjs
    ├── attributedBody.test.mjs
    ├── delays.test.mjs
    ├── helpers.test.mjs
    ├── history.test.mjs
    ├── interrupt.test.mjs
    ├── lineThreads.test.mjs
    ├── routing.test.mjs
    ├── rows.test.mjs
    └── sender.test.mjs
```

### Config

```bash
cat > ~/.leadfinder-bridge.json <<'JSON'
{
  "url": "https://gallery.lukashahn.art",
  "token": "REPLACE_WITH_THIS_LINE_TOKEN",
  "expectedPhone": "+19168204640"
}
JSON
chmod 600 ~/.leadfinder-bridge.json
```

- `token` is the line's bridge token. The server stores only its SHA-256, so
  it cannot be recovered. If it is lost, rotate the token and update
  `imessage_lines.token_hash`.
- `expectedPhone` must be E.164, e.g. `+19168204640`.

The state file is created automatically at
`~/.leadfinder-bridge-state.json` (`{ "lastRowId": 123 }`). No state means the
first run starts at the current max ROWID, so old history is **not** uploaded.

---

## 3. Permissions (do these once, by hand)

### Full Disk Access

`chat.db` is protected by TCC. Grant Full Disk Access to the **node binary**
that will run the bridge, not just the terminal:

```bash
readlink -f "$(which node)"     # e.g. /opt/homebrew/Cellar/node/25.6.1/bin/node
```

1. System Settings → Privacy & Security → Full Disk Access.
2. Click **+**, press `Cmd+Shift+G`, paste that path, add it.
3. Also add Terminal/iTerm if you want to run `--check` manually from there.
4. Restart the bridge after changing this.

Running `--check` from Terminal proves Terminal's grant (the parent process),
not the launchd job's. After loading the agent, confirm its log says
`chat.db: readable`; if it does not, the grant for the node binary (or, on some
macOS versions, the `/usr/bin/sqlite3` helper) is still missing.

Homebrew upgrades move Node to a new Cellar path, which drops the grant. After
`brew upgrade node`, re-add Full Disk Access for the new path. Using the
stable `/opt/homebrew/bin/node` symlink in the plist is fine; the TCC grant is
what needs updating.

### Automation (Messages)

The bridge sends through `osascript`. Trigger the harmless permission prompt
once from the same user:

```bash
osascript -e 'tell application "Messages" to get name'
```

Approve the prompt. This reads the app name; it does not send anything.

If sending later fails with `-1743` or `Not authorized to send Apple events`,
open System Settings → Privacy & Security → Automation and enable the entry
for Messages (it may be listed under Terminal, node, or osascript after the
first attempt), then restart the agent. The launchd job may prompt separately
on its first real send; approve it. If no prompt appears, look for a Messages
entry in that Automation list after the failed attempt.

### SMS relay (Text Message Forwarding)

For Android/landline recipients, the Mac sends SMS through the line iPhone.
On the line iPhone:

1. Settings → Apps → Messages → Text Message Forwarding.
2. Turn on this Mac (the macOS user running the bridge).
3. Keep the iPhone signed into the same Apple ID, powered on, and reachable.

The bridge refuses to fall back if Messages has no SMS account, and after an
SMS send it verifies that the chat.db row's `account` or
`destination_caller_id` contains the line's number. If another number appears,
the job fails with `SMS sent from wrong number` rather than claiming a send
from the wrong line.

`node bridge.mjs --check` prints `SMS relay: yes` when an SMS account is
present.

---

## 4. LaunchAgent

Edit the paths in the plist if your home or node path differs:

```bash
plutil -p com.leadfinder.imessage-bridge.plist
```

The template uses `/Users/lukashahn/leadfinder-bridge/bridge.mjs`,
`/opt/homebrew/bin/node`, and logs to
`/Users/lukashahn/Library/Logs/leadfinder-bridge.log`. If your user is not
`lukashahn`:

```bash
sed -i '' "s|/Users/lukashahn|$HOME|g" ~/leadfinder-bridge/com.leadfinder.imessage-bridge.plist
```

Before loading the agent, run `node bridge.mjs --check` (section 5) and make
sure `accountOk: true`. An initial heartbeat with the wrong account pauses the
line server-side.

Install and start:

```bash
mkdir -p ~/Library/LaunchAgents ~/Library/Logs
cp ~/leadfinder-bridge/com.leadfinder.imessage-bridge.plist ~/Library/LaunchAgents/

# unload an older copy if present
launchctl bootout gui/$(id -u)/com.leadfinder.imessage-bridge 2>/dev/null || true

launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
launchctl enable gui/$(id -u)/com.leadfinder.imessage-bridge
launchctl kickstart -k gui/$(id -u)/com.leadfinder.imessage-bridge
```

Check it:

```bash
launchctl print gui/$(id -u)/com.leadfinder.imessage-bridge | head -40
tail -f ~/Library/Logs/leadfinder-bridge.log
```

`KeepAlive` + `RunAtLoad` mean launchd restarts the bridge if it exits and
starts it at login. `ThrottleInterval` avoids a rapid restart loop.

Restart after config or code changes:

```bash
launchctl kickstart -k gui/$(id -u)/com.leadfinder.imessage-bridge
```

Stop / uninstall:

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
rm ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
```

---

## 5. Test commands (safe)

From `~/leadfinder-bridge`:

```bash
# 1. Full diagnostic. No sends, no posts.
node bridge.mjs --check

# 2. One pass in dry-run: prints what it would do, sends nothing, posts nothing.
node bridge.mjs --dry-run --once

# 3. Unit tests (decoder, dates, masking, attachments, delays, interruption).
node --test test/*.test.mjs
```

`--check` prints:

- `accountOk` and the phone aliases (masked to the last 4 digits),
- `SMS relay: yes/no` (an SMS account is present, i.e. Text Message
  Forwarding is on),
- `chat.db` readability and max ROWID,
- the state cursor (or where a first run would start),
- whether the server URL is reachable,
- a decoder sanity count (recent `attributedBody` rows decoded; bodies are
  never printed).

Expected: `accountOk: true`, `SMS relay: yes`, `chat.db: readable`,
`server: reachable`, `decoder: N/N ... decoded`. On the Mac where this was
tested, `accountOk` was false because three phone aliases were selected. On
the sender Mac, keep exactly one phone alias: the line's number
(`+19168204640`). Deselect the others in Messages → Settings → iMessage →
Send & Receive, quit and reopen Messages, then re-run `--check`.

After the account is fixed, clear the line's pause in LeadFinder if it was set
(the heartbeat sets `paused_reason` when `accountOk` is false, but only Lukas
clears it).

### Live test (the only thing that sends)

Create a **manual** text in the LeadFinder inbox to your own phone. Within
10 s the bridge should log:

```
job <id>: 1 part(s) to ***4640
job <id>: part 1/1 sent via iMessage
job <id>: part 1 iMessage delivered; continuing on iMessage
job <id>: waiting up to 45s for iMessage confirmation
result: job <id> ok via iMessage (1 guid(s))
```

For an Android recipient, expect the part-1 iMessage error and an SMS retry:

```
job <id>: part 1/1 sent via iMessage
job <id>: part 1 iMessage not delivered (code 22); switching to SMS
job <id>: part 1/1 sent via SMS
job <id>: sent via SMS, waiting up to 45s for chat.db confirmation
result: job <id> ok via SMS (1 guid(s))
```

Verify the message in Messages and in LeadFinder. Do not use `--check` for a
send test; it never sends.

Only one bridge instance should send for a line. Stop the LaunchAgent before
any manual, non-dry-run `--once` (the backfill steps below do this).

### Optional backfill (first run only)

Normally the first run starts at the current max ROWID and uploads no history.
To upload the last N days instead, with no state file present:

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
mv ~/.leadfinder-bridge-state.json ~/.leadfinder-bridge-state.json.bak 2>/dev/null || true
node bridge.mjs --backfill-days 7 --once
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
```

This uploads real 1:1 message history for those days. Delete the state file
entirely to start fresh at max ROWID again.

---

## 6. Files and behaviour

| Path | Purpose |
| --- | --- |
| `~/.leadfinder-bridge.json` | URL, bearer token, expected phone (mode 600) |
| `~/.leadfinder-bridge-state.json` | `{ lastRowId }`, advanced only after a 2xx |
| `~/Library/Logs/leadfinder-bridge.log` | launchd stdout/stderr, one line per event |
| `~/Library/Messages/chat.db` | read-only, via `sqlite3 -readonly -json` |
| `~/Pictures/LeadFinder Bridge/<jobId>/` | temporary attachment downloads; deleted when the job ends |

Loop schedule:

- **60 s heartbeat** — `accountOk` is true when the newest outbound chat.db
  row left from `expectedPhone` (and `expectedAppleId`, if set), or when
  nothing has been sent yet. (Current macOS no longer keeps
  `IMD-IDS-Aliases` in the user's defaults.) Sends `{ version, aliases, accountOk, info }`.
- **10 s next** — POST `next`; on a job, re-checks the account right before
  sending. After the text is confirmed, downloads and sends the job's
  attachments on the same service. If the account check fails: POST `result
  { ok:false, error:"account check failed" }`.
- **5 s ingest** — reads up to 200 rows at a time (`ROWID > lastRowId`),
  skips group chats (`chat.style = 43`), rows without a handle, group
  renames (`item_type != 0`) and tapbacks
  (`associated_message_type != 0`), advances the cursor after a 2xx (and past
  rows that are intentionally skipped), and posts batches of at most 200.

Sending:

- Text and recipient are passed to fixed AppleScript as `osascript` arguments
  (`on run argv`), never interpolated into the script.
- **Part 1 goes to the iMessage account.** The bridge then watches `chat.db`
  for up to 20 s:
  - a non-zero iMessage `error` (or Messages refusing part 1) switches the
    whole job to SMS;
  - a delivered row, or a part still pending after 20 s, keeps the job on
    iMessage, and the remaining parts are sent there.
- **SMS mode resends every part, including part 1**, through
  `1st account whose service type = SMS`, with a random 2–4 s pause between
  parts. Before sending, the bridge counts the SMS accounts. Zero accounts
  fails with `result { ok:false, error:"not delivered (no iMessage, SMS
  forwarding off)" }`.
- A job may carry `delays: [ms, ...]`, one non-negative whole number per part
  (`0` for part 1, each `<= 15000`). The server computes them at typing speed.
  Before part `i > 0` the bridge waits `delays[i]`; an invalid array is ignored
  as a whole and the random 2–4 s pause is used instead. The same rule applies
  to the iMessage and the SMS path (the pause between attachments is unchanged).
- **A reply stops the job.** While waiting before a part — and once more right
  before handing it to Messages — the bridge polls `chat.db` about every
  **700 ms** for a new inbound row (`is_from_me = 0`) from the recipient with
  `ROWID` greater than the job's starting ROWID. If the agent texts in, no
  further parts or attachments are sent, and delivery is confirmed only for
  the parts that actually went out. The result is
  `{ id, ok:true, interrupted:true, sentParts:k, service, guids }` (`k >= 1`);
  the server records it as sent, never as a failure. A chat.db read error
  during the poll is logged and treated as "no reply" — the job continues.
- After an SMS job, the bridge polls `chat.db` for up to 45 s for SMS rows to
  that handle with matching text. Messages can upgrade an SMS send to **RCS**
  (Android recipients), so an RCS row counts as the SMS family here — a
  delivered RCS row is the same message leaving on the same phone account:
  - a non-zero row `error` → `ok:false, error:"not delivered (sms code N)"`;
  - the row's `account` and `destination_caller_id` must contain the line's
    number (`expectedPhone`), otherwise `ok:false,
    error:"SMS sent from wrong number"` — deliberately **not** starting with
    `not delivered`, because this is a Mac/forwarding failure, not a
    recipient miss;
  - no confirmed SMS/RCS row → `ok:false, error:"SMS send not confirmed in
    chat.db"`.
- iMessage confirmation polls `chat.db` for up to 45 s for outbound rows to
  that handle with matching text. A non-zero `error` becomes
  `result { ok:false, error:"not delivered (code N)" }`; otherwise it reports
  `ok:true` with the guids it found.
- `result` includes `service: "iMessage" | "SMS"` for the channel that carried
  the job — and, when the recipient replied mid-job, `interrupted: true` with
  `sentParts: k` (the parts that went out).
- Message bodies and full phone numbers are **never** logged; handles are
  shown as `***1234`.

### Attachments

A `next` job may also carry `attachments: [{ url, name }]` — absolute URLs on
the same server the bridge reports to (the bearer token is sent with the
download, so any other host is refused).

1. After the text parts are sent **and confirmed** (iMessage or SMS, whichever
   the job used), every file is downloaded to
   `~/Pictures/LeadFinder Bridge/<jobId>/<name>`. Messages cannot send a file
   from an arbitrary sandboxed path; `~/Pictures` is always readable by it.
2. Names are sanitized: directories, `..`, control characters and leading dots
   are removed, and the name is capped at 120 characters. Files over **25 MB**
   are rejected.
3. The downloads happen before any file is sent, so a failed download means
   **no** file is sent. That result is `{ ok:false, error:"attachment download
   failed", partial:true }`.
4. Each file is then sent with `send (POSIX file (item 1 of argv)) to
   participant (item 2 of argv)` on the same service the text used, with a
   random 2–4 s pause between files.
5. Each send must show up in `chat.db` within 45 s as an outbound row to that
   handle with `cache_has_attachments = 1` (and no error code). A missing row
   is `{ ok:false, error:"attachment not confirmed", partial:true }`.
6. The job's temp folder is deleted afterwards, whether the job succeeded or
   not.

`partial: true` on a failure means the text already went out and must not be
retried. The failure error strings are deliberately not `not delivered`: the
text was delivered, the attachment was not.

Network failures never crash the process: the API client backs off 2, 4, 8,
16, 32, then 60 s (capped) and retries on the next loop tick. Result posts that
fail are queued in memory and retried; a restart in that window is covered by
the server's 10-minute `sending` timeout.

---

## 7. CLI reference

```
node bridge.mjs [options]

  --check               diagnostics; no sends, no posts
  --dry-run             send nothing and POST nothing; print what would happen
  --once                one pass (heartbeat, next, ingest) then exit
  --backfill-days N     first run only: start N days back instead of max ROWID
  --config PATH         default ~/.leadfinder-bridge.json
  --state PATH          default ~/.leadfinder-bridge-state.json
  -h, --help
```

Environment overrides for testing: `LEADFINDER_BRIDGE_CONFIG`,
`LEADFINDER_BRIDGE_STATE`.

Exit codes: `0` check/dry-run/once completed, `1` bad/missing config or fatal
startup error, `2` bad arguments.

---

## 8. Troubleshooting

| Symptom | Fix |
| --- | --- |
| `accountOk: false` in `--check` | The newest message left from another number or Apple ID. Messages → Settings → iMessage: sign in with the line's Apple ID and set "Start new conversations from" to the line's number, then clear the pause in LeadFinder. |
| `chat.db: NOT readable` | Full Disk Access for the resolved `node` binary (and Terminal for manual runs), then restart the agent. |
| `POST ...: HTTP 401 (check token)` | Token does not match `imessage_lines.token_hash`. Rotate it. |
| `Not authorized to send Apple events` / `-1743` | Automation permission. Run the harmless `osascript ... get name` probe, approve, enable in System Settings → Automation, restart. |
| `not delivered (code 22)` (or other iMessage code) | Recipient has no iMessage. The bridge switches the job to SMS from the line iPhone if Text Message Forwarding is on. |
| `SMS relay: no` in `--check` | No SMS account. On the line iPhone: Settings → Apps → Messages → Text Message Forwarding → turn on this Mac. Keep the iPhone signed in and online. |
| `not delivered (no iMessage, SMS forwarding off)` | The fallback found no SMS account. Turn on Text Message Forwarding as above; `--check` should then say `SMS relay: yes`. |
| `not delivered (sms code N)` | The SMS carrier/recipient rejected the text. Check the number; this is not a Mac problem. |
| `SMS sent from wrong number` | chat.db shows an SMS row whose `account`/`destination_caller_id` is not the line's number. Fix the iPhone's SMS line/Apple ID, then retry. This is intentionally not a `not delivered` error. |
| `SMS send not confirmed in chat.db` | Messages accepted the script but no matching SMS/RCS row appeared. Check Text Message Forwarding, the iPhone connection, and chat.db access. |
| `attachment download failed` (with `partial`) | The text went, the file did not. The server's attachment URL was unreachable, not on the bridge's own server, or over 25 MB. Check the job's file in LeadFinder; do not resend the text. |
| `attachment not confirmed` (with `partial`) | Messages accepted the file but no outbound `cache_has_attachments = 1` row appeared within 45 s. Check that Messages is signed in and the file opened once by hand; the job folder is deleted when the job ends, so rely on the log lines. |
| `osascript timed out` | Messages is hung or not signed in. Open Messages manually, sign in, restart the agent. |
| `chat.db: database is locked` | Transient while Messages writes; the bridge retries every 5 s. |
| No jobs ever arrive | Server-side: line not `auto_send`, `paused_reason` set, outside send window, daily cap reached, or no pending outbox row. Check the line in LeadFinder; `--check` only tests the Mac. |
| Logs show masked numbers | Intentional. Full numbers/bodies are never logged. |
| Agent stops while logged out / asleep | LaunchAgents are per-login-session. Keep the user logged in; prevent sleep (Energy Settings or `caffeinate`); a laptop with the lid closed needs power and an external display. |
| After `brew upgrade node` chat.db breaks | Re-grant Full Disk Access to the new Node binary. |

Log file growth is not rotated by launchd. To trim it:

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
: > ~/Library/Logs/leadfinder-bridge.log
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.leadfinder.imessage-bridge.plist
```

---

## 9. Security notes

- The bridge makes only outbound HTTPS requests to `config.url` and listens on
  no port.
- The token lives in a mode-600 file and is never logged.
- `chat.db` is opened with `sqlite3 -readonly`; the bridge cannot modify
  Messages' database.
- Message text is never passed through a shell and never logged.
- iMessage is tried first. SMS fallback only goes through the line iPhone's
  Text Message Forwarding, and the bridge verifies the SMS row's
  `account`/`destination_caller_id` contains `expectedPhone` before reporting
  success.
- Attachment downloads carry the line token, so the bridge only fetches
  absolute URLs on its own `config.url` origin. Files land in
  `~/Pictures/LeadFinder Bridge/<jobId>/`, are passed to AppleScript as argv
  (never interpolated), and the folder is deleted when the job ends.

---

## Lines on a shared Apple ID (Portland's 971)

The 971 shares Lukas's main Apple ID with the 541 and his personal texts, so
its macOS user (`pdx`) sees everything. Its config adds:

```json
{ "onlyLineMessages": true, "smsFallback": false, "verifyLatestNumber": false }
```

- `onlyLineMessages` — upload only conversations the line owns, never
  personal ones. A handle belongs to the line once the 971 has texted it from
  its own number; only rows dated at or after that first 971 outbound are
  uploaded. RCS can move the reply (and later sends) to the iPhone's other
  line, so those 541-tagged rows inside the thread are accepted, while
  personal history before the first 971 text is not. Handles the 971 never
  texted stay out (`fetchFirstOutboundTo`).
- `smsFallback: false` — iMessage only; a non-iMessage number is reported
  "not delivered" (the iPhone holds two lines, so a relayed SMS could leave
  from the wrong one).
- `verifyLatestNumber: false` — the heartbeat only checks the Apple ID
  (personal texts from other numbers sync in); every send is still verified
  to have left from the line's number.

Every line: before an automated cold text (`job.kind == "auto_cold"`) the
bridge refuses any number already in this user's Messages history, from any
of the Apple ID's numbers ("not delivered (already in Messages history)",
which never counts toward the auto-pause). Inbound messages and delivered
outbound rows count; an undelivered outbound attempt (error 22 / SMS code 4)
does not, so a transport failure the line can now retry isn't mistaken for a
previous conversation.

---

## Bluetooth MAP bridge (`map-bridge.mjs` + `mapd/`)

Since 2026-12-11 the lines run on Bluetooth instead of Messages: the Mac
drives each line's iPhone over Bluetooth MAP, so texts leave from the phone
and no Apple ID is needed on the Mac. One `map-bridge.mjs` per line, each
spawning one `mapd` (Swift, IOBluetooth) for its phone. Same server API as
`bridge.mjs`. See docs/AGENT-GUIDE.md ("Bluetooth MAP bridge") for the
behaviour and limits.

Install on the phone-control user (e.g. `phonectl`):

```bash
mkdir -p ~/leadfinder-bridge/mapd
# copy map-bridge.mjs, lib/, mapd/ there, plus Node 22 at ~/leadfinder-bridge/node
cd ~/leadfinder-bridge/mapd && swiftc -O mapd.swift -o mapd
cat > ~/.leadfinder-map-sac.json <<'JSON'
{
  "url": "https://gallery.lukashahn.art",
  "token": "LINE_TOKEN",
  "expectedPhone": "+19168204640",
  "btAddress": "E8-A7-30-12-CF-D3",
  "mapdPath": "/Users/phonectl/leadfinder-bridge/mapd/mapd",
  "historySince": "2026-12-12T02:14:30Z"
}
JSON
./install-map-line.sh sac      # LaunchAgent com.leadfinder.map-bridge.sac
```

`node map-bridge.mjs --config <file> --once --dry-run` connects, heartbeats
and logs without fetching jobs or sending. Tests: `node --test 'test/*.test.mjs'`.
