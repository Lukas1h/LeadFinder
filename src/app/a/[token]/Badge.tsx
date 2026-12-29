import type { DashboardBadge } from "@/lib/agentDashboardTypes";
import { Badge as UiBadge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const TONE: Record<DashboardBadge, { variant: "outline" | "secondary"; className?: string }> = {
  Booked: { variant: "outline", className: "text-muted-foreground" },
  Shot: { variant: "secondary" },
  "Needs payment": {
    variant: "outline",
    className: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300",
  },
  Paid: {
    variant: "outline",
    className: "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300",
  },
};

export function Badge({ badge, className }: { badge: DashboardBadge; className?: string }) {
  const t = TONE[badge];
  return (
    <UiBadge variant={t.variant} className={cn("rounded-md font-medium", t.className, className)}>
      {badge}
    </UiBadge>
  );
}
