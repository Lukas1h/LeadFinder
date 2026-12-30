// Dry run of the YouTube auto-upload pipeline: no network, no DB.
// Run: npx tsx scripts/youtube-dry-run.mts
import { buildDescription, buildTitle, youtubeUrl } from "../src/lib/youtube/meta";
import { runSweep } from "../src/lib/youtube/pipeline";
import {
  createFakeDeps,
  createFakeSource,
  createFakeYouTube,
  createMemoryStore,
} from "../src/lib/youtube/fakes";
import type { UploadBooking } from "../src/lib/youtube/types";

const FOLDER = "https://www.dropbox.com/scl/fo/dry-run-gallery";
const MB = 1024 * 1024;
const CHUNK_BYTES = 4 * MB;
const NOW = new Date("2026-12-30T18:00:00.000Z");
const SINCE = new Date("2026-12-01T00:00:00.000Z");

const booking: UploadBooking = {
  id: "dry-run-booking",
  address: "1690 NE Alameda Ave",
  city: "Roseburg",
  state: "OR",
  jobDate: new Date("2026-12-15T18:00:00.000Z"),
  dropboxFolderLink: FOLDER,
  galleryToken: "dry-run-gallery-token",
  highlightPhotos: ["hero.jpg"],
};

const store = createMemoryStore({
  bookings: [booking],
  sweepIds: [booking.id],
});

const source = createFakeSource({
  [FOLDER]: [
    {
      id: "id:video-tour",
      name: "Video.mov",
      size: 40 * MB,
      contentHash: "dry-run-video-hash",
      serverModified: "2026-12-20T18:00:00.000Z",
    },
    {
      id: "id:social",
      name: "Social.mov",
      size: 12 * MB,
      contentHash: "dry-run-social-hash",
      serverModified: "2026-12-20T18:00:00.000Z",
    },
  ],
});

const fake = createFakeYouTube();
const deps = createFakeDeps({
  store,
  source,
  youtube: fake,
  privacy: "unlisted",
  now: () => NOW,
  chunkBytes: CHUNK_BYTES,
});

function sortedRows() {
  return [...store.rows.values()].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
}

function mb(bytes: number): string {
  return (bytes / MB).toFixed(1);
}

const seen = new Map<string, string>();
let sweepNumber = 0;
let done = false;

while (!done && sweepNumber < 100) {
  sweepNumber++;
  const sweep = await runSweep(deps, {
    deadline: Date.now() + 25,
    since: SINCE,
  });
  const outcomeText =
    sweep.uploads.outcomes.length > 0
      ? sweep.uploads.outcomes
          .map((outcome) => {
            const row = store.rows.get(outcome.id);
            return `${row?.fileName ?? outcome.id}=${outcome.result}`;
          })
          .join(", ")
      : "none";
  console.log(
    `Sweep ${sweepNumber}: detected=${sweep.detected} bookings=${sweep.bookings} claimed=${sweep.uploads.claimed} outcomes=${outcomeText}`,
  );

  for (const row of sortedRows()) {
    const state =
      row.status === "uploading"
        ? `uploading ${mb(row.uploadedBytes)}/${mb(row.sizeBytes)} MB`
        : row.status;
    const previous = seen.get(row.id);
    if (previous !== state) {
      console.log(`  ${row.fileName}: ${previous ?? "(new)"} -> ${state}`);
      seen.set(row.id, state);
    }
  }

  const rows = sortedRows();
  done =
    rows.length === 2 &&
    rows.every((row) => row.status === "uploaded" && Boolean(row.youtubeVideoId));
}

const finalRows = sortedRows();
if (!done) {
  console.error(`FAIL: uploads did not finish after ${sweepNumber} sweeps.`);
  process.exit(1);
}

// One more sweep must find nothing new and upload nothing.
const repeat = await runSweep(deps, {
  deadline: Date.now() + 1000,
  since: SINCE,
});
console.log(
  `\nRepeat sweep: detected=${repeat.detected} claimed=${repeat.uploads.claimed} inserted=${fake.inserted} (no new uploads)`,
);

console.log("\nFinal uploads:");
for (const row of finalRows) {
  const siblings = finalRows.map((r) => r.fileName);
  const title = row.title ?? buildTitle(booking, row.fileName, siblings);
  const description = buildDescription(booking, row.fileName);
  const link = row.youtubeUrl ?? (row.youtubeVideoId ? youtubeUrl(row.youtubeVideoId) : "(none)");
  console.log(`\n${row.fileName}`);
  console.log(`  Title: ${title}`);
  console.log("  Description:");
  for (const line of description.split("\n")) console.log(`    ${line}`);
  console.log(`  Link for MLS: ${link}`);
}

if (
  repeat.detected !== 0 ||
  repeat.uploads.claimed !== 0 ||
  fake.inserted !== 2 ||
  finalRows.length !== 2 ||
  finalRows.some((row) => row.status !== "uploaded" || !row.youtubeVideoId)
) {
  console.error(
    `FAIL: expected 2 uploaded videos and no duplicates (inserted=${fake.inserted}, repeat detected=${repeat.detected}, repeat claimed=${repeat.uploads.claimed})`,
  );
  process.exit(1);
}

console.log(
  `\nPASS: uploaded ${finalRows.length} videos (${fake.inserted} sessions completed, no duplicates); repeat sweep uploaded nothing.`,
);
