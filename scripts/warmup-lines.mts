/**
 * Warm up new texting-line numbers before cold outreach (since 2026-12-16).
 *
 * Two fresh numbers were carrier-blocked within days of starting cold texts,
 * likely because a brand-new number that only sends (and gets few replies)
 * looks like a spammer. This schedules ordinary two-way traffic instead:
 * casual texts from each line to Lukas's personal 541, to friends who have
 * agreed to reply, and back and forth between the lines themselves.
 *
 * Rows go into `imessage_outbox` as kind "warmup" with a `send_after` time;
 * the bridge's `next` poll sends them once that time passes (after any manual
 * text, before cold texts). They never touch an agent, never count as cold
 * texts and ignore the line's pause/auto_send (a paused line still warms up).
 *
 *   npx tsx scripts/warmup-lines.mts                      # dry run: print the plan
 *   npx tsx scripts/warmup-lines.mts --write              # insert it
 *   --lines +19519059425,+19718712900   which lines send (default: both new lines)
 *   --to +1555...,+1555...              friends' numbers (they must have agreed to reply)
 *   --from 2026-12-17 --until 2026-12-20  local (PT) days, inclusive
 *   --per-friend 2  --per-lukas 2  --line-chats 2      texts per line per day
 *   --list                               show pending warm-up rows
 *   --cancel                             cancel every pending warm-up row
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

const { neon } = await import("@neondatabase/serverless");
const q = neon(process.env.DATABASE_URL!);

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const LUKAS_541 = "+15414303372";
const TZ = "America/Los_Angeles";
/** Sending hours (local minutes): 10:00–19:30, like a person texting. */
const START_MIN = 10 * 60;
const END_MIN = 19 * 60 + 30;
/** No two warm-up texts from one line closer than this. */
const LINE_GAP_MIN = 25;

function e164(raw: string): string {
  const d = raw.replace(/\D/g, "");
  const ten = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
  if (ten.length !== 10) throw new Error(`not a US phone: ${raw}`);
  return `+1${ten}`;
}

if (flag("list") || flag("cancel")) {
  if (flag("cancel")) {
    const rows = await q`update imessage_outbox set status = 'cancelled', error = 'warm-up cancelled'
      where kind = 'warmup' and status = 'pending' returning id`;
    console.log(`cancelled ${rows.length} pending warm-up texts`);
  }
  const rows = await q`select l.label, o.recipient_phone, o.parts[1] as text, o.send_after, o.status
    from imessage_outbox o join imessage_lines l on l.id = o.line_id
    where o.kind = 'warmup' and (o.status in ('pending', 'sending') or o.send_after > now() - interval '1 day')
    order by o.send_after`;
  for (const r of rows)
    console.log(
      `${new Date(r.send_after).toLocaleString("en-US", { timeZone: TZ })}  ${r.status.padEnd(9)} ${r.label.padEnd(18)} → ${r.recipient_phone}  ${r.text}`
    );
  process.exit(0);
}

// ---- messages: short, casual, no links or business words ----
const OPENERS = [
  "hey are you around later?",
  "did you end up going?",
  "lol I just saw that",
  "what time works tomorrow",
  "you still up for coffee this week?",
  "running a little late, be there soon",
  "hey can you send me that address again",
  "how did it go today",
  "omw",
  "just got home, crazy day",
  "did you eat yet",
  "ok sounds good",
  "haha that's so funny",
  "are you watching the game tonight",
  "thanks again for yesterday",
  "hey quick question when you get a sec",
  "this weather is wild",
  "want to grab lunch friday?",
  "found that place I was telling you about",
  "call me when you're free",
  "did you get my last text?",
  "heading out now",
];
const REPLIES = [
  "yeah for sure",
  "haha yes",
  "sounds good",
  "not yet, you?",
  "ok perfect",
  "lol no way",
  "yep I'm around",
  "maybe later tonight",
  "totally",
  "all good, see you then",
  "nice!",
  "will do",
  "haha true",
  "around 3 works",
  "thanks!",
  "just got your text",
];
const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
const rand = (a: number, b: number) => a + Math.floor(Math.random() * (b - a + 1));

