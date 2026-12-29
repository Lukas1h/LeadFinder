import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { and, eq } from "drizzle-orm";
import { put } from "@vercel/blob";
import { db } from "@/db";
import { agentDashboards, agents, bookingMedia, bookings } from "@/db/schema";
import {
  kitCaptionsByPost,
  kitMergedPost,
  kitPostDefs,
  type KitPostEdit,
  type RawKitPostDef,
} from "@/lib/agentDashboard";
import { dashboardRenderAgent, kitPostRenderSpec, renderDashboardKitPost } from "@/lib/dashboardRender";
import { syncKitCaptionsToDropbox, syncKitPostToDropbox } from "@/lib/kitDropbox";
import { RenderPostError } from "@/lib/renderSocialPost";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT_LENGTH = 300;
const MAX_CAPTION_LENGTH = 2200;
const RANDOM_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomSuffix(length: number): string {
  return Array.from(randomBytes(length), (byte) => RANDOM_CHARS[byte % RANDOM_CHARS.length]).join("");
}

function textMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function sameText(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}

function cloneEdits(raw: unknown): Record<string, KitPostEdit> {
  const out: Record<string, KitPostEdit> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as { text?: unknown; caption?: unknown; imageUrl?: unknown };
    const next: KitPostEdit = {};
    if (entry.text && typeof entry.text === "object" && !Array.isArray(entry.text)) {
      const text = textMap(entry.text);
      if (Object.keys(text).length > 0) next.text = text;
    }
    if (typeof entry.caption === "string") next.caption = entry.caption;
    if (typeof entry.imageUrl === "string" && entry.imageUrl) next.imageUrl = entry.imageUrl;
    if (next.text || typeof next.caption === "string" || typeof next.imageUrl === "string") {
      out[key] = next;
    }
  }
  return out;
}

/** The original (approved) kit image URL for a post, built the same way buildKit does. */
function originalImageUrl(blobPrefix: string | null, def: RawKitPostDef): string {
  const rawPrefix = blobPrefix ?? "";
  const prefix = rawPrefix && !rawPrefix.endsWith("/") ? `${rawPrefix}/` : rawPrefix;
  const rawImage = typeof def.image === "string" ? def.image : "";
  const imagePath = rawImage.replace(/^(?:\.\.?\/)+/, "").replace(/^\/+/, "");
  return imagePath ? `${prefix}${imagePath}` : "";
}

/** Blob pathname for a newly rendered edit: `<blobPrefix>edited/<key>-<random 8>.jpg`. */
function editedBlobPathname(blobPrefix: string, key: string, suffix: string): string {
  let base = blobPrefix.replace(/\/+$/, "");
  try {
    base = new URL(base).pathname.replace(/^\/+/, "");
  } catch {
    base = base.replace(/^\/+/, "");
  }
  const safeKey = key.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || "post";
  return `${base}/edited/${safeKey}-${suffix}.jpg`;
}

