import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { Camera } from "lucide-react";
import { loadDashboard, touchDashboardView } from "@/lib/agentDashboard";

export default async function DashboardIndex({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const data = await loadDashboard(token);
  if (!data) notFound();
  after(() => touchDashboardView(token));
  // Bookings come newest first. Open the newest one that's been shot (it has
  // something to look at); fall back to the newest upcoming one.
  const first = data.bookings.find((b) => b.badge !== "Booked") ?? data.bookings[0];
  if (first) redirect(`/a/${token}/${first.id}`);
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center px-6 text-center">
      <div className="flex size-10 items-center justify-center rounded-lg border bg-muted/50">
        <Camera className="size-5 text-muted-foreground" />
      </div>
      <h1 className="mt-4 text-lg font-semibold tracking-tight">No shoots yet</h1>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">
        Once we&rsquo;ve booked your first listing, its photos, video and social posts will show up here.
      </p>
    </div>
  );
}
