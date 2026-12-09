import type { RenderedReplyStep } from "./types";

/**
 * Pure step-planning helpers shared by the dispatcher and the test script.
 *
 * A candidate's steps run in order, but a `wait` step parks the run: the
 * dispatcher sends everything up to the wait, persists the cursor the wait
 * points at, reschedules, and later resumes from there. Nothing before the
 * wait is ever sent twice.
 */

export interface StepSegment {
  /** Steps to run in this pass, in order (everything before the next wait). */
  steps: SendableReplyStep[];
  /** The wait that ends this pass, or null when no more steps remain. */
  wait: { minutes: number; nextStep: number } | null;
}

/** A rendered step that actually does something when dispatched. */
export type SendableReplyStep = Exclude<RenderedReplyStep, { type: "wait" }>;

/** The steps from `from` up to (not including) the first wait. */
export function nextSegment(steps: RenderedReplyStep[], from: number): StepSegment {
  const start = Number.isFinite(from) ? Math.max(0, Math.min(steps.length, Math.trunc(from))) : 0;
  for (let i = start; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === "wait") {
      // slice() only covers steps before the wait, so none in it are waits.
      return {
        steps: steps.slice(start, i) as SendableReplyStep[],
        wait: { minutes: step.minutes, nextStep: i + 1 },
      };
    }
  }
  return { steps: steps.slice(start) as SendableReplyStep[], wait: null };
}

/**
 * True when the agent texted after this run's anchor message. Checked at the
 * top of every dispatch pass, including the pass that resumes after a wait,
 * so a reply can never answer a message the agent already replaced.
 */
export function newerInboundAfter(anchorAt: Date, inboundSentAt: Date | null | undefined): boolean {
  return !!inboundSentAt && inboundSentAt.getTime() > anchorAt.getTime();
}
