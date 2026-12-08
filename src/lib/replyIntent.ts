/**
 * What an agent's reply to a cold text means, so the inbox can suggest (and
 * later send) Lukas's usual answer. Rules learned from his own history
 * (exports/send-timing/reply-history.mts, 491 first replies matched against
 * what he did next, 2026-12-08):
 *
 * - `email`   — the reply contains an email address → his email quick action
 *               ("Samples + portfolio link") to that address.
 * - `yes`     — a plain yes in any wording ("Sure!", "Hi Lukas, yes please send
 *               over some samples") with no question and no "but I already
 *               have…" → the portfolio link texts. Right ~96% of the time he
 *               did send a link.
 * - `decline` — no thanks / already have photographers / STOP, with no yes and
 *               no question → the agent is marked declined automatically, so
 *               this stays strict (long messages, "I don't have a
 *               photographer", mixed answers are never a decline).
 * - `complex` — everything else: a question, a mixed answer, a schedule, a
 *               long message. Lukas answers himself.
 */

export type ReplyIntent = "email" | "yes" | "decline" | "complex";

export interface ReplyClassification {
  intent: ReplyIntent;
  /** The address found, for `email`. */
  email: string | null;
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/i;

const YES =
  /\b(sure|yes|yeah|yea|ya|yep|yup|ok|okay|sounds good|of course|absolutely|definitely|please do|go ahead|go for it|feel free|send (them|it|over|me|some|your|my|contact|pricing|info|samples|the)|(you're|you are) (always )?welcome to send|you (can|could) send|would love to see|happy to (see|take a look|save)|love to see|that would be great|that works|why not|for sure|always open)\b/;

const NO =
  /\b(no thanks?|no thank you|no,? thx|not interested|stop|unsubscribe|take me off|remove me|already (have|set|got|use)|have (a|my|two|three|four|2|3|4|several|a couple of|great) (\w+ )?photographers?|(i'?m|i am|we'?re|we are) (good|all set|set)\b|all set|do (my|our) own|don'?t need|not (at this time|right now|looking)|in[- ]house|loyal|no need|please don'?t|not my phone|not \w+'?s phone|wrong number)\b/;

/** "I don't have a photographer" reads like NO's "have a photographer" but means the opposite. */
const LACKS_PHOTOGRAPHER = /\b(don'?t|do not|doesn'?t|does not) have (a|any|my own)? ?photographers?\b/;

const MAX_DECLINE_WORDS = 40;
const MAX_YES_WORDS = 30;

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
}

export function classifyReply(text: string | null | undefined): ReplyClassification {
  const raw = (text ?? "").replace(/￼/g, "").trim();
  if (!raw) return { intent: "complex", email: null };

  const email = raw.match(EMAIL)?.[0] ?? null;
  if (email) return { intent: "email", email: email.toLowerCase() };

  const n = normalize(raw);
  if (/^(no|nope|stop|no thanks?|no thank you)[!. ]*$/.test(n)) return { intent: "decline", email: null };

  const words = n.split(" ").length;
  const question = n.includes("?");
  const yes = YES.test(n);
  const no = NO.test(n) && !LACKS_PHOTOGRAPHER.test(n);

  if (no && !yes && !question && words <= MAX_DECLINE_WORDS) return { intent: "decline", email: null };
  if (yes && !no && !question && words <= MAX_YES_WORDS) return { intent: "yes", email: null };
  return { intent: "complex", email: null };
}
