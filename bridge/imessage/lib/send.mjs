// Send through Messages.app.
//
// Each script is a constant written to a private temp file. Text and
// recipient are passed as osascript arguments (on run argv) and are never
// interpolated into the script, so message content cannot inject AppleScript.
//
// iMessage is attempted first by the bridge; the SMS scripts are only used
// after chat.db shows the recipient has no iMessage (or Messages refused it).

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildAttachmentArgs } from "./attachments.mjs";
import { run } from "./exec.mjs";
import { sanitizeMessage } from "./log.mjs";

const IMESSAGE_SCRIPT = `on run argv
	tell application "Messages"
		set targetService to 1st account whose service type = iMessage
		send (item 1 of argv) to participant (item 2 of argv) of targetService
	end tell
end run
`;

const SMS_SCRIPT = `on run argv
	tell application "Messages"
		set targetService to 1st account whose service type = SMS
		send (item 1 of argv) to participant (item 2 of argv) of targetService
	end tell
end run
`;

const SMS_ACCOUNT_COUNT_SCRIPT = `on run argv
	tell application "Messages"
		set smsAccounts to (accounts whose service type = SMS)
		return count of smsAccounts
	end tell
end run
`;

// A file is sent as (POSIX file <absolute path>) so Messages reads it from
// disk instead of treating the path as text. The path and the participant are
// still argv, never interpolated into the script.
const IMESSAGE_FILE_SCRIPT = `on run argv
	tell application "Messages"
		set targetService to 1st account whose service type = iMessage
		send (POSIX file (item 1 of argv)) to participant (item 2 of argv) of targetService
	end tell
end run
`;

const SMS_FILE_SCRIPT = `on run argv
	tell application "Messages"
		set targetService to 1st account whose service type = SMS
		send (POSIX file (item 1 of argv)) to participant (item 2 of argv) of targetService
	end tell
end run
`;

const OSASCRIPT_TIMEOUT_MS = 90_000;

function describeFailure(result) {
  const line = String(result?.stderr ?? "")
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean);

  if (line) return sanitizeMessage(line, 300);
  if (result?.timedOut) return "osascript timed out";
  return `osascript exited with code ${result?.code ?? "unknown"}`;
}

async function runOsascript(script, args = [], { timeoutMs = OSASCRIPT_TIMEOUT_MS } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "leadfinder-imessage-"));
  const scriptPath = path.join(dir, "script.applescript");

  try {
    await writeFile(scriptPath, script, { encoding: "utf8", mode: 0o600 });

    // Args come after the program file, so a leading '-' inside a message is
    // passed through to argv rather than parsed as an osascript option.
    const result = await run("/usr/bin/osascript", [scriptPath, ...args], {
      timeoutMs,
      maxBuffer: 1024 * 1024,
    });

    if (result.timedOut) throw new Error("osascript timed out");
    if (result.code !== 0) throw new Error(describeFailure(result));

    return result;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** @throws when Messages rejects the send or osascript fails. */
export async function sendImessage(text, recipient) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("empty message part");
  }
  if (typeof recipient !== "string" || recipient.length === 0) {
    throw new Error("missing recipient");
  }

  await runOsascript(IMESSAGE_SCRIPT, [text, recipient]);
  return true;
}

/** @throws when Messages rejects the send or osascript fails. */
export async function sendSms(text, recipient) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("empty message part");
  }
  if (typeof recipient !== "string" || recipient.length === 0) {
    throw new Error("missing recipient");
  }

  await runOsascript(SMS_SCRIPT, [text, recipient]);
  return true;
}

/**
 * Send one downloaded file on the same service the job's text used.
 *
 * @param {string} filePath absolute path under ~/Pictures
 * @param {string} recipient phone/handle
 * @param {"iMessage"|"SMS"} service
 * @throws when Messages rejects the send or osascript fails
 */
export async function sendAttachment(filePath, recipient, service) {
  const [pathArg, recipientArg] = buildAttachmentArgs(filePath, recipient);
  const script = String(service).toLowerCase() === "sms" ? SMS_FILE_SCRIPT : IMESSAGE_FILE_SCRIPT;

  await runOsascript(script, [pathArg, recipientArg]);
  return true;
}

/**
 * Number of SMS accounts visible to Messages. 0 means Text Message Forwarding
 * is off (or this Mac cannot send SMS).
 *
 * @throws when the AppleScript itself fails (e.g. Automation denied)
 */
export async function getSmsAccountCount() {
  const result = await runOsascript(SMS_ACCOUNT_COUNT_SCRIPT, [], {
    timeoutMs: 20_000,
  });
  const count = Number.parseInt(String(result.stdout ?? "").trim(), 10);
  if (!Number.isInteger(count) || count < 0) {
    throw new Error("unexpected osascript output for SMS account count");
  }
  return count;
}
