import { Suspense } from "react";
import { connection } from "next/server";
import { Skeleton } from "@/components/ui/skeleton";
import { getServerStatus } from "@/lib/serverStatus/data";
import { ServerDashboard } from "./ServerDashboard";

export default function ServerPage() {
  return (
    <main className="max-w-6xl mx-auto w-full px-4 sm:px-6 py-10">
      <Suspense fallback={<ServerSkeleton />}>
        <ServerContent />
      </Suspense>
    </main>
  );
}

async function ServerContent() {
  // Deliberately NOT "use cache" — see the comment in src/app/page.tsx.
  await connection();
  const status = await getServerStatus();
  return <ServerDashboard status={status} />;
}

function ServerSkeleton() {
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-32" />
        <Skeleton className="h-3 w-64" />
      </div>
      <Skeleton className="h-40 w-full rounded-xl" />
      <div className="grid gap-4 md:grid-cols-2">
        <Skeleton className="h-64 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
      <Skeleton className="h-48 w-full rounded-xl" />
    </div>
  );
}
