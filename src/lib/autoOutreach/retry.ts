/**
 * Which failed automated cold texts may be tried again.
 *
 * A failed send is normally a permanent block: the outbox row means "this
 * person was already attempted", and retrying could double-text someone. The
 * exception is a failure where the message never left the bridge — SMS
 * forwarding was off, or the carrier rejected it outright — so nobody received
 * anything. Those leads stay in the cold queue and should come back once the
 * line can send again.
 *
 * Deliberately NOT retryable:
 * - "SMS send not confirmed in chat.db": the text may have delivered (the RCS
 *   case that paused Sacramento); retrying would duplicate it.
 * - "bridge timeout": the bridge died mid-job and the text may have gone.
 * - "not delivered (already in Messages history)": the person is already in
 *   the Messages thread, so there is nothing safe to resend.
 * - a recipient/carrier code other than 4: assume the number is bad.
 */
export const RETRYABLE_COLD_FAILURES = [
  "not delivered (no iMessage; SMS off for this line)",
  "not delivered (no iMessage, SMS forwarding off)",
  "not delivered (sms code 4)",
] as const;

/**
 * A retryable failure still blocks its lead for this long. Without it the lead
 * (first in board order) is claimed again on the very next gap, fails the same
 * way, and eight of those in a row pause the line (the 971 has no SMS fallback,
 * so every non-iMessage lead did exactly that).
 */
export const RETRY_COOLDOWN_HOURS = 24;

export type RetryableColdFailure = (typeof RETRYABLE_COLD_FAILURES)[number];

export function isRetryableColdFailure(error: string | null | undefined): boolean {
  return !!error && (RETRYABLE_COLD_FAILURES as readonly string[]).includes(error);
}

/** Retryable failures newer than this still block their lead (RETRY_COOLDOWN_HOURS). */
export function retryCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - RETRY_COOLDOWN_HOURS * 3_600_000);
}
