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
 *   --lines +19519059425,+19718712900,+19168204640   which lines send (default: all three)
 *   --to +1555...,+1555...              friends' numbers (they must have agreed to reply)
 *   --from 2026-12-17 --until 2026-12-20  local (PT) days, inclusive
 *   --per-friend 2  --per-lukas 2      texts per line per day
 *   --line-chats 2   scripted back-and-forth conversations per line pair per day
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
/** Line-to-line conversations: [speaker 0 = opener | 1 = other, text]. */
const CONVOS: [0 | 1, string][][] = [
  [[0, "you still coming saturday?"], [1, "yeah should be"], [1, "what time again"], [0, "like 7ish"], [1, "ok cool"], [0, "bring chips or something lol"], [1, "haha deal"]],
  [[0, "did you watch the game last night"], [1, "only the second half"], [1, "that ending was crazy"], [0, "right?? I thought it was over"], [1, "same lol"]],
  [[0, "hey whats that taco place you told me about"], [1, "la perla?"], [0, "yeah that one"], [1, "it's on 5th by the gas station"], [1, "get the al pastor"], [0, "noted 🙏"]],
  [[0, "running late sorry"], [1, "all good"], [1, "how late"], [0, "15 min maybe"], [1, "ok I'll grab a table"], [0, "ty"]],
  [[0, "omg it's so cold today"], [1, "I know I almost didn't leave the house"], [0, "lol same"], [0, "need coffee asap"], [1, "get me one too"]],
  [[0, "can you send me that pic from yesterday"], [1, "which one"], [0, "the one at the park"], [1, "oh yeah one sec"], [1, "sent"], [0, "got it thanks"]],
  [[0, "what are you doing for dinner"], [1, "no idea"], [1, "probably leftovers"], [0, "want to do pizza"], [1, "yes"], [1, "8?"], [0, "8 works"]],
  [[0, "happy friday"], [1, "finally lol"], [0, "any plans this weekend"], [1, "not really, maybe a hike sunday"], [0, "nice, which trail"], [1, "haven't decided yet, you want to come?"], [0, "maybe! let me know"]],
  [[0, "hey did you end up getting the tickets"], [1, "yes!!"], [1, "row f"], [0, "nice that's close"], [1, "I know I'm hyped"]],
  [[0, "is the store still open"], [1, "til 9 I think"], [0, "ok perfect"], [0, "need anything"], [1, "milk if you're going lol"], [0, "got you"]],
  [[0, "you up?"], [1, "yeah whats up"], [0, "just wanted to say thanks for today"], [1, "of course anytime"], [0, "🙌"]],
  [[0, "car finally fixed"], [1, "how much"], [0, "don't ask lol"], [1, "that bad huh"], [0, "it was the alternator"], [1, "ugh"]],
  [[0, "did mom call you"], [1, "yeah earlier"], [1, "about christmas?"], [0, "yep"], [1, "I told her we'd come sat"], [0, "ok good same"]],
  [[0, "lmk when you're home"], [1, "10 min"], [0, "ok I'll swing by"], [1, "door's open"]],
  [[0, "what was the name of that show you said"], [1, "the bear"], [0, "season 1 first right"], [1, "yeah obviously lol"], [0, "ok starting it tonight"], [1, "you'll love it"]],
  [[0, "rain all week apparently"], [1, "of course"], [0, "gym tomorrow morning?"], [1, "6 or 7"], [0, "7, I'm not a monster"], [1, "lol ok 7"]],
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
const linePhones = opt("lines", "+19519059425,+19718712900,+19168204640").split(",").map(e164);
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

// Openers each line has already used (sent or queued) per recipient, so the
// same line never asks the same person the same thing twice.
const usedOpeners = new Map<string, Set<string>>();
for (const r of await q`select line_id, recipient_phone, parts[1] as text from imessage_outbox where kind = 'warmup' and status in ('pending', 'sending', 'sent')`)
  (usedOpeners.get(`${r.line_id}|${r.recipient_phone}`) ?? usedOpeners.set(`${r.line_id}|${r.recipient_phone}`, new Set()).get(`${r.line_id}|${r.recipient_phone}`)!).add(r.text);
function freshOpener(lineId: string, to: string): string {
  const key = `${lineId}|${to}`;
  const used = usedOpeners.get(key) ?? usedOpeners.set(key, new Set()).get(key)!;
  const unused = OPENERS.filter((o) => !used.has(o));
  const text = pick(unused.length ? unused : OPENERS);
  used.add(text);
  return text;
}

interface Row { lineId: string; label: string; to: string; text: string; at: Date }
const plan: Row[] = [];
const taken = new Map<string, number[]>(); // lineId+day → minutes used

/** A free start minute on every given line that day (LINE_GAP_MIN from anything else), reserved on all of them. */
function slot(lineIds: string | string[], day: string, lo = START_MIN, hi = END_MIN): number | null {
  const keys = (Array.isArray(lineIds) ? lineIds : [lineIds]).map((id) => `${id}|${day}`);
  for (let tries = 0; tries < 400; tries++) {
    const m = rand(lo, hi);
    if (keys.every((key) => (taken.get(key) ?? []).every((u) => Math.abs(u - m) >= LINE_GAP_MIN))) {
      for (const key of keys) taken.set(key, [...(taken.get(key) ?? []), m]);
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
      if (m !== null) add(line as never, to, freshOpener(line.id as string, to), day, m);
    }
  }
  // Line ↔ line: a short scripted conversation (a few texts each way over a
  // few minutes, 15 s–2 min apart), then a break of at least LINE_GAP_MIN.
  for (let i = 0; i < lines.length; i++)
    for (let j = i + 1; j < lines.length; j++)
      for (let c = 0; c < lineChats; c++) {
        const [a, b] = c % 2 === 0 ? [lines[i], lines[j]] : [lines[j], lines[i]];
        const m = slot([a.id, b.id], day, START_MIN, END_MIN - 20);
        if (m === null) continue;
        const convo = pick(CONVOS);
        let offsetMs = 0;
        let prev = -1;
        for (const [who, text] of convo) {
          // Same speaker again = a quick follow-up; a reply takes longer.
          if (prev !== -1) offsetMs += who === prev ? rand(4, 15) * 1000 : rand(15, 120) * 1000;
          prev = who;
          const [from, to] = who === 0 ? [a, b] : [b, a];
          plan.push({ lineId: from.id, label: from.label, to: to.phone, text, at: new Date(zonedToUtc(day, m).getTime() + offsetMs) });
        }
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