// ---- local-time helpers (PT) ----
function zonedToUtc(day: string, minute: number): Date {
  // Guess UTC, then correct by the zone's offset at that instant (no DST edge in this window matters).
  const [y, m, d] = day.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, Math.floor(minute / 60), minute % 60));
  const local = new Date(guess.toLocaleString("en-US", { timeZone: TZ }));
  const utc = new Date(guess.toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess.getTime() + (utc.getTime() - local.getTime()));
}
function days(from: string, until: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T12:00:00Z`); t <= Date.parse(`${until}T12:00:00Z`); t += 86_400_000)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

// ---- plan ----
const linePhones = opt("lines", "+19519059425,+19718712900").split(",").map(e164);
const friends = opt("to", "").split(",").filter(Boolean).map(e164);
const from = opt("from", new Date(Date.now() + 86_400_000).toLocaleDateString("en-CA", { timeZone: TZ }));
const until = opt("until", "2026-12-20");
const perFriend = Number(opt("per-friend", "2"));
const perLukas = Number(opt("per-lukas", "2"));
const lineChats = Number(opt("line-chats", "2"));

const lines = await q`select id, label, phone from imessage_lines where phone = any(${linePhones})`;
if (lines.length !== linePhones.length) throw new Error(`lines not found: ${linePhones.join(", ")} → ${lines.map((l) => l.phone)}`);
const lineByPhone = new Map(lines.map((l) => [l.phone as string, l]));
const ownNumbers = new Set([...linePhones]);
for (const f of friends) if (ownNumbers.has(f) || f === LUKAS_541) throw new Error(`--to ${f} is one of our own numbers`);

// Refuse anyone who is an agent in the database: warm-up is for friends only.
const agentHits = await q`select name, phone from agents where right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = any(${friends.map((f) => f.slice(2))})`;
if (agentHits.length) throw new Error(`these --to numbers belong to agents, not friends: ${agentHits.map((a) => `${a.name} ${a.phone}`).join("; ")}`);

interface Row { lineId: string; label: string; to: string; text: string; at: Date }
const plan: Row[] = [];
const taken = new Map<string, number[]>(); // lineId+day → minutes used

function slot(lineId: string, day: string, lo = START_MIN, hi = END_MIN): number | null {
  const key = `${lineId}|${day}`;
  const used = taken.get(key) ?? [];
  for (let tries = 0; tries < 200; tries++) {
    const m = rand(lo, hi);
    if (used.every((u) => Math.abs(u - m) >= LINE_GAP_MIN)) {
      used.push(m);
      taken.set(key, used);
      return m;
    }
  }
  return null;
}
function add(line: { id: string; label: string }, to: string, text: string, day: string, minute: number) {
  plan.push({ lineId: line.id, label: line.label, to, text, at: zonedToUtc(day, minute) });
}

const now = Date.now();
for (const day of days(from, until)) {
  for (const line of lines) {
    const targets = [...Array(perLukas).fill(LUKAS_541), ...friends.flatMap((f) => Array(perFriend).fill(f))];
    for (const to of targets) {
      const m = slot(line.id, day);
      if (m !== null) add(line as never, to, pick(OPENERS), day, m);
    }
  }
  // Line ↔ line: A opens, B answers 3–12 min later, sometimes A answers back.
  for (let i = 0; i < lines.length; i++)
    for (let j = i + 1; j < lines.length; j++)
      for (let c = 0; c < lineChats; c++) {
        const [a, b] = c % 2 === 0 ? [lines[i], lines[j]] : [lines[j], lines[i]];
        const m = slot(a.id, day, START_MIN, END_MIN - 40);
        if (m === null) continue;
        add(a as never, b.phone, pick(OPENERS), day, m);
        const r = m + rand(3, 12);
        (taken.get(`${b.id}|${day}`) ?? taken.set(`${b.id}|${day}`, []).get(`${b.id}|${day}`)!).push(r);
        add(b as never, a.phone, pick(REPLIES), day, r);
        if (Math.random() < 0.5) add(a as never, b.phone, pick(REPLIES), day, r + rand(2, 10));
      }
}
const future = plan.filter((r) => r.at.getTime() > now + 60_000).sort((x, y) => x.at.getTime() - y.at.getTime());

for (const r of future)
  console.log(`${r.at.toLocaleString("en-US", { timeZone: TZ })}  ${r.label.padEnd(18)} → ${r.to}  ${r.text}`);
const perLine = new Map<string, number>();
for (const r of future) perLine.set(r.label, (perLine.get(r.label) ?? 0) + 1);
console.log(`\n${future.length} texts, ${[...perLine].map(([l, n]) => `${l}: ${n}`).join(", ")} (${from} → ${until})`);

if (!flag("write")) {
  console.log("dry run — add --write to schedule");
  process.exit(0);
}
for (const r of future)
  await q`insert into imessage_outbox (line_id, kind, recipient_phone, parts, status, send_after)
    values (${r.lineId}::uuid, 'warmup', ${r.to}, ${[r.text]}, 'pending', ${r.at.toISOString()}::timestamptz)`;
console.log(`scheduled ${future.length} warm-up texts`);
process.exit(0);
