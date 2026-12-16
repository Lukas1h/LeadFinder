import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { TraceEntry } from "@/lib/automations/spec";

/** Subtle tones only: most statuses are plain outline; a few get a hint of colour. */
const TONE: Record<string, string> = {
  awaiting_approval: "border-primary/50 text-primary",
  would_send: "border-primary/50 text-primary",
  sent: "border-green-600/40 text-green-700 dark:text-green-400",
  replied: "border-green-600/40 text-green-700 dark:text-green-400",
  failed: "border-red-500/40 text-red-700 dark:text-red-400",
  error: "border-red-500/40 text-red-700 dark:text-red-400",
  handed_off: "border-amber-500/40 text-amber-700 dark:text-amber-400",
  would_handoff: "border-amber-500/40 text-amber-700 dark:text-amber-400",
  live: "border-red-500/40 text-red-700 dark:text-red-400",
  approve: "border-primary/50 text-primary",
};

export function Pill({
  value,
  className,
}: {
  value: string;
  className?: string;
}) {
  return (
    <Badge
      variant="outline"
      className={cn(
        "font-normal",
        TONE[value] ?? "text-muted-foreground",
        className,
      )}
    >
      {value.replace(/_/g, " ")}
    </Badge>
  );
}

export const when = (d: string | Date | null | undefined) =>
  d
    ? new Date(d).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "—";

/** The exact texts a send will go out as, one bubble each. */
export function Parts({
  parts,
  feed,
}: {
  parts: string[] | null;
  feed?: string | null;
}) {
  if (!parts?.length)
    return (
      <p className="text-xs text-muted-foreground">No rendered messages.</p>
    );
  return (
    <div className="flex flex-col gap-1.5">
      {parts.map((p, i) => (
        <p
          key={i}
          className="whitespace-pre-wrap break-words rounded-xl bg-primary/10 px-3 py-2 text-sm"
        >
          {p}
        </p>
      ))}
      {feed && <p className="text-xs text-muted-foreground">Feed: {feed}</p>}
    </div>
  );
}

export function TraceTimeline({ trace }: { trace: TraceEntry[] }) {
  if (!trace.length)
    return <p className="text-xs text-muted-foreground">No trace.</p>;
  return (
    <ol className="flex flex-col gap-1 border-l pl-3">
      {trace.map((t, i) => (
        <li key={i} className="text-xs">
          <span className="font-mono text-foreground">{t.node}</span>{" "}
          <span className="text-muted-foreground">
            {t.outcome} · {when(t.at)}
            {t.note ? ` · ${t.note}` : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}
