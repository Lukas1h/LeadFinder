"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

const SEGMENTS = [
  { href: "/booked", label: "Booked" },
  { href: "/schedule", label: "Schedule" },
] as const;

/** The Jobs section's switch between its two pages, Booked and Schedule. */
export function JobsSegments() {
  const pathname = usePathname();
  return (
    <div className="mb-6 inline-flex rounded-lg bg-muted p-1 text-sm">
      {SEGMENTS.map((s) => (
        <Link
          key={s.href}
          href={s.href}
          className={cn(
            "rounded-md px-4 py-1.5 font-medium",
            pathname.startsWith(s.href) ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {s.label}
        </Link>
      ))}
    </div>
  );
}
