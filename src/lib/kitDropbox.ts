import { eq } from "drizzle-orm";
import { db } from "@/db";
import { bookingMedia, bookings, type BookingMedia } from "@/db/schema";
import { buildKit } from "@/lib/agentDashboard";
import { createViewLink, folderPathFromSharedLink, uploadDropboxFile } from "@/lib/dropbox";
import { fillCaption } from "@/lib/kitCaption";

/**
 * The delivered Dropbox copy of a booking's social kit:
 *
 *   <delivered folder>/Social/Posts/NN-<key>.jpg
 *   <delivered folder>/Social/Stories/NN-<key>.jpg
 *   <delivered folder>/Social/Captions.txt
 *
 * Mirrors the zip layout the dashboard used to stream (same post order and
 * file names), so Dropbox's own folder zip can serve "Download all". The
 * gallery only lists the delivered folder non-recursively, so the Social
 * subfolder never shows up among its photos.
 */

const encoder = new TextEncoder();

/** Same filename cleanup the old streaming zip used for post keys. */
function safeFilePart(value: string, fallback: string): string {
  const cleaned = value.replace(/[\/\\\0]+/g, "_").trim();
  return cleaned || fallback;
}

/** `<delivered folder>/Social`, or null when the booking has no resolvable Dropbox folder. */
export async function kitSocialFolder(bookingId: string): Promise<string | null> {
  const [booking] = await db
    .select({ dropboxFolderLink: bookings.dropboxFolderLink })
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);
  if (!booking?.dropboxFolderLink) return null;
  const delivered = await folderPathFromSharedLink(booking.dropboxFolderLink);
  if (!delivered) return null;
  return `${delivered.replace(/\/+$/, "")}/Social`;
}

async function loadKitMedia(mediaId: string): Promise<BookingMedia> {
  const [media] = await db.select().from(bookingMedia).where(eq(bookingMedia.id, mediaId)).limit(1);
  if (!media) throw new Error(`Social kit ${mediaId} not found`);
  return media;
}

function postFolder(socialFolder: string, format: "post" | "story", index: number, key: string): string {
  const nn = String(index + 1).padStart(2, "0");
  const kind = format === "story" ? "Stories" : "Posts";
  return `${socialFolder}/${kind}/${nn}-${safeFilePart(key, "post")}.jpg`;
}

function captionsText(media: BookingMedia): string {
  const kit = buildKit("", media);
  const blocks: string[] = [];
  for (const post of kit.posts) {
    if (post.caption != null) {
      blocks.push(`== ${post.key} ==\n${fillCaption(post.caption, post.text)}\n\n`);
    }
  }
  return blocks.join("");
}

async function uploadCaptions(socialFolder: string, media: BookingMedia): Promise<void> {
  const bytes = encoder.encode(captionsText(media));
  await uploadDropboxFile(`${socialFolder}/Captions.txt`, bytes, "text/plain; charset=utf-8");
}

async function fetchImageBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Kit image fetch failed (${res.status}): ${url}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await fn(items[index]);
    }
  });
  await Promise.all(workers);
}

async function storeSocialLink(mediaId: string, folder: string, link: string): Promise<void> {
  const [row] = await db
    .select({ data: bookingMedia.data })
    .from(bookingMedia)
    .where(eq(bookingMedia.id, mediaId))
    .limit(1);
  const data =
    row?.data && typeof row.data === "object" && !Array.isArray(row.data)
      ? (row.data as Record<string, unknown>)
      : {};
  await db
    .update(bookingMedia)
    .set({ data: { ...data, dropboxSocialLink: link, dropboxSocialPath: folder } })
    .where(eq(bookingMedia.id, mediaId));
}

/**
 * Copies every post's current image (its saved edited JPEG when it has one,
 * else the original kit image) and Captions.txt into the booking's Dropbox
 * `Social` folder, then stores the folder's shared link on the kit row's
 * `data`. Returns null when the booking has no delivered Dropbox folder.
 */
export async function syncKitToDropbox(mediaId: string): Promise<{ folder: string; link: string } | null> {
  const media = await loadKitMedia(mediaId);
  const folder = await kitSocialFolder(media.bookingId);
  if (!folder) return null;

  const kit = buildKit("", media);
  await mapLimit(kit.posts.map((post, index) => ({ post, index })), 4, async ({ post, index }) => {
    if (!post.imageUrl) return;
    const bytes = await fetchImageBytes(post.imageUrl);
    await uploadDropboxFile(postFolder(folder, post.format, index, post.key), bytes, "image/jpeg");
  });
  await uploadCaptions(folder, media);

  const link = await createViewLink(folder);
  await storeSocialLink(mediaId, folder, link);
  return { folder, link };
}

/**
 * Replaces one post's image in Dropbox and rewrites Captions.txt — used for
 * a single save (new rendered JPEG) or reset (original image). No-op when the
 * booking has no delivered Dropbox folder.
 */
export async function syncKitPostToDropbox(mediaId: string, key: string, jpeg: Uint8Array): Promise<void> {
  const media = await loadKitMedia(mediaId);
  const folder = await kitSocialFolder(media.bookingId);
  if (!folder) return;

  const kit = buildKit("", media);
  const index = kit.posts.findIndex((post) => post.key === key);
  if (index < 0) return;
  const post = kit.posts[index];
  await uploadDropboxFile(postFolder(folder, post.format, index, post.key), jpeg, "image/jpeg");
  await uploadCaptions(folder, media);
}

/** Rewrites only Captions.txt (caption-only saves). No-op without a delivered folder. */
export async function syncKitCaptionsToDropbox(mediaId: string): Promise<void> {
  const media = await loadKitMedia(mediaId);
  const folder = await kitSocialFolder(media.bookingId);
  if (!folder) return;
  await uploadCaptions(folder, media);
}
