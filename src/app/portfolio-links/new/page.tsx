import { Suspense } from "react";
import { redirect } from "next/navigation";
import { Skeleton } from "@/components/ui/skeleton";
import { newestPortfolioLinkForAgent } from "@/lib/portfolioLink";
import { getPortfolioPrefill, listKitListingsForAgent } from "../actions";
import { PortfolioLinkBuilder } from "./PortfolioLinkBuilder";

const UUID_RE = /^[0-9a-f-]{36}$/i;
type NewLinkParams = { agent?: string; before?: string; after?: string };

export default async function NewPortfolioLinkPage({ searchParams }: { searchParams: Promise<NewLinkParams> }) {
  const { agent } = await searchParams;
  // One page per agent: the "Create portfolio" flow for an agent who already
  // has a link goes straight to that link's editor, before the builder renders.
  if (agent && UUID_RE.test(agent)) {
    const existing = await newestPortfolioLinkForAgent(agent);
    if (existing) redirect(`/portfolio-links/${existing.id}/edit`);
  }
  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-10">
      <h1 className="mb-1 text-2xl font-semibold">New portfolio link</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        Pick an agent and their details, nearby jobs and area fill in. Everything stays editable.
      </p>
      <Suspense fallback={<Skeleton className="h-40 w-full" />}>
        <BuilderContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

// ?agent=<id> comes from the "Create portfolio" button on an agent's profile.
async function BuilderContent({ searchParams }: { searchParams: Promise<NewLinkParams> }) {
  const { agent, before, after } = await searchParams;
  const prefill = agent && UUID_RE.test(agent) ? await getPortfolioPrefill(agent) : null;
  const kitListings = prefill?.agent ? await listKitListingsForAgent(prefill.agent.id) : [];
  // ?before=&after= are legacy portfolio_images ids from the deleted photo
  // editor's "Use on agent page"; the builder ignores them now (kept so old
  // links/bookmarks still render).
  const image = (id: string | undefined) => (id && UUID_RE.test(id) ? `/api/portfolio-image/${id}` : null);
  const afterSrc = image(after);
  return (
    <PortfolioLinkBuilder
      key={[prefill?.agent.id, before, after].join("|")}
      start={{
        linkId: null,
        agent: prefill?.agent ?? null,
        templateName: prefill?.template?.name ?? null,
        featured: prefill?.featured ?? null,
        kitListings,
        content: {
          ...prefill?.template?.content,
          agentFirstName: prefill?.firstName,
          area: prefill?.area,
          brokerage: prefill?.brokerage,
          listings: prefill?.listings,
          featuredBookingId: prefill?.featuredBookingId ?? null,
          beforeAfter: afterSrc != null,
          beforeSrc: image(before),
          afterSrc,
        },
      }}
    />
  );
}
