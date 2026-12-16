import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Skeleton } from "@/components/ui/skeleton";
import { getAutomationDetail } from "../data";
import { AutomationView } from "../_components/AutomationView";

type Params = Promise<{ key: string }>;

export default function AutomationPage({ params }: { params: Params }) {
  return (
    <main className="max-w-5xl mx-auto w-full px-6 py-10">
      <Link href="/automations" className="text-xs text-muted-foreground hover:text-foreground">
        ← Automations
      </Link>
      <Suspense
        fallback={
          <div className="mt-4 flex flex-col gap-4">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-[520px] w-full" />
          </div>
        }
      >
        <AutomationContent params={params} />
      </Suspense>
    </main>
  );
}

async function AutomationContent({ params }: { params: Params }) {
  const { key } = await params;
  const detail = await getAutomationDetail(decodeURIComponent(key));
  if (!detail) notFound();
  return <AutomationView detail={detail} />;
}
