import { Skeleton } from "@/components/ui/skeleton";
import { Wordmark } from "../[token]/Wordmark";

/** Light skeleton of the booking page, so the first paint is never the admin app's. */
export default function Loading() {
  return (
    <div className="min-h-dvh bg-background font-sans text-foreground antialiased">
      <header className="border-b bg-background">
        <div className="mx-auto flex h-14 w-full max-w-xl items-center justify-between px-4">
          <Wordmark className="text-[19px]" />
          <Skeleton className="h-4 w-12" />
        </div>
      </header>
      <main className="mx-auto w-full max-w-xl px-4 pt-6 pb-16 sm:pt-10">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="mt-2 h-4 w-72 max-w-full" />
        <div className="mt-5 space-y-4 rounded-xl border bg-card p-5 shadow-sm sm:p-7">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-56" />
          <Skeleton className="h-11 w-full rounded-lg" />
          <Skeleton className="h-11 w-full rounded-lg" />
        </div>
      </main>
    </div>
  );
}
