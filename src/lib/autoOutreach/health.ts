/**
 * Early-stop health check for automated cold outreach — pure functions, no DB.
 *
 * A line's cold texts stop for the rest of the day when replies today are far
 * below what the market's normal rate predicts (a bad day, or texts silently
 * not being delivered). The next day it resumes, stricter ("probe day") if the
 * previous sending day was bad.
 */

export interface DaySend {
  sentAt: Date;
  respondedAt: Date | null;
  declined: boolean;
}

export interface HealthInput {
  /** This line's auto_cold texts sent since local midnight. */
  today: DaySend[];
  /** The market's usual reply rate (0..1), already clamped. */
  baselineRate: number;
  /** Previous sending day was bad → stricter. */
  probe: boolean;
  now: Date;
}

export interface HealthResult {
  hold: boolean;
  kind: "low_replies" | "declines" | null;
  observed: number;
  expected: number;
  pValue: number | null;
  /** Human text, e.g. "2 replies from 38 texts today (about 6 expected)". */
  reason: string | null;
}

/** Never judge a day on less expected reply volume than this. */
export const MIN_EXPECTED = 2.0;

/** Significance threshold on a normal day. */
export const ALPHA = 0.05;

/** Stricter significance threshold on a probe day (yesterday was bad). */
export const PROBE_ALPHA = 0.15;

/** Declines rule: at least this many declines today. */
export const MIN_DECLINES = 5;

/** Declines rule: at least this share of today's texts declined. */
export const DECLINE_SHARE = 0.12;

/** A bad day needs at least this many sends. */
export const BAD_DAY_MIN_SENDS = 20;

/** A bad day's reply rate is below this fraction of the market baseline. */
export const BAD_DAY_RATE_RATIO = 0.5;

/** Measured reply-latency curve (minutes → share of replies arrived). */
export const REPLY_LATENCY_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [2.8, 0.25],
  [9.5, 0.5],
  [43, 0.75],
  [180, 0.9],
  [720, 1],
];

/** Piecewise-linear share of replies expected to have arrived within `minutes`. */
export function replyLatencyCdf(minutes: number): number {
  if (!(minutes > 0)) return 0;
  if (minutes >= 720) return 1;
  for (let i = 1; i < REPLY_LATENCY_CURVE.length; i++) {
    const [x1, y1] = REPLY_LATENCY_CURVE[i];
    if (minutes <= x1) {
      const [x0, y0] = REPLY_LATENCY_CURVE[i - 1];
      const t = (minutes - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return 1;
}

/** P(X ≤ k) for X ~ Poisson(lambda). */
export function poissonCdf(k: number, lambda: number): number {
  if (k < 0) return 0;
  if (!(lambda > 0)) return 1;
  const n = Math.floor(k);
  if (!Number.isFinite(n)) return 1;

  if (lambda <= 700) {
    let term = Math.exp(-lambda);
    let sum = term;
    for (let i = 1; i <= n; i++) {
      term *= lambda / i;
      sum += term;
      if (term === 0) break;
    }
    return Math.min(1, sum);
  }

  // Very large lambda: avoid underflowing exp(-lambda) by summing in log space.
  let logFact = 0;
  let maxLog = -Infinity;
  let sumExp = 0;
  const logLambda = Math.log(lambda);
  for (let i = 0; i <= n; i++) {
    if (i > 0) logFact += Math.log(i);
    const logTerm = -lambda + i * logLambda - logFact;
    if (logTerm <= maxLog) {
      sumExp += Math.exp(logTerm - maxLog);
    } else {
      sumExp = sumExp * Math.exp(maxLog - logTerm) + 1;
      maxLog = logTerm;
    }
  }
  return Math.min(1, Math.exp(maxLog) * sumExp);
}

function replyWord(n: number): string {
  return n === 1 ? "reply" : "replies";
}

function textWord(n: number): string {
  return n === 1 ? "text" : "texts";
}

export function evaluateHealth(input: HealthInput): HealthResult {
  const { today, baselineRate, probe, now } = input;
  const nowMs = now.getTime();

  let expected = 0;
  for (const send of today) {
    const minutes = (nowMs - send.sentAt.getTime()) / 60_000;
    expected += baselineRate * replyLatencyCdf(minutes);
  }

  const observed = today.filter(
    (send) => send.respondedAt != null && send.respondedAt.getTime() <= nowMs
  ).length;
  const declines = today.filter(
    (send) => send.declined && (send.respondedAt == null || send.respondedAt.getTime() <= nowMs)
  ).length;

  const pValue = expected > 0 ? poissonCdf(observed, expected) : null;

  if (
    declines >= MIN_DECLINES &&
    declines >= DECLINE_SHARE * today.length &&
    declines > observed - declines
  ) {
    return {
      hold: true,
      kind: "declines",
      observed,
      expected,
      pValue,
      reason: `${declines} of ${today.length} ${textWord(today.length)} today were declined`,
    };
  }

  const alpha = probe ? PROBE_ALPHA : ALPHA;
  if (expected >= MIN_EXPECTED && pValue != null && pValue < alpha) {
    return {
      hold: true,
      kind: "low_replies",
      observed,
      expected,
      pValue,
      reason: `${observed} ${replyWord(observed)} from ${today.length} ${textWord(today.length)} today (about ${Math.round(expected)} expected)`,
    };
  }

  return { hold: false, kind: null, observed, expected, pValue, reason: null };
}

/** A sending day was bad: enough sends, and replies came in under half the normal rate. */
export function isBadDay(sends: DaySend[], baselineRate: number, asOf: Date): boolean {
  const asOfMs = asOf.getTime();
  const eligible = sends.filter((send) => send.sentAt.getTime() <= asOfMs);
  if (eligible.length < BAD_DAY_MIN_SENDS) return false;
  const replied = eligible.filter(
    (send) => send.respondedAt != null && send.respondedAt.getTime() <= asOfMs
  ).length;
  return replied / eligible.length < BAD_DAY_RATE_RATIO * baselineRate;
}
