"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { Home, Menu, Plus } from "lucide-react";
import type { DashboardBookingSummary } from "@/lib/agentDashboardTypes";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { Badge } from "./Badge";
import { formatDate } from "./ui";
import { Wordmark } from "./Wordmark";

/** Desktop: fixed left sidebar. Mobile: top bar with a sheet that holds the same nav. */
export function Sidebar({
  token,
  agentName,
  brokerage,
  bookings,
  footer,
}: {
  token: string;
  agentName: string;
  brokerage?: string | null;
  bookings: DashboardBookingSummary[];
  footer: React.ReactNode;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const activeId = pathname.split("/")[3] ?? null;
  const bookHref = `/a/${token}/book`;
  const bookActive = pathname === bookHref;

  const nav = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-4 pt-5 pb-4">
        <Wordmark />
        <div className="mt-4 flex items-center gap-3 rounded-lg border bg-background px-3 py-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-medium text-muted-foreground">
            {initials(agentName)}
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">{agentName}</div>
            {brokerage && <div className="truncate text-xs text-muted-foreground">{brokerage}</div>}
          </div>
        </div>
      </div>

      <div className="px-4 pb-1.5 text-xs font-medium text-muted-foreground">
        Listings{bookings.length > 0 ? ` · ${bookings.length}` : ""}
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <Link
          href={bookHref}
          onClick={() => setOpen(false)}
          aria-current={bookActive ? "page" : undefined}
          className={cn(
            "mb-0.5 flex items-center gap-3 rounded-md px-2 py-2 transition-colors",
            bookActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
          )}
        >
          <div className="flex size-10 shrink-0 items-center justify-center rounded-md border border-dashed bg-background">
            <Plus className="size-4 text-muted-foreground" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Book a shoot</div>
            <div className="text-xs text-muted-foreground">New listing</div>
          </div>
        </Link>
        {bookings.length === 0 && <p className="px-2 py-2 text-sm text-muted-foreground">No listings yet.</p>}
        <ul className="space-y-0.5">
          {bookings.map((b) => {
            const isActive = b.id === activeId;
            return (
              <li key={b.id}>
                <Link
                  href={`/a/${token}/${b.id}`}
                  onClick={() => setOpen(false)}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-3 rounded-md px-2 py-2 transition-colors",
                    isActive ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <div className="size-10 shrink-0 overflow-hidden rounded-md border bg-muted">
                    {b.thumbUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- proxied Dropbox thumb
                      <img src={b.thumbUrl} alt="" className="size-full object-cover" loading="lazy" />
                    ) : (
                      <div className="flex size-full items-center justify-center">
                        <Home className="size-4 text-muted-foreground" />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className={cn("truncate text-sm", isActive ? "font-medium" : "")}>{b.address}</div>
                    <div className="mt-0.5 flex items-center gap-1.5">
                      <span className="truncate text-xs text-muted-foreground">{formatDate(b.jobDate)}</span>
                      <Badge badge={b.badge} className="h-[18px] px-1.5 text-[10px]" />
                    </div>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="border-t p-2">
        {footer}
        <button
          type="button"
          onClick={async () => {
            await fetch("/api/a/logout", { method: "POST" }).catch(() => {});
            window.location.href = "/a/login";
          }}
          className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          Sign out
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* Mobile top bar */}
      <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-background/95 px-2 backdrop-blur supports-backdrop-filter:bg-background/80 md:hidden">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open menu">
              <Menu className="size-5" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-[85vw] max-w-xs gap-0 bg-muted/40 p-0 backdrop-blur-none">
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <SheetDescription className="sr-only">Your listings and details</SheetDescription>
            <div className="h-full bg-background">{nav}</div>
          </SheetContent>
        </Sheet>
        <Wordmark className="text-[19px]" />
      </header>

      {/* Desktop sidebar */}
      <aside className="hidden md:sticky md:top-0 md:block md:h-dvh md:w-72 md:shrink-0 md:border-r md:bg-muted/40">
        {nav}
      </aside>
    </>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "·";
}
