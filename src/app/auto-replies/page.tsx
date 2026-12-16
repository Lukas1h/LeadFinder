import { Suspense } from "react";
import Link from "next/link";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { REPLY_INTENTS } from "@/lib/autoReply/intents";
import { getAutoReplyPageData } from "./data";
import { ModesCard } from "./ModesCard";
import { RulesSection } from "./RulesSection";
import { RunsCard } from "./RunsCard";

export default function AutoRepliesPage() {
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      <p className="mb-6 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        Routing is moving to{" "}
        <Link
          href="/automations/auto-replies"
          className="font-medium text-foreground underline-offset-2 hover:underline"
        >
          Automations → Auto replies
        </Link>{" "}
        (graph). Modes stay here.
      </p>
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Auto replies
        </h1>
        <p className="text-sm text-muted-foreground mt-1">
          Answers to an agent&apos;s first reply, made only of your templates.
          Rules offer candidates; the AI picks the most natural one or flags
          you. It never writes text.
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
        <AutoRepliesContent />
      </Suspense>
    </main>
  );
}

async function AutoRepliesContent() {
  const data = await getAutoReplyPageData();
  const marketLabels = Object.fromEntries(
    data.markets.map((m) => [m.key, m.label]),
  );
  return (
    <div className="flex flex-col gap-8">
      <ModesCard markets={data.markets} />
      <Separator />
      <RulesSection
        rules={data.rules}
        presets={data.presets}
        lines={data.lines}
        markets={data.markets}
        intents={[...REPLY_INTENTS]}
      />
      <Separator />
      <RunsCard runs={data.runs} marketLabels={marketLabels} />
    </div>
  );
}
