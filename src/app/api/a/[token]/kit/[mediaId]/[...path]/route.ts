import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards, bookingMedia, bookings } from "@/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  js: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  png: "image/png",
  gif: "image/gif",
  svg: "image/svg+xml",
  avif: "image/avif",
};

function extensionOf(path: string): string {
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  return dot >= 0 ? last.slice(dot + 1).toLowerCase() : "";
}

/**
 * Serves one file of an approved social kit's templates folder through the
 * dashboard's own origin (same-origin so the live-edit iframe can fetch
 * kit.json, fonts, photos and call updatePost). Only files that belong to an
 * approved social_kit row on one of this token's agent's bookings are served.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ token: string; mediaId: string; path: string[] }> },
) {
  const { token, mediaId, path } = await params;
  if (!token || !UUID_RE.test(mediaId)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const segments = Array.isArray(path) ? path : [];
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        typeof segment !== "string" ||
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        segment.includes("\0"),
    )
  ) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [media] = await db
    .select({
      blobPrefix: bookingMedia.blobPrefix,
      contactAgentId: bookings.contactAgentId,
    })
    .from(bookingMedia)
    .innerJoin(bookings, eq(bookingMedia.bookingId, bookings.id))
    .where(
      and(
        eq(bookingMedia.id, mediaId),
        eq(bookingMedia.kind, "social_kit"),
        eq(bookingMedia.status, "approved"),
      ),
    )
    .limit(1);

  if (!media || !media.contactAgentId || media.contactAgentId !== dashboard.agentId || !media.blobPrefix) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const prefix = media.blobPrefix.endsWith("/") ? media.blobPrefix : `${media.blobPrefix}/`;
  const url = `${prefix}templates/${segments.map(encodeURIComponent).join("/")}`;

  let upstream: Response;
  try {
    upstream = await fetch(url, { cache: "no-store" });
  } catch (err) {
    console.error("agent dashboard kit: blob fetch failed", err);
    return NextResponse.json({ error: "Couldn't load that file" }, { status: 502 });
  }
  if (!upstream.ok) {
    if (upstream.status === 404) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ error: "Couldn't load that file" }, { status: 502 });
  }

  const joinedPath = segments.join("/");
  const ext = extensionOf(joinedPath);
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  const immutable = ext !== "html" && ext !== "htm" && ext !== "json";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
  };
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) headers["Content-Length"] = contentLength;

  return new NextResponse(upstream.body, { status: 200, headers });
}
