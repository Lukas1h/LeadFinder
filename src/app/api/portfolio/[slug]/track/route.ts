import { NextRequest, NextResponse, after } from "next/server";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, PORTFOLIO_EVENTS, portfolioEvents, portfolioLinks, portfolioSessions, type PortfolioEvent } from "@/db/schema";
import { notifyPortfolioAction } from "@/lib/push";
import { refreshAgentPortfolioEngagement } from "@/lib/portfolioEngagement";
import { newestPortfolioLinkForAgent } from "@/lib/portfolioLink";
import { parseUserAgent } from "@/lib/galleryViews";
import { hasFbclid, isMetaLinkPreviewRequest } from "@/lib/metaPreview";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECTION_RE = /^[a-z_]{1,32}$/;
/** Per visit — far more than anyone taps; it only stops a runaway script filling the table. */
const MAX_EVENTS_PER_SESSION = 300;

interface TrackBody {
  session?: unknown;
  screen?: unknown;
  activeSeconds?: unknown;
  maxScroll?: unknown;
  sections?: unknown;
  events?: unknown;
}

const clampInt = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0);

/**
 * The agent page's tracker (src/app/portfolio/[slug]/tracker.tsx) reports
 * here: the visit's running totals — visible time, deepest scroll, seconds
 * per section — which overwrite the last report, plus any taps since then.
 * Sent with sendBeacon as text/plain, so the body is parsed by hand.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  let body: TrackBody;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return NextResponse.json({ error: "Bad body" }, { status: 400 });
  }
  const sessionId = typeof body.session === "string" && UUID_RE.test(body.session) ? body.session : null;
  if (!sessionId) return NextResponse.json({ error: "Bad session" }, { status: 400 });

  // A link-preview crawler isn't a visit: no session, no taps, no engagement,
  // no push. The page already leaves the tracker out for one; this catches
  // any that still report (e.g. the page fetch and the beacon judged apart).
  // Meta's crawler runs the page's JS like a browser — the rule is in
  // lib/metaPreview.ts; here fbclid shows up in the referer, which is the page URL.
  const screenRaw = typeof body.screen === "string" ? body.screen.slice(0, 20) : null;
  if (
    parseUserAgent(req.headers.get("user-agent")).isPreview ||
    isMetaLinkPreviewRequest(req.headers, hasFbclid(req.headers.get("referer")), screenRaw)
  ) {
    return new NextResponse(null, { status: 204 });
  }

  const [link] = await db
    .select({ id: portfolioLinks.id, agentId: portfolioLinks.agentId, agentName: agents.name })
    .from(portfolioLinks)
    .leftJoin(agents, eq(agents.id, portfolioLinks.agentId))
    .where(eq(portfolioLinks.slug, slug));
  if (!link) return NextResponse.json({ error: "Not found" }, { status: 404 });
  // An old duplicate's page may still be open from before a newer link was
  // made: its visit and taps belong to the newest link, same as the redirect.
  const canonical = link.agentId ? await newestPortfolioLinkForAgent(link.agentId) : null;
  const linkId = canonical?.id ?? link.id;

  const sections: Record<string, number> = {};
  if (body.sections && typeof body.sections === "object") {
    for (const [k, v] of Object.entries(body.sections as Record<string, unknown>).slice(0, 20)) {
      if (SECTION_RE.test(k)) sections[k] = clampInt(v, 6 * 60 * 60);
    }
  }
  const activeSeconds = clampInt(body.activeSeconds, 6 * 60 * 60);
  const maxScroll = clampInt(body.maxScroll, 100);
  const screen = screenRaw;

  const h = req.headers;
  const decode = (v: string | null) => {
    if (!v) return null;
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };

  // Totals only ever grow, so a late or out-of-order report can't shrink them.
  const upserted = await db
    .insert(portfolioSessions)
    .values({
      id: sessionId,
      linkId,
      activeSeconds,
      maxScrollPct: maxScroll,
      sectionSeconds: sections,
      screen,
      ip: h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip"),
      city: decode(h.get("x-vercel-ip-city")),
      region: h.get("x-vercel-ip-country-region"),
      country: h.get("x-vercel-ip-country"),
      userAgent: h.get("user-agent"),
      referer: h.get("referer"),
    })
    .onConflictDoUpdate({
      target: portfolioSessions.id,
      set: {
        lastSeenAt: new Date(),
        activeSeconds: sql`greatest(${portfolioSessions.activeSeconds}, ${activeSeconds})`,
        maxScrollPct: sql`greatest(${portfolioSessions.maxScrollPct}, ${maxScroll})`,
        sectionSeconds: sql`${portfolioSessions.sectionSeconds} || ${JSON.stringify(sections)}::jsonb`,
      },
      // A session id belongs to the link it started on.
      setWhere: eq(portfolioSessions.linkId, linkId),
    })
    .returning({ id: portfolioSessions.id });
  if (upserted.length === 0) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // Recompute how they took the page from every visit, after this report is
  // safely stored: the first ping marks a bounce, a later real look upgrades it.
  if (link.agentId) {
    const agentId = link.agentId;
    after(() =>
      refreshAgentPortfolioEngagement(agentId).catch((err) => console.error("portfolio engagement refresh failed", err))
    );
  }

  const events = (Array.isArray(body.events) ? body.events : [])
    .slice(0, 20)
    .map((e) => e as { event?: unknown; detail?: unknown })
    .filter((e): e is { event: PortfolioEvent; detail?: unknown } => PORTFOLIO_EVENTS.includes(e.event as PortfolioEvent))
    .map((e) => ({
      sessionId,
      linkId,
      event: e.event,
      detail: typeof e.detail === "string" ? e.detail.slice(0, 200) : null,
    }));

  if (events.length > 0) {
    const [{ n }] = await db.select({ n: count() }).from(portfolioEvents).where(and(eq(portfolioEvents.sessionId, sessionId)));
    if (n < MAX_EVENTS_PER_SESSION) {
      await db.insert(portfolioEvents).values(events);
      // First save only: keep the date they actually first saved his contact,
      // and push only on that transition (a repeat tap isn't news).
      let firstSave = false;
      if (link.agentId && events.some((e) => e.event === "save_contact")) {
        const saved = await db
          .update(agents)
          .set({ savedContactAt: new Date() })
          .where(and(eq(agents.id, link.agentId), isNull(agents.savedContactAt)))
          .returning({ id: agents.id });
        firstSave = saved.length > 0;
      }
      for (const action of ["save_contact", "book_shoot"] as const) {
        if (action === "save_contact" && !firstSave) continue;
        if (events.some((e) => e.event === action)) {
          after(() => notifyPortfolioAction(linkId, link.agentName, action).catch((err) => console.error("portfolio action push failed", err)));
        }
      }
    }
  }

  return new NextResponse(null, { status: 204 });
}
