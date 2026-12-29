#!/usr/bin/env node
// Uploads a ReVideo social kit (out/<slug>/social) to Blob and records it as
// a booking_media row (kind social_kit, data = templates/kit.json).
//
//   node scripts/upload-kit.mjs <bookingId> <path-to-out/slug/social> [--approve]
//
// Files keep their relative paths under kits/<bookingId>/<mediaId>/ (images
// and captions.md at the root, templates/… below). The mediaId in the path
// makes every file unguessable without a random suffix. Prints the agent
// dashboard URL (creating the dashboard token if this agent has none yet).
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GALLERY_ORIGIN = "https://gallery.lukashahn.media";

function fail(message) {
  console.error(`upload-kit: ${message}`);
  process.exit(1);
}

function loadEnv() {
  const file = join(ROOT, ".env.local");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    let value = rawValue.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function findVercel() {
  const candidates = [
    process.env.VERCEL_CLI,
    process.env.VERCEL_BIN,
    join(homedir(), "Library/pnpm/vercel"),
    join(homedir(), ".opencode/bin/vercel"),
    join(homedir(), ".local/bin/vercel"),
    "/opt/homebrew/bin/vercel",
    "/usr/local/bin/vercel",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "vercel";
}

function collectFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".DS_Store") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, base, out);
    } else if (entry.isFile()) {
      out.push({ full, rel: relative(base, full).split(sep).join("/") });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function putBlob(vercel, file, pathname, token) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      vercel,
      ["blob", "put", file, "--pathname", pathname, "--access", "public", "--rw-token", token],
      {
        env: { ...process.env, BLOB_READ_WRITE_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `vercel blob put failed (${code}) for ${pathname}: ${(stderr || stdout).trim().slice(0, 500)}`,
          ),
        );
        return;
      }
      const match = `${stdout}\n${stderr}`.match(/https:\/\/[^\s]+/);
      resolvePromise(match ? match[0].trim() : null);
    });
  });
}

async function mapLimit(items, limit, fn) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const current = index++;
      if (current >= items.length) return;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main() {
  loadEnv();
  const args = process.argv.slice(2);
  const approve = args.includes("--approve");
  const positional = args.filter((a) => !a.startsWith("--"));
  const [bookingId, dirArg] = positional;
  if (!bookingId || !dirArg) {
    fail("usage: node scripts/upload-kit.mjs <bookingId> <path-to-out/slug/social> [--approve]");
  }
  if (!UUID_RE.test(bookingId)) fail(`"${bookingId}" is not a booking id`);
  const dir = resolve(dirArg);
  if (!existsSync(dir)) fail(`folder not found: ${dir}`);

  const token = process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if (!token) fail("BLOB_READ_WRITE_TOKEN is not set (.env.local)");
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) fail("DATABASE_URL is not set (.env.local)");

  const kitPath = join(dir, "templates", "kit.json");
  if (!existsSync(kitPath)) fail(`missing templates/kit.json in ${dir}`);
  let kit;
  try {
    kit = JSON.parse(readFileSync(kitPath, "utf8"));
  } catch (err) {
    fail(`templates/kit.json is not valid JSON: ${err.message}`);
  }

  const sql = neon(databaseUrl);
  const [booking] = await sql`
    select b.id, b.contact_agent_id, b.address,
           l.address as listing_address,
           a.name as agent_name
    from bookings b
    left join listings l on l.id = b.listing_id
    left join agents a on a.id = b.contact_agent_id
    where b.id = ${bookingId}
    limit 1
  `;
  if (!booking) fail(`booking ${bookingId} not found`);

  const files = collectFiles(dir);
  if (files.length === 0) fail(`no files in ${dir}`);

  const mediaId = randomUUID();
  const vercel = findVercel();
  const prefixPath = `kits/${bookingId}/${mediaId}/`;
  let origin = null;
  let done = 0;

  await mapLimit(files, 4, async (file) => {
    const url = await putBlob(vercel, file.full, `${prefixPath}${file.rel}`, token);
    if (url) {
      try {
        origin = new URL(url).origin;
      } catch {
        // ignore; the token's store id below is the fallback
      }
    }
    done += 1;
    if (done % 10 === 0 || done === files.length) {
      process.stderr.write(`  uploaded ${done}/${files.length}\n`);
    }
  });

  if (!origin) {
    const match = token.match(/^vercel_blob_rw_([^_]+)_/);
    if (!match) fail("couldn't determine the Blob store URL");
    origin = `https://${match[1].toLowerCase()}.public.blob.vercel-storage.com`;
  }
  const blobPrefix = `${origin}/${prefixPath}`;
  const status = approve ? "approved" : "draft";
  const approvedAt = approve ? new Date().toISOString() : null;
  // Postgres jsonb doesn't keep object key order; remember kit.json's post
  // order so the dashboard lists posts in the order ReVideo wrote them.
  const kitData =
    kit && typeof kit === "object" && !Array.isArray(kit) && kit.posts && typeof kit.posts === "object"
      ? { ...kit, postOrder: Object.keys(kit.posts) }
      : kit;

  await sql`
    insert into booking_media (id, booking_id, kind, status, blob_prefix, data, approved_at)
    values (
      ${mediaId}::uuid,
      ${bookingId}::uuid,
      'social_kit',
      ${status},
      ${blobPrefix},
      ${JSON.stringify(kitData)}::jsonb,
      ${approvedAt}::timestamptz
    )
  `;

  let dashboardToken = null;
  if (booking.contact_agent_id) {
    const [existing] = await sql`
      select token from agent_dashboards where agent_id = ${booking.contact_agent_id} limit 1
    `;
    dashboardToken = existing?.token ?? null;
    if (!dashboardToken) {
      const fresh = randomBytes(18).toString("base64url");
      const [inserted] = await sql`
        insert into agent_dashboards (agent_id, token)
        values (${booking.contact_agent_id}::uuid, ${fresh})
        on conflict (agent_id) do nothing
        returning token
      `;
      if (inserted?.token) {
        dashboardToken = inserted.token;
      } else {
        const [again] = await sql`
          select token from agent_dashboards where agent_id = ${booking.contact_agent_id} limit 1
        `;
        dashboardToken = again?.token ?? null;
      }
    }
  }

  const address = booking.listing_address ?? booking.address ?? "";
  console.log(`Uploaded ${files.length} files for ${address || bookingId}`);
  console.log(`booking_media: ${mediaId} (${status}, social_kit)`);
  console.log(`blobPrefix: ${blobPrefix}`);
  console.log(
    `Sync to Dropbox: npx tsx --env-file=.env.local scripts/sync-kit-dropbox.mts ${mediaId}`,
  );
  if (dashboardToken) {
    console.log(`Dashboard: ${GALLERY_ORIGIN}/a/${dashboardToken}`);
  } else {
    console.log("Dashboard: (booking has no agent, so no agent dashboard)");
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
