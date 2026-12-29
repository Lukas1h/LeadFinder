import { Suspense } from "react";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { loadDashboard } from "@/lib/agentDashboard";
import { Skeleton } from "@/components/ui/skeleton";
import { Sidebar } from "./Sidebar";
import { DetailsForm } from "./DetailsForm";

export const metadata: Metadata = { title: "Hahn Media", robots: { index: false, follow: false } };

export default function DashboardLayout({ children, params }: { children: React.ReactNode; params: Promise<unknown> }) {
  return (
    <div className="min-h-dvh bg-background font-sans text-foreground antialiased">
      <Suspense fallback={<ShellSkeleton />}>
        <Shell params={params}>{children}</Shell>
      </Suspense>
    </div>
  );
}

async function Shell({ params, children }: { params: Promise<unknown>; children: React.ReactNode }) {
  const token = String(((await params) as { token: string }).token);
  const data = await loadDashboard(token);
  if (!data) notFound();
  return (
    <div className="md:flex md:min-h-dvh">
      <Sidebar
        token={token}
        agentName={data.agent.name}
        brokerage={data.agent.brokerage}
        bookings={data.bookings}
        footer={<DetailsForm token={token} agent={data.agent} />}
      />
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}

function ShellSkeleton() {
  return (
    <div className="md:flex">
      <div className="h-14 border-b bg-muted/30 md:h-dvh md:w-72 md:border-r md:border-b-0" />
      <div className="flex-1 space-y-3 p-6">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-4 w-40" />
      </div>
    </div>
  );
}
