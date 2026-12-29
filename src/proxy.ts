import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { agentDashboards, bookings, portfolioLinks } from "@/db/schema";
import { byGalleryToken } from "@/lib/galleryToken";
import { desc, eq } from "drizzle-orm";
import { authGateEnabled, isValidSession, safeNextPath, SESSION_COOKIE } from "@/lib/adminSession";
import { AGENT_SESSION_COOKIE, readAgentSession } from "@/lib/agentSession";
import { CLIENT_HOSTS, GALLERY_ORIGIN, MAIN_SITE_URL } from "@/lib/siteUrls";

// The client hosts (CLIENT_HOSTS: gallery.lukashahn.media for galleries,
// r.lukashahn.media for agent pages, and the old gallery.lukashahn.art) are
// client-facing only — kept completely separate from the admin app's own domains so a client who
// strips a gallery link down to its root never lands on Lukas's internal
// tool. A bare /<token> path (no /gallery/ prefix) is rewritten internally
// to the real /gallery/[token] page, or — for a short slug, PORTFOLIO_SLUG_LENGTH
// chars — to /portfolio/[slug] instead (see lib/portfolioLink.ts: the two
// token formats are different lengths on purpose, so this can tell them
// apart without a second DB round trip on every request). The bare root,
// and any unrecognized token of either length, redirect to the real
// business site instead.
//
// The token check happens here rather than relying on the page's own
// notFound() -> redirect(): Next.js's own docs are explicit that redirect()
// called during a streamed render only emits a client-side signal — real,
// pre-render HTTP redirects belong in Proxy. That's confirmed by testing:
// a redirect() thrown from not-found.tsx never actually navigated a real
// browser away from an invalid token's URL. A direct DB check here (the
// neon-http driver is fetch-based, genuinely Edge-compatible) gives an
// actual 307 before any page even starts rendering. This only runs for
// client-host requests — the admin app's own domains return
// immediately above and never pay this extra round trip.
/** The older bare-path agent page slugs (lib/portfolioLink.ts); new ones use /portfolio?i=. */
const PORTFOLIO_SLUG_LENGTH = 6;

// Marks a request as "serving the gallery experience" so layout.tsx (a
// Server Component) can decide server-side whether to wrap it in the
// admin app's nav chrome — NOT decided client-side by matching
// usePathname() against "/gallery/", which silently never matches here:
// a rewrite is invisible to the browser's URL bar, so usePathname() on
// gallery.lukashahn.art/<token> reports the bare /<token> path, never the
// rewritten /gallery/<token> destination. That gap shipped the admin
// sidebar/nav bar straight to a real client's phone before it was caught.
//
// /login sets it too: the sign-in card is chrome-less, so it neither needs nor
// gets the nav it would be asking the app to show before anyone has signed in.
const GALLERY_VIEW_HEADER = "x-gallery-view";

function markGalleryView(headers: Headers): Headers {
  const clone = new Headers(headers);
  clone.set(GALLERY_VIEW_HEADER, "1");
  return clone;
}

/**
 * One page per agent: an old duplicate's slug sends its visitor to the
 * agent's newest link. Only a link that isn't the newest redirects, and the
 * newest query is a stable total order (created_at then id), so it can't loop.
 */
async function newerSlugForAgent(agentId: string, currentId: string): Promise<string | null> {
  const [newest] = await db
    .select({ id: portfolioLinks.id, slug: portfolioLinks.slug })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.agentId, agentId))
    .orderBy(desc(portfolioLinks.createdAt), desc(portfolioLinks.id))
    .limit(1);
  return newest && newest.id !== currentId ? newest.slug : null;
}

/**
 * The old booking form's address (/book, linked from agent and area pages and
 * the main site) now lives on the agent dashboard (/a/book). On a client host
 * the request may have come through the main site's rewrite, so it goes to the
 * gallery host by its full address; on the admin domains, the same host.
 */
