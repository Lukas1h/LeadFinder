import { Suspense } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { getAutomationsOverview } from "./data";
import { ApprovalList } from "./_components/ApprovalList";
import { Pill } from "./_components/shared";

const KIND_LABEL: Record<string, string> = {
  cold_outreach: "Cold outreach",
  first_reply: "Auto replies",
  follow_up: "Follow-up",
};
const KIND_ORDER: Record<string, number> = {
  cold_outreach: 0,
  first_reply: 1,
  follow_up: 2,
};

type SearchParams = Promise<{ tab?: string | string[] }>;

export default function AutomationsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Automations
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Follow-ups to automated cold texts, wired from your templates. Any
          reply from the agent ends the run.
        </p>
      </header>
      <Suspense
        fallback={
          <div className="flex flex-col gap-4">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        }
      >
        <AutomationsContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function AutomationsContent({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const [{ tab }, data] = await Promise.all([
    searchParams,
    getAutomationsOverview(),
  ]);
  const automations = [...data.automations].sort(
    (a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9),
  );
  const hasReplyGraph = automations.some((a) => a.kind === "first_reply");
  return (
    <div className="flex flex-col gap-8">
      <ApprovalList approvals={data.approvals} focus={tab === "approve"} />
      <Separator />
      <section>
        <h2 className="text-lg font-semibold tracking-tight">Automations</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          Follow-up counts: waiting on you · scheduled · waiting · last 7 days.
        </p>
        <Card className="divide-y gap-0 py-0">
          {automations.map((a) => (
            <Link
              key={a.key}
              href={`/automations/${a.key}`}
              className="flex flex-col gap-1 px-4 py-3 hover:bg-muted/50"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  {KIND_LABEL[a.kind] ?? a.kind}
                </span>
                <span className="text-sm font-medium">{a.name}</span>
                {a.version != null && (
                  <span className="text-xs text-muted-foreground">
                    v{a.version}
                  </span>
                )}
                {a.kind === "follow_up" ? (
                  <Pill value={a.mode} className="ml-auto" />
                ) : (
                  <Pill
                    value={
                      a.engineActive ? "graph in control" : "legacy deciding"
                    }
                    className="ml-auto"
                  />
                )}
              </div>
              {a.description && (
                <p className="text-xs text-muted-foreground">{a.description}</p>
              )}
              {a.kind === "follow_up" && (
                <p className="text-xs tabular-nums text-muted-foreground">
                  <span
                    className={
                      a.counts.awaitingApproval > 0
                        ? "font-medium text-foreground"
                        : undefined
                    }
                  >
                    {a.counts.awaitingApproval} to approve
                  </span>
                  {` · ${a.counts.scheduled} scheduled · ${a.counts.waiting} waiting · ${a.counts.sent7d} sent · ${a.counts.replied7d} replied`}
                </p>
              )}
            </Link>
          ))}
          {automations.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              No automations yet.
            </p>
          )}
        </Card>
      </section>
      <Link href="/auto-replies">
        <Card className="gap-1 px-4 py-3 hover:bg-muted/50">
          <span className="text-sm font-medium">Reply handling</span>
          <span className="text-xs text-muted-foreground">
            {hasReplyGraph
              ? "Rule editing has moved to Automations → Auto replies"
              : "First replies to cold texts, rules-based — moving into this engine later."}
          </span>
        </Card>
      </Link>
    </div>
  );
}
