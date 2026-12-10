import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ArrowLeft } from "lucide-react";
import { SourceCard } from "@/app/settings/SourceCard";
import { loadMarketDetail } from "../data";
import { MarketsSkeleton } from "../loading";
import { ShootersSection } from "../ShootersSection";
import { AreaSection, HeaderSection, LeadsSection, OutreachSection, PackagesSection, PhonesSection, PricingSection, Section } from "./sections";

export default function MarketPage({ params }: { params: Promise<{ key: string }> }) {
  return (
    <main className="max-w-6xl mx-auto w-full px-4 sm:px-6 py-10">
      <Suspense fallback={<MarketsSkeleton />}>
        <MarketContent params={params} />
      </Suspense>
    </main>
  );
}

async function MarketContent({ params }: { params: Promise<{ key: string }> }) {
  // Deliberately NOT "use cache" — see the comment in src/app/page.tsx.
  await connection();
  const { key } = await params;
  const d = await loadMarketDetail(key);
  if (!d) notFound();
  const m = d.market;

  return (
    <div className="flex flex-col gap-8">
      <Link href="/markets" className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1 w-fit">
        <ArrowLeft className="size-4" /> Markets
      </Link>

      <HeaderSection market={m} />
      <AreaSection market={m} />
      <PricingSection market={m} templates={d.templates} prices={d.prices} />
      <PackagesSection market={m} prices={d.prices} />

      <section className="flex flex-col gap-2">
        <ShootersSection shooters={d.shooters} markets={d.marketOptions} defaultMarketKey={m.key} />
      </section>

      <PhonesSection market={m} lines={d.lines} allLines={d.allLines} />
      <OutreachSection market={m} />
      <LeadsSection marketKey={m.key} open={d.leads.open} newToday={d.leads.newToday} />

      <Section title="Ingest">
        {d.sources.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No search sources for this market. Add one in <Link href="/settings" className="underline">Settings</Link>.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {d.sources.map((s) => (
              <SourceCard key={s.id} source={s} />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
