import { Suspense } from "react";
import Link from "next/link";
import { connection } from "next/server";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { KILL_MIN_SENDS, KILL_REPLY_RATE, loadMarketList, type MarketListItem } from "./data";
import { MarketsSkeleton } from "./loading";
import { PerformanceTable } from "./PerformanceTable";
import { ShootersSection } from "./ShootersSection";
import { NewMarketDialog } from "./NewMarketDialog";
import { StatusBadge, dollars } from "./parts";

export default function MarketsPage() {
  return (
    <main className="max-w-6xl mx-auto w-full px-4 sm:px-6 py-10">
      <Suspense fallback={<MarketsSkeleton />}>
        <MarketsContent />
      </Suspense>
    </main>
  );
}

async function MarketsContent() {
  // Deliberately NOT "use cache" — see the comment in src/app/page.tsx.
  await connection();
  const { items, overview, templates, lines } = await loadMarketList();
  const { performance, unassigned, shooters, markets } = overview;
  const hasOther =
    unassigned.listingsFound + unassigned.openListings + unassigned.coldSent + unassigned.bookings > 0 ||
    unassigned.revenue !== 0;
  const unplaced = shooters.filter((s) => !s.marketKey || !markets.some((m) => m.key === s.marketKey));

  return (
    <div className="flex flex-col gap-10">
      <header className="flex items-center justify-between gap-4 flex-wrap">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Markets</h1>
        <NewMarketDialog templates={templates} lines={lines} />
      </header>

      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((m) => (
          <MarketListCard key={m.key} m={m} />
        ))}
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">Performance</h2>
        <PerformanceTable
          rows={hasOther ? [...performance, unassigned] : performance}
          killMinSends={KILL_MIN_SENDS}
          killReplyRate={KILL_REPLY_RATE}
        />
        <p className="text-xs text-muted-foreground">
          Cold texts (sent, replied, interested, reply rate) cover the last 30 days; listings, bookings and money the
          last 28. Open listings are as of now.
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <ShootersSection
          title="Unplaced shooters"
          shooters={unplaced}
          markets={markets.map((m) => ({ key: m.key, label: m.label }))}
        />
        <p className="text-xs text-muted-foreground">Placed shooters are on each market&apos;s page.</p>
      </section>
    </div>
  );
}

function MarketListCard({ m }: { m: MarketListItem }) {
  return (
    <Link href={`/markets/${m.key}`} className="group">
      <Card className={cn("p-4 gap-2 h-full transition-colors group-hover:bg-muted/40", m.status === "killed" && "opacity-70")}>
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium truncate">{m.label}</span>
          <StatusBadge status={m.status} />
        </div>
        <p className="text-xs text-muted-foreground">
          {m.state}
          {m.base && ` · ${m.base}`} · {m.kind}
        </p>
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs mt-1">
          <dt className="text-muted-foreground">Open leads</dt>
          <dd className="tabular-nums">{m.openLeads}</dd>
          <dt className="text-muted-foreground">Lines</dt>
          <dd className="truncate">{m.lines.length ? m.lines.join(", ") : "–"}</dd>
          <dt className="text-muted-foreground">Shooters</dt>
          <dd className="tabular-nums">{m.shooterCount}</dd>
          <dt className="text-muted-foreground">Photos from</dt>
          <dd className="tabular-nums">
            {dollars(m.basePrice)} <span className="text-muted-foreground">({m.pricingTemplate})</span>
          </dd>
        </dl>
      </Card>
    </Link>
  );
}
