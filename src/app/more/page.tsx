import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { NAV_LINKS } from "../nav-links";

/** Mobile's More tab: every page outside the four main sections. */
export default function MorePage() {
  const links = NAV_LINKS.filter((link) => link.group === "More");
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      <h1 className="mb-6 text-2xl font-semibold tracking-tight text-foreground">More</h1>
      <ul className="divide-y rounded-xl border bg-card">
        {links.map((link) => (
          <li key={link.href}>
            <Link href={link.href} className="flex items-center gap-3 px-4 py-3 text-sm font-medium hover:bg-muted/50">
              <link.icon className="size-4 text-muted-foreground" />
              <span className="flex-1">{link.label}</span>
              <ChevronRight className="size-4 text-muted-foreground" />
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
