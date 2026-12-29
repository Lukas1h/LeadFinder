import Link from "next/link";
import type { Metadata } from "next";
import { loadBookingFormContext } from "@/lib/bookingRequests";
import { Wordmark } from "../[token]/Wordmark";
import { BookHeader, BookingFlow } from "../BookingFlow";

export const metadata: Metadata = { title: "Book a shoot | Hahn Media", robots: { index: false, follow: false } };

/** Public booking page. Signed-in agents never land here: the proxy sends them to /a/<token>/book. */
export default async function PublicBookPage({ searchParams }: { searchParams: Promise<{ p?: string; a?: string }> }) {
  const sp = await searchParams;
  const p = sp.p?.trim() || null;
  const a = sp.a?.trim() || null;
  const ctx = p || a ? await loadBookingFormContext({ p, a }) : null;
  const prefill = p && ctx?.agentName && ctx.agentPhone ? { name: ctx.agentName, phone: ctx.agentPhone } : null;

  return (
    <div className="min-h-dvh bg-background font-sans text-foreground antialiased">
      <TopBar />
      <main className="mx-auto w-full max-w-xl px-4 pt-6 pb-16 sm:pt-10">
        <BookHeader />
        <BookingFlow p={p} a={a} token={null} agent={null} prefill={prefill} area={ctx?.area ?? ""} dashboardHref={null} />
      </main>
    </div>
  );
}

function TopBar() {
  return (
    <header className="sticky top-0 z-30 border-b bg-background/95 backdrop-blur supports-backdrop-filter:bg-background/80">
      <div className="mx-auto flex h-14 w-full max-w-xl items-center justify-between px-4">
        <Wordmark className="text-[19px]" />
        <Link href="/a/login" className="text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
          Sign in
        </Link>
      </div>
    </header>
  );
}
