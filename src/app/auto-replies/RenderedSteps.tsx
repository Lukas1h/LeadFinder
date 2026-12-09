import { Fragment } from "react";
import type { RenderedReplyStep } from "@/lib/autoReply/types";
import { PORTFOLIO_LINK_PLACEHOLDER } from "@/lib/messageTemplate";

/** Stand-in for the portfolio page a send will create, so previews show the link as its own bubble. */
const PORTFOLIO_LINK_SAMPLE = "https://lukashahn.media/portfolio/abc123";

/** Rendered text still carries the sentinel (or an old styled-out phrase) where the link goes. */
function withSampleLink(text: string): string {
  return text
    .replaceAll(PORTFOLIO_LINK_PLACEHOLDER, PORTFOLIO_LINK_SAMPLE)
    .replace(/your portfolio link/gi, PORTFOLIO_LINK_SAMPLE);
}

/** The separate texts a text step sends: its rendered parts, or a blank-line split of older runs. */
function textParts(step: Extract<RenderedReplyStep, { type: "text" }>): string[] {
  const raw = step.parts?.length ? step.parts : step.text.split(/\n\s*\n/);
  return raw.map((part) => withSampleLink(part).trim()).filter((part) => part.length > 0);
}

/** One rendered candidate's steps, exactly as they'd go out. Used by the runs sheet and the inbox card. */
export function RenderedSteps({ steps }: { steps: RenderedReplyStep[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      {steps.map((s, i) =>
        s.type === "text" ? (
          <Fragment key={i}>
            {textParts(s).map((part, j) => (
              <p key={j} className="whitespace-pre-wrap break-words rounded-xl bg-primary/10 px-3 py-2 text-sm">
                {part}
              </p>
            ))}
          </Fragment>
        ) : s.type === "email" ? (
          <div key={i} className="flex flex-col">
            <p className="mb-1 text-xs text-muted-foreground">Email to {s.to}</p>
            <p className="whitespace-pre-wrap break-words rounded-t-xl border border-b-0 px-3 py-2 text-sm font-medium">
              {s.subject}
            </p>
            <p className="whitespace-pre-wrap break-words rounded-b-xl border border-t-0 px-3 py-2 text-sm text-muted-foreground">
              {s.body}
            </p>
          </div>
        ) : s.type === "wait" ? (
          <p key={i} className="text-xs text-muted-foreground">
            Waits {s.minutes} min
          </p>
        ) : (
          <p key={i} className="text-xs text-muted-foreground">
            Set status → {s.relationshipStatus}
          </p>
        )
      )}
    </div>
  );
}