function bookPageRedirect(req: NextRequest, isClientHost: boolean): Response {
  const target = `/a/book${req.nextUrl.search}`;
  return NextResponse.redirect(isClientHost ? `${GALLERY_ORIGIN}${target}` : new URL(target, req.url), 308);
}

/**
 * The dashboard's front doors (/a/login and /a/book): an agent signed in by
 * text (lib/agentSession.ts) goes straight to their own dashboard, or to its
 * booking page. Null = carry on to the page itself.
 */
async function signedInAgentRedirect(req: NextRequest): Promise<Response | null> {
  const { pathname, search } = req.nextUrl;
  if (pathname !== "/a/login" && pathname !== "/a/book") return null;
  const agentId = readAgentSession(req.cookies.get(AGENT_SESSION_COOKIE)?.value);
  if (!agentId) return null;
  try {
    const [dashboard] = await db.select({ token: agentDashboards.token }).from(agentDashboards).where(eq(agentDashboards.agentId, agentId));
    if (!dashboard) return null;
    return NextResponse.redirect(new URL(`/a/${dashboard.token}${pathname === "/a/book" ? `/book${search}` : ""}`, req.url));
  } catch (err) {
    console.error("proxy: signed-in agent lookup failed", err);
    return null;
  }
}

/** The builder's Preview opens ?preview=1; carry it across so checking an old link still isn't a visit. */
function previewSuffix(req: NextRequest): string {
  return req.nextUrl.searchParams.get("preview") === "1" ? "?preview=1" : "";
}

// Admin-host paths that stay reachable with no session. Each already carries
// its own protection, or isn't admin data at all:
//
//   /login                  the sign-in page and its Server Action POST
//   /gallery/…              client galleries opened on an admin domain
//   /api/gallery/…          client downloads, gated by gallery token
//   /upload/…, /api/upload/… a shooter's upload page, gated by upload token
//   /api/site-listings…     the main website's "Recent listings": jobs
//                           Lukas picked to show publicly, and their photos
//   /book, /api/book        the old booking form address (redirects to /a/book) and the
//                           booking submit (lib/bookingRequests.ts)
//   /a/…, /api/a/…          the agent dashboard: /a/<token> (the token is the credential),
//                           /a/login (text sign-in), /a/book (the booking page)
//   /api/unsubscribe        signed token in the URL, from an email footer
//   /api/webhooks/…         Svix-signed (AgentMail), Square HMAC-signed
//   /api/cron/…             CRON_SECRET
//   /api/import-listing     IMPORT_SHARE_SECRET; called by an iOS Shortcut,
//                           which sends no cookies
//   /api/mcp                MCP_SHARE_SECRET; the claude.ai connector
//   /api/compose/…          COMPOSE_BATCH_SECRET
//   /api/app/…              MOBILE_API_SECRET — the iPhone app's own bearer
//                           token, checked in the handler (see lib/appApiAuth)
//   vcard / calendar         handed to iOS's Contacts and Calendar sheets,
//                           which fetch without the web app's cookie. The ids
//                           are unguessable UUIDs, as they already were.
//
// Listed exhaustively rather than by "does it look public", because the
// failure mode of forgetting one is an app serving real agents' phone numbers
// to anyone again.
const PUBLIC_PATHS = new Set([
  "/login",
  "/book",
  "/api/book",
  "/api/book/menu",
  "/api/unsubscribe",
  "/api/import-listing",
  "/api/mcp",
  "/api/compose/cold-outreach",
]);

const PUBLIC_PREFIXES = ["/a/", "/api/a/", "/gallery/", "/upload/", "/api/upload/", "/portfolio/", "/area/", "/api/area/", "/api/gallery/", "/api/portfolio/", "/api/portfolio-image/", "/api/site-listings", "/api/webhooks/", "/api/cron/", "/api/app/", "/.well-known/"];

const HANDOFF_FILE_RE = /^\/api\/(agents|bookings)\/[^/]+\/(vcard|calendar)$/;

