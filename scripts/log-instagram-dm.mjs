#!/usr/bin/env node
/**
 * Sync Instagram DM outreach into LeadFinder.
 *
 * Calls POST /api/app/v1/agents/instagram-dm (MOBILE_API_SECRET bearer auth)
 * for one record or a list. Each record is:
 *   {
 *     handle, name, brokerage, phone, market,
 *     messages: [{ direction: "outbound" | "inbound", text, at, id? }],
 *     relationshipStatus?, source?: "instagram" | "backfill"
 *   }
 * A message can also be a plain string (treated as outbound; pass a
 * top-level `at` to timestamp it). `at` is an ISO string or Unix seconds/ms.
 *
 * Daily Muse job (one record per freshly-DM'd agent):
 *   node scripts/log-instagram-dm.mjs --handle allyssa.r_real.estate \
 *     --name "Allyssa Ricardos" --brokerage "Powerhouse eXp Realty" \
 *     --phone "916-769-4025" --market Sacramento \
 *     --messages '[{"direction":"outbound","text":"...","at":"2026-12-27T19:52:00Z"}]'
 * or pipe/JSON-file the same object(s):
 *   node scripts/log-instagram-dm.mjs --file sends.json
 *   cat sends.json | node scripts/log-instagram-dm.mjs
 *
 * Backfill an existing list (sets source="backfill" unless a record overrides):
 *   node scripts/log-instagram-dm.mjs --source backfill --file backfill.json
 *
 * Config comes from the environment, or from .env.local in the repo / cwd /
 * ~/workspace/LeadFinder (MOBILE_API_SECRET, optional LEADFINDER_URL).
 * Default URL is https://realestate.lukashahn.art. Never prints secrets.
 * Idempotent: safe to re-run; duplicate messages are skipped by the server.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadEnvFile(file) {
  if (!file || !fs.existsSync(file)) return;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] !== undefined) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    process.env[key] = value;
  }
}

for (const file of [
  process.env.LEADFINDER_ENV_FILE,
  path.join(REPO_ROOT, ".env.local"),
  path.join(process.cwd(), ".env.local"),
  path.join(os.homedir(), "workspace/LeadFinder/.env.local"),
  path.join(os.homedir(), "Developer/LeadFinder/.env.local"),
]) {
  loadEnvFile(file);
}

const HELP = `Usage: node scripts/log-instagram-dm.mjs [options]

Input (one or more records):
  --file <path>          JSON object/array or JSONL
  --json <json>          inline JSON object/array
                         (or pipe JSON/JSONL on stdin)
  --handle <handle>
  --name <name>
  --brokerage <name>
  --phone <phone>
  --market <market>
  --messages <json>      JSON array of messages
  --message <json|text>  repeatable; JSON message or plain outbound text

Options:
  --source <value>       instagram (default) or backfill
  --url <base>           LeadFinder base URL (default $LEADFINDER_URL or
                         https://realestate.lukashahn.art)
  --dry-run              print the records without calling the API
  --help

Messages: { "direction": "outbound"|"inbound", "text": "...",
            "at": "ISO timestamp" (or Unix seconds/ms), "id": optional }
A message that is a plain string is logged as outbound, timestamped with the
record's top-level "at" if present, else now.
`;

function parseArgs(argv) {
  const opts = {
    flags: {},
    messages: [],
    messageFlags: [],
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    let value;
    const takeValue = () => {
      if (eq >= 0) return arg.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`--${name} needs a value`);
      return argv[++i];
    };
    switch (name) {
      case "help":
      case "h":
        opts.help = true;
        break;
      case "dry-run":
        opts.dryRun = true;
        break;
      case "file":
      case "json":
      case "handle":
      case "name":
      case "brokerage":
      case "phone":
      case "market":
      case "source":
      case "url":
      case "messages":
      case "message":
        value = takeValue();
        if (name === "message") opts.messageFlags.push(value);
        else if (name === "messages") opts.messages.push(value);
        else opts.flags[name] = value;
        break;
      default:
        throw new Error(`Unknown option: --${name}`);
    }
  }
  return opts;
}

function parseJsonOrJsonl(text, label) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (err) {
    // Fall back to one JSON object per line.
    const records = [];
    for (const [index, line] of trimmed.split(/\r?\n/).entries()) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;
      try {
        const parsed = JSON.parse(trimmedLine);
        records.push(...(Array.isArray(parsed) ? parsed : [parsed]));
      } catch {
        throw new Error(`${label}: invalid JSON on line ${index + 1}`);
      }
    }
    if (records.length === 0) throw new Error(`${label}: invalid JSON (${err.message})`);
    return records;
  }
}

function readStdin() {
  return fs.readFileSync(0, "utf8");
}

function buildRecords(opts) {
  const f = opts.flags;
  const hasFlagRecord = ["handle", "name", "brokerage", "phone", "market", "messages"].some(
    (key) => f[key] !== undefined
  );
  const hasMessageFlags = opts.messageFlags.length > 0;

  if (f.file && (f.json || hasFlagRecord || hasMessageFlags)) {
    throw new Error("Use either --file or inline fields, not both");
  }
  if (f.json && (hasFlagRecord || hasMessageFlags)) {
    throw new Error("Use either --json or inline fields, not both");
  }

  if (f.file) {
    return parseJsonOrJsonl(fs.readFileSync(f.file, "utf8"), f.file);
  }
  if (f.json) {
    return parseJsonOrJsonl(f.json, "--json");
  }
  if (hasFlagRecord || hasMessageFlags) {
    const record = {};
    for (const key of ["handle", "name", "brokerage", "phone", "market"]) {
      if (f[key] !== undefined) record[key] = f[key];
    }
    const messages = [];
    for (const raw of opts.messages) {
      const parsed = parseJsonOrJsonl(raw, "--messages");
      messages.push(...parsed);
    }
    for (const raw of opts.messageFlags) {
      const trimmed = raw.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const parsed = parseJsonOrJsonl(trimmed, "--message");
        messages.push(...parsed);
      } else {
        messages.push(trimmed);
      }
    }
    record.messages = messages;
    if (f.source) record.source = f.source;
    return [record];
  }
  if (!process.stdin.isTTY) {
    const text = readStdin();
    if (text.trim()) return parseJsonOrJsonl(text, "stdin");
  }
  throw new Error("No records given (use --file, --json, flags, or stdin)");
}

function recordLabel(record) {
  if (record && typeof record === "object") {
    return record.handle || record.name || record.phone || "record";
  }
  return "record";
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    console.error(HELP);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }

  let records;
  try {
    records = buildRecords(opts);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }
  if (!Array.isArray(records) || records.length === 0) {
    console.error("Error: no records to send");
    process.exit(2);
  }
  if (opts.flags.source) {
    for (const record of records) {
      if (record && typeof record === "object" && record.source === undefined) {
        record.source = opts.flags.source;
      }
    }
  }

  if (opts.dryRun) {
    console.log(JSON.stringify(records, null, 2));
    return;
  }

  const base = (opts.flags.url || process.env.LEADFINDER_URL || "https://realestate.lukashahn.art").replace(/\/+$/, "");
  const secret = process.env.MOBILE_API_SECRET;
  if (!secret) {
    console.error("Error: MOBILE_API_SECRET is not set (environment or .env.local)");
    process.exit(2);
  }
  const endpoint = `${base}/api/app/v1/agents/instagram-dm`;

  let failed = 0;
  for (const record of records) {
    let response;
    let text;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify(record),
      });
      text = await response.text();
    } catch (err) {
      failed++;
      console.error(`FAILED ${recordLabel(record)} — network error: ${err.message}`);
      continue;
    }

    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!response.ok) {
      failed++;
      const detail = data?.error ?? (text ? text.slice(0, 500) : `HTTP ${response.status}`);
      console.error(`FAILED ${recordLabel(record)} — HTTP ${response.status}: ${detail}`);
      continue;
    }

    console.log(
      JSON.stringify({
        ok: data?.ok ?? true,
        agentId: data?.agent?.id ?? null,
        agentName: data?.agent?.name ?? null,
        created: data?.created ?? false,
        matchedBy: data?.matchedBy ?? null,
        noteAdded: data?.noteAdded ?? false,
        fieldsFilled: data?.fieldsFilled ?? [],
        logged: data?.logged?.length ?? 0,
        skipped: data?.skipped?.length ?? 0,
        warnings: data?.warnings ?? [],
      })
    );
  }

  if (failed > 0) {
    console.error(`${failed} of ${records.length} record(s) failed`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
