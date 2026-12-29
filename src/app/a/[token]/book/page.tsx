import { Suspense } from "react";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { loadDashboard } from "@/lib/agentDashboard";
import { Skeleton } from "@/components/ui/skeleton";
import { BookHeader, BookingFlow } from "../../BookingFlow";

export const metadata: Metadata = { title: "Book a shoot | Hahn Media", robots: { index: false, follow: false } };

type Props = { params: Promise<{ token: string }>; searchParams: Promise<{ p?: string; a?: string }> };

/**
 * The booking carousel inside the dashboard: name and phone come from the
 * agent. The header paints at once and the agent lookup streams in, so
 * opening it from the sidebar is an instant navigation.
 */
export default function DashboardBookPage({ params, searchParams }: Props) {
  return (
    <div className="mx-auto w-full max-w-xl px-4 pt-5 pb-24 md:px-8 md:pt-8">
      <BookHeader />
      <Suspense fallback={<FlowSkeleton />}>
        <Flow params={params} searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function Flow({ params, searchParams }: Props) {
  const [{ token }, sp] = await Promise.all([params, searchParams]);
  const data = await loadDashboard(token);
  if (!data) notFound();
  const agent = data.agent.phone ? { name: data.agent.name, phone: data.agent.phone } : null;
  return (
    <BookingFlow
      p={sp.p?.trim() || null}
      a={sp.a?.trim() || null}
      token={token}
      agent={agent}
      prefill={agent ? null : { name: data.agent.name, phone: "" }}
      area=""
      dashboardHref={`/a/${token}`}
    />
  );
}

function FlowSkeleton() {
  return (
    <div className="space-y-4 rounded-xl border bg-card p-5 shadow-sm sm:p-7">
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-4 w-56" />
      <Skeleton className="h-11 w-full rounded-lg" />
      <Skeleton className="h-11 w-full rounded-lg" />
    </div>
  );
}