function isPublicPath(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true;
  if (PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return true;
  if (HANDOFF_FILE_RE.test(pathname)) return true;
  // Everything else under /api/ is admin data.
  if (pathname.startsWith("/api/")) return false;
  // A last segment with an extension is a file in public/ (sw.js, the icons,
  // splash/*), not a page.
  return pathname.slice(pathname.lastIndexOf("/") + 1).includes(".");
}

/**
 * The password gate, for the admin domains only — the gallery host has its own
 * rules and never reaches here. Returns a response to send as-is, or null to
 * carry on with the request.
 */
function adminGate(req: NextRequest): Response | null {
  if (!authGateEnabled()) return null;

  const { pathname, search } = req.nextUrl;

  if (pathname === "/login") {
    // Already signed in — the login page has nothing left to offer.
    if (isValidSession(req.cookies.get(SESSION_COOKIE)?.value)) {
      return NextResponse.redirect(new URL(safeNextPath(req.nextUrl.searchParams.get("next") || "/inbox"), req.url));
    }
    return NextResponse.next({ request: { headers: markGalleryView(req.headers) } });
  }

  if (isPublicPath(pathname)) return null;
  if (isValidSession(req.cookies.get(SESSION_COOKIE)?.value)) return null;

  // Server Actions are POSTs to the page that uses them, so a non-GET method
  // here is an action rather than a page a human followed a link to — and
  // fetch() can't be answered with a login page, it needs to be told it was
  // refused.
  if (pathname.startsWith("/api/") || (req.method !== "GET" && req.method !== "HEAD")) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // The bare root lands on the Inbox after signing in (outreach-first
  // navigation, 2026-12-09); "/" itself is still the Leads page.
  const next = pathname === "/" && !search ? "/inbox" : `${pathname}${search}`;
  return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(next)}`, req.url));
}

export async function proxy(req: NextRequest) {
  const host = req.headers.get("host") ?? "";
  const hostname = host.split(":")[0];
  const isGalleryHost = CLIENT_HOSTS.includes(hostname);
  const { pathname } = req.nextUrl;

  if (!isGalleryHost) {
    // Ahead of the /gallery/ handling below: the admin domains serve the whole
    // app to anyone who asks, so this is where every non-public request has to
    // be checked. /gallery/ is exempt (isPublicPath) and still gets exactly
    // the chrome-less treatment it had before.
    const denied = adminGate(req);
    if (denied) return denied;
    if (pathname === "/book") return bookPageRedirect(req, false);
    const signedIn = await signedInAgentRedirect(req);
    if (signedIn) return signedIn;

    // Direct /gallery/[token] (or /portfolio/[slug]) access on any other
    // domain (the admin app's own aliases, or someone who bookmarked an old
    // link) still needs to be chrome-less — same header, same single source
    // of truth in layout.tsx.
    if (pathname.startsWith("/gallery/") || pathname.startsWith("/a/") || pathname.startsWith("/upload/") || pathname.startsWith("/portfolio/") || pathname.startsWith("/area/")) {
      return NextResponse.next({ request: { headers: markGalleryView(req.headers) } });
    }
    return NextResponse.next();
  }

  if (pathname === "/") {
    return NextResponse.redirect(MAIN_SITE_URL);
  }
  if (pathname.startsWith("/api/")) {
    return NextResponse.next();
  }
  // An agent page (lukashahn.media/portfolio/<word> arrives here forwarded by
  // the main site): a slug that doesn't exist goes to the main site rather
  // than a bare not-found page.
  if (pathname.startsWith("/portfolio/")) {
    const slug = decodeURIComponent(pathname.slice("/portfolio/".length).split("/")[0] ?? "");
    try {
      const [match] = await db.select({ id: portfolioLinks.id, agentId: portfolioLinks.agentId }).from(portfolioLinks).where(eq(portfolioLinks.slug, slug));
      if (!match) return NextResponse.redirect(MAIN_SITE_URL);
      if (match.agentId) {
        const newest = await newerSlugForAgent(match.agentId, match.id);
        if (newest) return NextResponse.redirect(new URL(`/portfolio/${newest}${previewSuffix(req)}`, req.url), 307);
      }
    } catch (err) {
      console.error("proxy: portfolio slug lookup failed", err);
    }
    return NextResponse.next({ request: { headers: markGalleryView(req.headers) } });
  }
  // The old booking form address; the form itself is on the dashboard now (/a/book).
  if (pathname === "/book") return bookPageRedirect(req, true);
  const signedIn = await signedInAgentRedirect(req);
  if (signedIn) return signedIn;
  // A shooter's upload page (src/app/upload/[token]); the page checks the token.
  // An area page (lukashahn.media/<area>, lib/areaPages.ts) 404s on its own.
  if (pathname.startsWith("/gallery/") || pathname.startsWith("/a/") || pathname.startsWith("/upload/") || pathname.startsWith("/area/")) {
    return NextResponse.next({ request: { headers: markGalleryView(req.headers) } });
  }

  // Agent pages as /portfolio?i=<4-char slug> (lib/portfolioLink.ts).
  if (pathname === "/portfolio") {
    const slug = req.nextUrl.searchParams.get("i") ?? "";
    try {
      const [match] = slug
        ? await db.select({ id: portfolioLinks.id, agentId: portfolioLinks.agentId }).from(portfolioLinks).where(eq(portfolioLinks.slug, slug))
        : [];
      if (!match) return NextResponse.redirect(MAIN_SITE_URL);
      if (match.agentId) {
        const newest = await newerSlugForAgent(match.agentId, match.id);
        if (newest) return NextResponse.redirect(new URL(`/portfolio/${newest}${previewSuffix(req)}`, req.url), 307);
      }
    } catch (err) {
      console.error("proxy: portfolio slug lookup failed", err);
    }
    return NextResponse.rewrite(new URL(`/portfolio/${encodeURIComponent(slug)}`, req.url), {
      request: { headers: markGalleryView(req.headers) },
    });
  }

  const token = pathname.slice(1);
  if (token.length === PORTFOLIO_SLUG_LENGTH) {
    try {
      const [match] = await db.select({ id: portfolioLinks.id, agentId: portfolioLinks.agentId }).from(portfolioLinks).where(eq(portfolioLinks.slug, token));
      if (!match) return NextResponse.redirect(MAIN_SITE_URL);
      if (match.agentId) {
        const newest = await newerSlugForAgent(match.agentId, match.id);
        if (newest) return NextResponse.redirect(new URL(`/portfolio/${newest}${previewSuffix(req)}`, req.url), 307);
      }
    } catch (err) {
      console.error("proxy: portfolio slug lookup failed", err);
    }
    return NextResponse.rewrite(new URL(`/portfolio${pathname}${req.nextUrl.search}`, req.url), {
      request: { headers: markGalleryView(req.headers) },
    });
  }

  try {
    const [match] = await db.select({ id: bookings.id }).from(bookings).where(byGalleryToken(token));
    if (!match) return NextResponse.redirect(MAIN_SITE_URL);
  } catch (err) {
    // A lookup failure shouldn't strand a real client on a dead page —
    // fall through to the rewrite and let the page's own lookup (and its
    // best-effort not-found redirect) be the backstop.
    console.error("proxy: gallery token lookup failed", err);
  }

  return NextResponse.rewrite(new URL(`/gallery${pathname}`, req.url), {
    request: { headers: markGalleryView(req.headers) },
  });
}

// lf/_next/ is this app's assets under its assetPrefix (next.config.ts).
// agent-page/ holds the agent pages' static
// photos (public/agent-page) — public on every host, and on
// the gallery host they'd otherwise be read as a token.
export const config = {
  matcher: ["/((?!_next/static|_next/image|lf/_next/|agent-page/|favicon\\.ico|manifest\\.webmanifest|icon\\.svg).*)"],
};
