import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards, agents, bookingMedia, bookings } from "@/db/schema";
import { RenderPostError } from "@/lib/renderSocialPost";
import {
  dashboardRenderAgent,
  kitPostRenderSpec,
  renderDashboardKitPost,
  slugify,
} from "@/lib/dashboardRender";

export const maxDuration = 60;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT_LENGTH = 300;

interface KitPostDef {
  template?: unknown;
  width?: unknown;
  height?: unknown;
  text?: unknown;
}

interface KitData {
  posts?: Record<string, KitPostDef>;
  listing?: { address?: unknown };
}

/**
 * Renders one social-kit post with the agent's (unsaved or saved) words and
 * effective agent details. Returns the JPEG as an attachment.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string; mediaId: string }> }) {
  const { token, mediaId } = await params;

  if (!UUID_RE.test(mediaId)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // Auth: dashboard token → its agent → an approved social_kit media row on
  // one of that agent's own bookings.
  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId, details: agentDashboards.details })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [media] = await db
    .select({
      blobPrefix: bookingMedia.blobPrefix,
      data: bookingMedia.data,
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
  if (!media || !media.contactAgentId || media.contactAgentId !== dashboard.agentId) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (!media.blobPrefix) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  const { post, text } = body as { post?: unknown; text?: unknown };

  if (typeof post !== "string" || !post) {
    return NextResponse.json({ error: "post is required" }, { status: 400 });
  }

  const data = (media.data ?? {}) as KitData;
  const postDef =
    data.posts && Object.prototype.hasOwnProperty.call(data.posts, post) ? data.posts[post] : undefined;
  if (!postDef || typeof postDef !== "object") {
    return NextResponse.json({ error: "Unknown post" }, { status: 400 });
  }

  const parsed = kitPostRenderSpec(postDef);
  if ("error" in parsed) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const { template, width, height, allowedKeys } = parsed.spec;
  let cleanText: Record<string, string> | undefined;
  if (text !== undefined) {
    if (!text || typeof text !== "object" || Array.isArray(text)) {
      return NextResponse.json({ error: "text must be an object of strings" }, { status: 400 });
    }
    cleanText = {};
    for (const [key, value] of Object.entries(text as Record<string, unknown>)) {
      if (!allowedKeys.has(key)) {
        return NextResponse.json({ error: `Unknown text field "${key}" for this post` }, { status: 400 });
      }
      if (typeof value !== "string") {
        return NextResponse.json({ error: `Text field "${key}" must be a string` }, { status: 400 });
      }
      if (value.length > MAX_TEXT_LENGTH) {
        return NextResponse.json(
          { error: `Text field "${key}" is longer than ${MAX_TEXT_LENGTH} characters` },
          { status: 400 },
        );
      }
      cleanText[key] = value;
    }
  }

  // Effective agent details: dashboard.details over the agents row. License,
  // headshot and logo come only from the dashboard details.
  const [agentRow] = await db
    .select({ name: agents.name, phone: agents.phone, brokerage: agents.brokerage })
    .from(agents)
    .where(eq(agents.id, dashboard.agentId))
    .limit(1);
  const agent = dashboardRenderAgent(dashboard.details, agentRow);

  // Load the template through our own kit proxy: Blob serves .html as
  // `Content-Disposition: attachment`, which Chrome aborts as a download.
  let jpeg: Buffer;
  try {
    jpeg = await renderDashboardKitPost({
      origin: req.nextUrl.origin,
      token,
      mediaId,
      template,
      width,
      height,
      text: cleanText,
      agent,
    });
  } catch (err) {
    if (err instanceof RenderPostError) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    console.error("agent dashboard render: failed", err);
    return NextResponse.json({ error: "Couldn't render this post" }, { status: 500 });
  }

  const address = typeof data.listing?.address === "string" ? data.listing.address : "";
  const filename = `${slugify(address) || "listing"}-${slugify(post) || "post"}.jpg`;

  return new NextResponse(new Uint8Array(jpeg), {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
