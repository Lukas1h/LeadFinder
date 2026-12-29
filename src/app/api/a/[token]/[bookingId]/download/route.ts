import { NextRequest, NextResponse, after } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { Zip, ZipPassThrough } from "fflate";
import { db } from "@/db";
import { agentDashboards, bookingMedia, bookings, listings } from "@/db/schema";
import { buildKit } from "@/lib/agentDashboard";
import { slugify } from "@/lib/dashboardRender";
import { resolveZipDownloadUrl } from "@/lib/dropbox";
import { recordGalleryEvent } from "@/lib/galleryViews";
import { fillCaption } from "@/lib/kitCaption";
import { syncKitToDropbox } from "@/lib/kitDropbox";

export const maxDuration = 60;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WHATS = ["all", "social", "photos"] as const;
type What = (typeof WHATS)[number];

interface SocialZipEntry {
  path: string;
  /** Blob URL of the post's current (edited or original) image. */
  url?: string;
  text?: string;
}

const CHUNK_SIZE = 64 * 1024;

function safeFilePart(value: string, fallback: string): string {
  const cleaned = value.replace(/[\/\\\0]+/g, "_").trim();
  return cleaned || fallback;
}

/**
 * The dashboard's "Download all": all/photos redirect to Dropbox's own folder
 * zip (which now includes the Social subfolder); social redirects to the
 * Social folder's own shared link. Only when a kit has no Dropbox copy (no
 * delivered folder yet) does social fall back to a small Blob-backed zip.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string; bookingId: string }> }) {
  const { token, bookingId } = await params;
  if (!token || !UUID_RE.test(bookingId)) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const rawWhat = req.nextUrl.searchParams.get("what") ?? "all";
  if (!(WHATS as readonly string[]).includes(rawWhat)) {
    return NextResponse.json({ error: "what must be all, social or photos" }, { status: 400 });
  }
  const what = rawWhat as What;

  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [booking] = await db
    .select({
      id: bookings.id,
      address: bookings.address,
      galleryToken: bookings.galleryToken,
      dropboxFolderLink: bookings.dropboxFolderLink,
      listingAddress: listings.address,
    })
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .where(and(eq(bookings.id, bookingId), eq(bookings.contactAgentId, dashboard.agentId)))
    .limit(1);
  if (!booking) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const recordDownload = () => {
    if (booking.galleryToken) {
      after(() => recordGalleryEvent(booking.id, "download_all", req.headers, `dashboard ${what}`));
    }
  };

  if (what === "all" || what === "photos") {
    if (!booking.dropboxFolderLink) return NextResponse.json({ error: "Not found" }, { status: 404 });
    recordDownload();
    const response = NextResponse.redirect(await resolveZipDownloadUrl(booking.dropboxFolderLink), 302);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  // what === "social"
  const kitRows = await db
    .select()
    .from(bookingMedia)
    .where(
      and(
        eq(bookingMedia.bookingId, bookingId),
        eq(bookingMedia.kind, "social_kit"),
        eq(bookingMedia.status, "approved"),
      ),
    )
    .orderBy(asc(bookingMedia.createdAt));
  const kitMedia = kitRows.at(-1) ?? null;
  if (!kitMedia) return NextResponse.json({ error: "Nothing to download" }, { status: 404 });

  const kit = buildKit(token, kitMedia);
  if (kit.posts.length === 0) return NextResponse.json({ error: "Nothing to download" }, { status: 404 });

  const data = (kitMedia.data ?? {}) as Record<string, unknown>;
  let socialLink =
    typeof data.dropboxSocialLink === "string" && data.dropboxSocialLink ? data.dropboxSocialLink : null;
  if (!socialLink) {
    try {
      const synced = await syncKitToDropbox(kitMedia.id);
      if (synced?.link) socialLink = synced.link;
    } catch (err) {
      console.error("dashboard download: Dropbox kit sync failed", err);
    }
  }

  if (socialLink) {
    recordDownload();
    const response = NextResponse.redirect(await resolveZipDownloadUrl(socialLink), 302);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  // Fallback (no delivered Dropbox folder): stream a small zip of only the
  // social images + Captions.txt from Blob.
  const captionBlocks: string[] = [];
  const entries: SocialZipEntry[] = [];
  kit.posts.forEach((post, index) => {
    const nn = String(index + 1).padStart(2, "0");
    const keyPart = safeFilePart(post.key, "post");
    const folder = post.format === "story" ? "Social/Stories" : "Social/Posts";
    if (post.imageUrl) {
      entries.push({ path: `${folder}/${nn}-${keyPart}.jpg`, url: post.imageUrl });
    }
    if (post.caption != null) {
      captionBlocks.push(`== ${post.key} ==\n${fillCaption(post.caption, post.text)}\n\n`);
    }
  });
  entries.push({ path: "Social/Captions.txt", text: captionBlocks.join("") });

  recordDownload();

  const slug = slugify(booking.listingAddress ?? booking.address ?? "") || "listing";
  const filename = `${slug}-social.zip`;
  const encoder = new TextEncoder();
  let cancelled = false;
  const abort = new AbortController();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let ended = false;

  const waitForDrain = async (): Promise<void> => {
    while (!cancelled && controllerRef && controllerRef.desiredSize !== null && controllerRef.desiredSize <= 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (cancelled) throw new Error("Download cancelled");
  };

  const writeBytes = async (zip: Zip, path: string, bytes: Uint8Array): Promise<void> => {
    await waitForDrain();
    const file = new ZipPassThrough(path);
    zip.add(file);
    if (bytes.length === 0) {
      file.push(new Uint8Array(0), true);
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
      if (offset > 0) await waitForDrain();
      const end = Math.min(offset + CHUNK_SIZE, bytes.length);
      file.push(bytes.subarray(offset, end), end === bytes.length);
    }
  };

  const writeResponse = async (zip: Zip, path: string, res: Response): Promise<void> => {
    const body = res.body;
    if (!body) throw new Error("No response body");
    await waitForDrain();
    const file = new ZipPassThrough(path);
    zip.add(file);
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        await waitForDrain();
        file.push(value, false);
      }
      file.push(new Uint8Array(0), true);
    } catch (err) {
      try {
        file.push(new Uint8Array(0), true);
      } catch {
        // zip may already be closed
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      let zipErrored = false;
      const zip = new Zip((err, chunk, final) => {
        if (zipErrored) return;
        if (err) {
          zipErrored = true;
          if (!ended) {
            ended = true;
            controller.error(err);
          }
          return;
        }
        if (cancelled || ended) return;
        try {
          controller.enqueue(chunk);
        } catch (enqueueErr) {
          zipErrored = true;
          ended = true;
          controller.error(enqueueErr);
          return;
        }
        if (final) {
          ended = true;
          controller.close();
        }
      });

      (async () => {
        try {
          for (const entry of entries) {
            if (cancelled || ended) return;
            try {
              if (entry.text !== undefined) {
                await writeBytes(zip, entry.path, encoder.encode(entry.text));
              } else if (entry.url) {
                const res = await fetch(entry.url, { cache: "no-store", signal: abort.signal });
                if (!res.ok) {
                  await res.body?.cancel().catch(() => {});
                  throw new Error(`File fetch failed (${res.status})`);
                }
                await writeResponse(zip, entry.path, res);
              }
            } catch (entryErr) {
              if (cancelled || ended) return;
              console.error(`dashboard download: ${entry.path} failed`, entryErr);
            }
          }
          if (!cancelled && !ended) zip.end();
        } catch (err) {
          if (cancelled || ended) return;
          ended = true;
          try {
            controller.error(err);
          } catch {
            // already errored/closed
          }
        }
      })();
    },
    cancel() {
      cancelled = true;
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
