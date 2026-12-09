// Stop a multi-part job when the recipient texts back.
//
// Parts go out with a pause (typing speed) between them. During that pause —
// and once more right before a part is handed to Messages — the bridge looks
// for a new inbound row from the recipient. A reply means the agent is at the
// phone: another part would talk over them, so the job ends after the parts
// already sent. That is a success, not a failure (the sent parts are real
// contact), and the server records it as interrupted.

import { countInboundAfter } from "./chatdb.mjs";

/** chat.db re-read cadence while a job waits between parts. */
export const INTERRUPT_POLL_MS = 700;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait before one part and watch for a reply.
 *
 * Polls about every `pollMs`, and checks once more before returning so a text
 * that lands at the very end of the pause is still caught. A chat.db read
 * error is reported and treated as "no reply": a transient read must not
 * strand a job, and the normal delivery confirmation is the backstop.
 *
 * @param {{
 *   delayMs?: number,
 *   startRow: number,
 *   recipient: string,
 *   pollMs?: number,
 *   sleep?: (ms: number) => Promise<void>,
 *   countInbound?: (startRow: number, recipient: string) => Promise<number>,
 *   onError?: (err: unknown) => void,
 * }} input
 * @returns {Promise<{interrupted: boolean}>}
 */
export async function waitBeforePart({
  delayMs = 0,
  startRow,
  recipient,
  pollMs = INTERRUPT_POLL_MS,
  sleep = defaultSleep,
  countInbound = (row, to) => countInboundAfter(row, to),
  onError,
} = {}) {
  let remaining = Number.isFinite(delayMs) && delayMs > 0 ? Math.floor(delayMs) : 0;
  const step = Number.isFinite(pollMs) && pollMs > 0 ? Math.floor(pollMs) : INTERRUPT_POLL_MS;

  async function replied() {
    try {
      return (await countInbound(startRow, recipient)) > 0;
    } catch (err) {
      if (onError) onError(err);
      return false;
    }
  }

  for (;;) {
    // Right before the wait (a reply may already be there) and again at the
    // end of each interval, including immediately before the part goes out.
    if (await replied()) return { interrupted: true };
    if (remaining <= 0) return { interrupted: false };

    const pause = Math.min(step, remaining);
    await sleep(pause);
    remaining -= pause;
  }
}
