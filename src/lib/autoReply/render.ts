import type { MatchedCandidate, RenderStep, RenderedCandidate } from "./types";

/**
 * Renders every candidate's steps through the injected step renderer. This is
 * the strict half of the reply engine: a missing template, an unknown status
 * or a value the template engine refuses drops that whole candidate, never
 * sends a half message. The DB-backed renderer is renderDb.ts.
 */

export interface RenderCandidatesResult {
  candidates: RenderedCandidate[];
  dropped: { label: string; ruleId: string; error: string }[];
}

export async function renderCandidates(
  matched: MatchedCandidate[],
  renderStep: RenderStep
): Promise<RenderCandidatesResult> {
  const candidates: RenderedCandidate[] = [];
  const dropped: RenderCandidatesResult["dropped"] = [];

  for (const candidate of matched) {
    if (candidate.steps.length === 0) {
      dropped.push({ label: candidate.label, ruleId: candidate.ruleId, error: "The candidate has no steps." });
      continue;
    }

    const steps: RenderedCandidate["steps"] = [];
    let error: string | null = null;
    for (const step of candidate.steps) {
      // A wait has nothing to render; it splits the send into segments at
      // dispatch time. Everything else needs the injected renderer.
      if (step.type === "wait") {
        const minutes = Math.round(Number(step.minutes));
        if (!Number.isFinite(minutes) || minutes < 1) {
          error = "A wait step needs at least one minute.";
          break;
        }
        steps.push({ type: "wait", minutes });
        continue;
      }
      try {
        const rendered = await renderStep(step);
        if (!rendered.ok) {
          error = rendered.error;
          break;
        }
        steps.push(rendered.step);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        break;
      }
    }

    if (error) {
      dropped.push({ label: candidate.label, ruleId: candidate.ruleId, error });
      continue;
    }
    // A candidate has to actually say something; a set_status-only step
    // sequence isn't a reply.
    if (!steps.some((step) => step.type === "text" || step.type === "email")) {
      dropped.push({ label: candidate.label, ruleId: candidate.ruleId, error: "The candidate has no message step." });
      continue;
    }
    candidates.push({ label: candidate.label, ruleId: candidate.ruleId, steps });
  }

  return { candidates, dropped };
}