/**
 * Saves an agent's edits for one social-kit post (text and/or caption, or
 * reset). Only keys that exist in that post's kit.json text are accepted.
 * A save that changes a post's text renders the post, stores the JPEG in
 * Blob and copies it (plus Captions.txt) into the booking's Dropbox Social
 * folder. Returns the post's merged text, caption and current image URL.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string; mediaId: string }> },
) {
  const { token, mediaId } = await params;
  if (!token || !UUID_RE.test(mediaId)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId, details: agentDashboards.details })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [media] = await db
    .select({
      id: bookingMedia.id,
      blobPrefix: bookingMedia.blobPrefix,
      data: bookingMedia.data,
      edits: bookingMedia.edits,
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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  const { post, text, caption, reset } = body as {
    post?: unknown;
    text?: unknown;
    caption?: unknown;
    reset?: unknown;
  };
  if (typeof post !== "string" || !post) {
    return NextResponse.json({ error: "post is required" }, { status: 400 });
  }

  const defs = kitPostDefs(media.data);
  const def = Object.prototype.hasOwnProperty.call(defs, post) ? defs[post] : undefined;
  if (!def) return NextResponse.json({ error: "Unknown post" }, { status: 400 });

  const originalText = textMap(def.text);
  const format = def.format === "story" ? "story" : "post";
  const captions = kitCaptionsByPost(defs, (media.data as { captions?: unknown } | null | undefined)?.captions);
  const baseCaption = format === "story" ? null : (captions.get(post) ?? null);

  const nextEdits = cloneEdits(media.edits);
  const previousMerged = kitMergedPost(originalText, nextEdits[post], baseCaption);

  if (reset === true) {
    delete nextEdits[post];
  } else {
    if (text !== undefined) {
      if (!text || typeof text !== "object" || Array.isArray(text)) {
        return NextResponse.json({ error: "text must be an object of strings" }, { status: 400 });
      }
      const updated: Record<string, string> = { ...(nextEdits[post]?.text ?? {}) };
      for (const [key, value] of Object.entries(text as Record<string, unknown>)) {
        if (!Object.prototype.hasOwnProperty.call(originalText, key)) {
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
        updated[key] = value;
      }
      if (Object.keys(updated).length > 0) {
        nextEdits[post] = { ...nextEdits[post], text: updated };
      } else if (nextEdits[post]) {
        delete nextEdits[post].text;
      }
    }

    if (caption !== undefined) {
      if (caption === null) {
        if (nextEdits[post]) delete nextEdits[post].caption;
      } else if (typeof caption !== "string") {
        return NextResponse.json({ error: "caption must be a string or null" }, { status: 400 });
      } else if (caption.length > MAX_CAPTION_LENGTH) {
        return NextResponse.json(
          { error: `caption is longer than ${MAX_CAPTION_LENGTH} characters` },
          { status: 400 },
        );
      } else {
        nextEdits[post] = { ...nextEdits[post], caption };
      }
    }

    if (nextEdits[post] && !nextEdits[post].text && typeof nextEdits[post].caption !== "string") {
      delete nextEdits[post];
    }
  }

  const merged = kitMergedPost(originalText, nextEdits[post], baseCaption);
  const textChanged = reset !== true && text !== undefined && !sameText(previousMerged.text, merged.text);
  const captionChanged = reset !== true && merged.caption !== previousMerged.caption;
  const originalUrl = originalImageUrl(media.blobPrefix, def);

  // Render before saving, so a template rejection ("text is too long…")
  // returns 422 and leaves the saved edits untouched.
  let renderedJpeg: Buffer | null = null;
  let newImageUrl: string | null = null;
  if (textChanged) {
    const parsed = kitPostRenderSpec(def);
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 422 });
    }
    const [agentRow] = await db
      .select({ name: agents.name, phone: agents.phone, brokerage: agents.brokerage })
      .from(agents)
      .where(eq(agents.id, dashboard.agentId))
      .limit(1);
    const agent = dashboardRenderAgent(dashboard.details, agentRow ?? null);
    try {
      renderedJpeg = await renderDashboardKitPost({
        origin: req.nextUrl.origin,
        token,
        mediaId,
        template: parsed.spec.template,
        width: parsed.spec.width,
        height: parsed.spec.height,
        text: merged.text,
        agent,
      });
    } catch (err) {
      if (err instanceof RenderPostError) {
        return NextResponse.json({ error: err.message }, { status: 422 });
      }
      console.error("agent dashboard edits: render failed", err);
      return NextResponse.json({ error: "Couldn't render this post" }, { status: 500 });
    }
    if (!media.blobPrefix) {
      return NextResponse.json({ error: "Couldn't store the edited image" }, { status: 500 });
    }
    try {
      const blob = await put(editedBlobPathname(media.blobPrefix, post, randomSuffix(8)), renderedJpeg, {
        access: "public",
        contentType: "image/jpeg",
        addRandomSuffix: false,
      });
      newImageUrl = blob.url;
    } catch (err) {
      console.error("agent dashboard edits: Blob put failed", err);
      return NextResponse.json({ error: "Couldn't store the edited image" }, { status: 500 });
    }
    nextEdits[post] = { ...nextEdits[post], imageUrl: newImageUrl };
  }

  await db.update(bookingMedia).set({ edits: nextEdits }).where(eq(bookingMedia.id, mediaId));

  // Dropbox copy is best-effort: the save already succeeded even if this fails.
  if (reset === true) {
    try {
      if (originalUrl) {
        const res = await fetch(originalUrl, { cache: "no-store" });
        if (!res.ok) throw new Error(`Original kit image fetch failed (${res.status})`);
        await syncKitPostToDropbox(mediaId, post, new Uint8Array(await res.arrayBuffer()));
      } else {
        await syncKitCaptionsToDropbox(mediaId);
      }
    } catch (err) {
      console.error("agent dashboard edits: Dropbox reset sync failed", err);
    }
  } else if (textChanged && renderedJpeg) {
    try {
      await syncKitPostToDropbox(mediaId, post, new Uint8Array(renderedJpeg));
    } catch (err) {
      console.error("agent dashboard edits: Dropbox post sync failed", err);
    }
  } else if (captionChanged) {
    try {
      await syncKitCaptionsToDropbox(mediaId);
    } catch (err) {
      console.error("agent dashboard edits: Dropbox captions sync failed", err);
    }
  }

  const savedImageUrl =
    typeof nextEdits[post]?.imageUrl === "string" && nextEdits[post]?.imageUrl
      ? nextEdits[post]!.imageUrl!
      : originalUrl;
  return NextResponse.json({ text: merged.text, caption: merged.caption, imageUrl: savedImageUrl });
}
