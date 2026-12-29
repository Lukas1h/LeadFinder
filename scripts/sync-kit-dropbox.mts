/**
 * Copies a social kit's current images + Captions.txt into the booking's
 * delivered Dropbox folder (`<delivered>/Social/…`) and stores the Social
 * folder's shared link on the booking_media row.
 *
 *   npx tsx --env-file=.env.local scripts/sync-kit-dropbox.mts <mediaId>
 */
import { syncKitToDropbox } from "../src/lib/kitDropbox";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const mediaId = (process.argv[2] ?? "").trim();
if (!UUID_RE.test(mediaId)) {
  console.error("usage: npx tsx --env-file=.env.local scripts/sync-kit-dropbox.mts <mediaId>");
  process.exit(1);
}

const result = await syncKitToDropbox(mediaId);
if (!result) {
  console.log(`No delivered Dropbox folder for social kit ${mediaId}; nothing copied.`);
  process.exit(0);
}
console.log(`Synced social kit ${mediaId} to ${result.folder}`);
console.log(`Shared link: ${result.link}`);
