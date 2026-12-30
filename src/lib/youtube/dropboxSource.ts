/**
 * Dropbox-backed VideoSource for YouTube auto-upload: lists the videos in a
 * booking's delivered gallery folder, reads byte ranges through a cached
 * temporary link, and picks the gallery hero photo for the video thumbnail.
 */
import {
  getFileVersion,
  getGalleryThumbnail,
  getTemporaryLink,
  listFolderVideoFiles,
  listGalleryMedia,
} from "@/lib/dropbox";
import type { VideoSource } from "./types";

const TEMP_LINK_TTL_MS = 3 * 60 * 60 * 1000;
const HERO_MAX_BYTES = 2 * 1024 * 1024;

// Dropbox temporary links last four hours; cache for three so a resumed
// multi-chunk upload doesn't call files/get_temporary_link on every 8 MiB.
const tempLinks = new Map<string, { url: string; expiresAt: number }>();

async function temporaryLink(fileId: string): Promise<string> {
  const cached = tempLinks.get(fileId);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  const url = await getTemporaryLink(fileId);
  tempLinks.set(fileId, { url, expiresAt: Date.now() + TEMP_LINK_TTL_MS });
  if (tempLinks.size > 200) {
    for (const [key, entry] of tempLinks) if (entry.expiresAt <= Date.now()) tempLinks.delete(key);
  }
  return url;
}

export function createDropboxVideoSource(): VideoSource {
  return {
    async listFolderVideos(sharedFolderLink) {
      return listFolderVideoFiles(sharedFolderLink);
    },

    async stat(fileId) {
      return getFileVersion(fileId);
    },

    async readRange(fileId, start, end) {
      const range = `bytes=${start}-${end - 1}`;
      const request = async (): Promise<Response> => {
        const link = await temporaryLink(fileId);
        return fetch(link, { headers: { Range: range }, cache: "no-store" });
      };
      let res = await request();
      if (res.status >= 400 && res.status < 500) {
        await res.body?.cancel().catch(() => {});
        tempLinks.delete(fileId);
        res = await request();
      }
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Dropbox range request failed (${res.status})`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (res.status === 200 && !(start === 0 && bytes.byteLength === end)) {
        throw new Error("Dropbox ignored the range request");
      }
      return bytes;
    },

    async heroImage(booking) {
      try {
        const { photos } = await listGalleryMedia(booking.dropboxFolderLink);
        if (photos.length === 0) return null;
        const wanted = booking.highlightPhotos?.[0];
        const photo = (wanted ? photos.find((p) => p.name === wanted) : undefined) ?? photos[0];
        let jpeg = await getGalleryThumbnail(photo.pathLower, "w2048h1536");
        if (jpeg.byteLength > HERO_MAX_BYTES) {
          jpeg = await getGalleryThumbnail(photo.pathLower, "w1024h768");
        }
        return new Uint8Array(jpeg);
      } catch {
        console.error("Dropbox hero image failed for YouTube thumbnail");
        return null;
      }
    },
  };
}
