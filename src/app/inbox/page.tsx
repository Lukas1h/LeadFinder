import { Suspense } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { getThread, listConversations, type InboxThread } from "@/lib/imessageInbox";
import { getInboxReplyRun } from "../auto-replies/data";
import { InboxView } from "./InboxView";

type InboxSearchParams = Promise<{ line?: string | string[]; h?: string | string[]; cold?: string | string[]; other?: string | string[]; draft?: string | string[]; feed?: string | string[] }>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default function InboxPage({ searchParams }: { searchParams: InboxSearchParams }) {
  return (
    <main className="mx-auto w-full max-w-5xl px-0 md:px-6 md:py-6">
      {/* searchParams is request-time data, so it's read below this boundary. */}
      <Suspense
        fallback={
          <div className="flex flex-col gap-3 p-6">
            <Skeleton className="h-8 w-24" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        }
      >
        <InboxContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function InboxContent({ searchParams }: { searchParams: InboxSearchParams }) {
  const params = await searchParams;
  const lineId = first(params.line);
  const handle = first(params.h);
  const showCold = first(params.cold) === "1";
  const showOther = !showCold && first(params.other) === "1";

  const [lists, thread, replyRun] = await Promise.all([
    listConversations(),
    lineId && handle ? getThread(lineId, handle).catch((): InboxThread | null => null) : Promise.resolve(null),
    lineId && handle ? getInboxReplyRun(lineId, handle).catch(() => null) : Promise.resolve(null),
  ]);

  return <InboxView lists={lists} thread={thread} showCold={showCold} showOther={showOther} draft={first(params.draft) ?? ""} feed={first(params.feed) ?? null} replyRun={replyRun} />;
}
