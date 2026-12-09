import type { RenderedReplyStep } from "@/lib/autoReply/types";

/** One rendered candidate's steps, exactly as they'd go out. Used by the runs sheet and the inbox card. */
export function RenderedSteps({ steps }: { steps: RenderedReplyStep[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      {steps.map((s, i) =>
        s.type === "text" ? (
          <p key={i} className="whitespace-pre-wrap break-words rounded-xl bg-primary/10 px-3 py-2 text-sm">
            {s.text}
          </p>
        ) : s.type === "email" ? (
          <div key={i} className="rounded-xl border px-3 py-2 text-sm">
            <p className="text-xs text-muted-foreground">Email to {s.to}</p>
            <p className="font-medium">{s.subject}</p>
            <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{s.body}</p>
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
