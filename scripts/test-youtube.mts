import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CHUNK_BYTES,
  MAX_ATTEMPTS,
  MAX_YOUTUBE_BYTES,
  SETTLE_MS,
  buildDescription,
  buildMetadata,
  buildTitle,
  isLinkVisibleToAgent,
  isVideoName,
  mimeTypeFor,
  nextQuotaReset,
  parseYouTubeId,
  videoLabel,
  youtubeUrl,
} from "../src/lib/youtube/meta";
import {
  attachExistingVideo,
  checkPrivacy,
  detectBookingVideos,
  ignoreUpload,
  processUpload,
  retryUpload,
  runSweep,
  runUploads,
  type UploadOutcome,
} from "../src/lib/youtube/pipeline";
import {
  createFakeDeps,
  createFakeSource,
  createFakeYouTube,
  createMemoryStore,
  type FakeSourceFile,
  type FakeVideoSource,
  type FakeYouTubeOptions,
  type MemoryStore,
} from "../src/lib/youtube/fakes";
import {
  YouTubeError,
  type FolderVideo,
  type PipelineDeps,
  type UploadBooking,
  type YouTubePrivacy,
  type YouTubeUpload,
} from "../src/lib/youtube/types";

type VideoSourceLike = Parameters<typeof createFakeDeps>[0]["source"];

const FOLDER = "https://www.dropbox.com/scl/fo/test-folder";
const NOW = new Date("2026-12-30T18:00:00.000Z");
const OLD_MODIFIED = "2026-12-01T18:00:00.000Z";

function testBooking(overrides: Partial<UploadBooking> = {}): UploadBooking {
  return {
    id: "booking-1",
    address: "123 Main St",
    city: "Roseburg",
    state: "OR",
    jobDate: new Date("2026-12-15T18:00:00.000Z"),
    dropboxFolderLink: FOLDER,
    galleryToken: "gallery-token",
    highlightPhotos: ["hero.jpg"],
    ...overrides,
  };
}

function folderVideo(
  id: string,
  name: string,
  size: number,
  overrides: Partial<FolderVideo> & { bytes?: Uint8Array } = {},
): FakeSourceFile {
  return {
    id,
    name,
    size,
    contentHash: `hash-${id}`,
    serverModified: OLD_MODIFIED,
    ...overrides,
  };
}

function setup(opts: {
  videos?: FakeSourceFile[];
  booking?: UploadBooking;
  fakeOpts?: FakeYouTubeOptions;
  privacy?: YouTubePrivacy | (() => Promise<YouTubePrivacy>);
  now?: () => Date;
  chunkBytes?: number;
  store?: MemoryStore;
} = {}) {
  const booking = opts.booking ?? testBooking();
  const store =
    opts.store ??
    createMemoryStore({
      bookings: [booking],
      sweepIds: [booking.id],
    });
  const source = createFakeSource({ [booking.dropboxFolderLink]: opts.videos ?? [] });
  const fake = createFakeYouTube(opts.fakeOpts);
  const deps: PipelineDeps = createFakeDeps({
    store,
    source,
    youtube: fake,
    privacy: opts.privacy ?? "unlisted",
    now: opts.now ?? (() => NOW),
    chunkBytes: opts.chunkBytes,
  });
  return { booking, store, source, fake, deps };
}

function asFakeSource(source: FakeVideoSource): FakeVideoSource {
  return source;
}

test("constants and name helpers", () => {
  assert.equal(MAX_YOUTUBE_BYTES, 256 * 1024 ** 3);
  assert.equal(SETTLE_MS, 5 * 60 * 1000);
  assert.equal(MAX_ATTEMPTS, 5);
  assert.equal(DEFAULT_CHUNK_BYTES, 8 * 1024 * 1024);
  assert.equal(isVideoName("Video.MOV"), true);
  assert.equal(isVideoName("clip.mp4"), true);
  assert.equal(isVideoName("clip.m4v"), true);
  assert.equal(isVideoName("clip.webm"), true);
  assert.equal(isVideoName("photo.jpg"), false);
  assert.equal(mimeTypeFor("Video.mov"), "video/quicktime");
  assert.equal(mimeTypeFor("a.mp4"), "video/mp4");
  assert.equal(mimeTypeFor("a.m4v"), "video/mp4");
  assert.equal(mimeTypeFor("a.webm"), "video/webm");
  assert.equal(mimeTypeFor("a.txt"), "application/octet-stream");
});

test("videoLabel", () => {
  assert.equal(videoLabel("Video.mov"), "Video Tour");
  assert.equal(videoLabel("SOCIAL-clip.mov"), "Social Video");
  assert.equal(videoLabel("Reel 1.mp4"), "Social Video");
  assert.equal(videoLabel("short.mov"), "Social Video");
  assert.equal(videoLabel("vertical.mov"), "Social Video");
  assert.equal(videoLabel("story.mov"), "Social Video");
  assert.equal(videoLabel("Drone.mov"), "Drone Video");
  assert.equal(videoLabel("Aerial 2.mp4"), "Drone Video");
});

test("buildTitle: single, numbered siblings, cap, sanitization", () => {
  const b = testBooking();
  assert.equal(
    buildTitle(b, "Video.mov", ["Video.mov"]),
    "123 Main St, Roseburg, OR | Video Tour",
  );

  const siblings = ["c.mov", "a.mov", "b.mov"];
  assert.equal(buildTitle(b, "a.mov", siblings), "123 Main St, Roseburg, OR | Video Tour");
  assert.equal(buildTitle(b, "b.mov", siblings), "123 Main St, Roseburg, OR | Video Tour 2");
  assert.equal(buildTitle(b, "c.mov", siblings), "123 Main St, Roseburg, OR | Video Tour 3");

  // Different labels are numbered independently.
  const mixed = ["a-tour.mov", "b-social.mov", "c-social.mov"];
  assert.equal(buildTitle(b, "a-tour.mov", mixed), "123 Main St, Roseburg, OR | Video Tour");
  assert.equal(buildTitle(b, "b-social.mov", mixed), "123 Main St, Roseburg, OR | Social Video");
  assert.equal(
    buildTitle(b, "c-social.mov", mixed),
    "123 Main St, Roseburg, OR | Social Video 2",
  );

  // 100-char cap trims the address, keeping the label intact.
  const long = testBooking({
    address: "1 Very Long Address ".repeat(10).trim(),
    city: "Roseburg",
    state: "OR",
  });
  const title = buildTitle(long, "b.mov", ["a.mov", "b.mov"]);
  assert.ok(title.length <= 100, `title too long: ${title.length}`);
  assert.ok(title.endsWith("| Video Tour 2"), title);
  assert.ok(title.includes(" | Video Tour 2"), title);

  // Strips angle brackets.
  const bracketed = testBooking({
    address: "123 <Main> St",
    city: "Rose<burg>",
    state: "O<R>",
  });
  const cleanTitle = buildTitle(bracketed, "Video.mov", ["Video.mov"]);
  assert.equal(cleanTitle.includes("<"), false);
  assert.equal(cleanTitle.includes(">"), false);
  assert.ok(cleanTitle.includes("Video Tour"));

  // Null parts are dropped.
  assert.equal(
    buildTitle(testBooking({ city: null, state: null }), "Video.mov", ["Video.mov"]),
    "123 Main St | Video Tour",
  );
  assert.equal(
    buildTitle(testBooking({ address: "", city: null, state: null }), "Video.mov", ["Video.mov"]),
    "Video Tour",
  );
});

test("buildDescription: Pacific month, null date, no agent data", () => {
  const b = testBooking({ jobDate: new Date("2026-01-01T02:00:00.000Z") });
  const desc = buildDescription(b, "Video.mov");
  assert.equal(
    desc,
    [
      "Video Tour of 123 Main St, Roseburg, OR.",
      "",
      "Filmed December 2025 by Hahn Media, real estate photo and video.",
      "https://lukashahn.media",
    ].join("\n"),
  );
  assert.equal(desc.includes("<"), false);
  assert.equal(desc.includes(">"), false);
  assert.ok(Buffer.byteLength(desc) < 5000);

  const noDate = buildDescription(testBooking({ jobDate: null }), "Social.mov");
  assert.equal(
    noDate,
    [
      "Social Video of 123 Main St, Roseburg, OR.",
      "",
      "Filmed by Hahn Media, real estate photo and video.",
      "https://lukashahn.media",
    ].join("\n"),
  );

  const metadata = buildMetadata(testBooking(), "Drone.mov", ["Drone.mov"], "unlisted");
  assert.deepEqual(metadata.tags, [
    "real estate",
    "Roseburg real estate",
    "home tour",
    "Hahn Media",
  ]);
  assert.equal(metadata.title, "123 Main St, Roseburg, OR | Drone Video");
  assert.equal(metadata.privacy, "unlisted");
  assert.equal(metadata.description, buildDescription(testBooking(), "Drone.mov"));
});

test("parseYouTubeId and youtubeUrl", () => {
  const id = "dQw4w9WgXcQ";
  const cases = [
    id,
    `youtu.be/${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&t=42s`,
    `youtube.com/watch?v=${id}`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/embed/${id}?rel=0`,
    `https://www.youtube.com/live/${id}?feature=share`,
  ];
  for (const c of cases) assert.equal(parseYouTubeId(c), id, c);

  for (const bad of [
    "",
    "   ",
    "not a link",
    "https://vimeo.com/12345678901",
    "short",
    "dQw4w9WgXcQx",
    "https://www.youtube.com/watch",
    "https://www.youtube.com/watch?v=short",
    "https://youtu.be/",
    "https://www.youtube.com/channel/UC12345678901",
  ]) {
    assert.equal(parseYouTubeId(bad), null, bad);
  }
  assert.equal(youtubeUrl(id), `https://youtu.be/${id}`);
});

test("nextQuotaReset is DST-correct in PST and PDT", () => {
  // 04:00 PST -> next 00:05 PST is the following day, 08:05Z.
  assert.equal(
    nextQuotaReset(new Date("2026-12-15T12:00:00.000Z")).toISOString(),
    "2026-12-16T08:05:00.000Z",
  );
  // 23:00 PST (still Dec 14 local) -> Dec 15 00:05 PST = 08:05Z.
  assert.equal(
    nextQuotaReset(new Date("2026-12-15T07:00:00.000Z")).toISOString(),
    "2026-12-15T08:05:00.000Z",
  );
  // 05:00 PDT -> next 00:05 PDT is the following day, 07:05Z.
  assert.equal(
    nextQuotaReset(new Date("2026-07-15T12:00:00.000Z")).toISOString(),
    "2026-07-16T07:05:00.000Z",
  );
  // 23:30 PDT -> 00:05 PDT the next local day (which is already the same UTC day? no: 07:05Z next day).
  assert.equal(
    nextQuotaReset(new Date("2026-07-16T06:30:00.000Z")).toISOString(),
    "2026-07-16T07:05:00.000Z",
  );
});

test("isLinkVisibleToAgent", () => {
  const base = {
    status: "uploaded" as const,
    youtubeVideoId: "dQw4w9WgXcQ",
    youtubePrivacy: "unlisted" as const,
    manual: false,
  };
  assert.equal(isLinkVisibleToAgent(base), true);
  assert.equal(isLinkVisibleToAgent({ ...base, youtubePrivacy: "public" }), true);
  assert.equal(isLinkVisibleToAgent({ ...base, youtubePrivacy: "private" }), false);
  assert.equal(isLinkVisibleToAgent({ ...base, youtubePrivacy: null }), false);
  assert.equal(isLinkVisibleToAgent({ ...base, youtubePrivacy: "private", manual: true }), true);
  assert.equal(isLinkVisibleToAgent({ ...base, status: "pending" }), false);
  assert.equal(isLinkVisibleToAgent({ ...base, youtubeVideoId: null }), false);
});

test("detectBookingVideos is idempotent and respects settle time", async () => {
  const oldVideo = folderVideo("id:old", "Video.mov", 100);
  const recentVideo = folderVideo("id:recent", "Social.mov", 50, {
    serverModified: new Date(NOW.getTime() - 60_000).toISOString(),
  });
  const { deps, store } = setup({ videos: [oldVideo, recentVideo] });

  const first = await detectBookingVideos(deps, "booking-1");
  assert.equal(first.videos.length, 2);
  assert.equal(first.added.length, 2);
  assert.equal(first.superseded.length, 0);
  assert.equal(store.rows.size, 2);

  const oldRow = [...store.rows.values()].find((r) => r.dropboxFileId === "id:old")!;
  const recentRow = [...store.rows.values()].find((r) => r.dropboxFileId === "id:recent")!;
  assert.equal(oldRow.nextAttemptAt, null);
  assert.equal(recentRow.nextAttemptAt?.toISOString(), new Date(NOW.getTime() + 4 * 60_000).toISOString());

  const second = await detectBookingVideos(deps, "booking-1");
  assert.equal(second.added.length, 0);
  assert.equal(store.rows.size, 2);

  // Missing booking -> empty result.
  const missing = await detectBookingVideos(deps, "nope");
  assert.deepEqual(missing, { bookingId: "nope", videos: [], added: [], superseded: [] });
});

test("detect supersedes pending/failed/uploading versions but never uploaded rows", async () => {
  const first = folderVideo("id:file", "Video.mov", 100);
  const { deps, source, store } = setup({ videos: [first] });
  const firstDetect = await detectBookingVideos(deps, "booking-1");
  const pendingId = firstDetect.added[0].id;

  source.replace("id:file", {
    contentHash: "hash-new",
    size: 120,
    serverModified: OLD_MODIFIED,
  });
  const second = await detectBookingVideos(deps, "booking-1");
  assert.equal(second.superseded.length, 1);
  assert.equal(second.superseded[0], pendingId);
  assert.equal(second.added.length, 1);
  const oldRow = store.rows.get(pendingId)!;
  assert.equal(oldRow.status, "ignored");
  assert.equal(oldRow.lastError, "Replaced by a newer export before it uploaded");
  assert.equal(oldRow.sessionUrl, null);
  assert.equal(oldRow.leaseUntil, null);
  assert.equal(store.rows.size, 2);

  // An uploaded version is never touched by a new export; the new version is added.
  const uploadedFixture = folderVideo("id:uploaded", "Uploaded.mov", 100);
  const s = setup({ videos: [uploadedFixture] });
  const detected = await detectBookingVideos(s.deps, "booking-1");
  const uploadedRow = detected.added[0];
  await s.deps.store.update(uploadedRow.id, {
    status: "uploaded",
    youtubeVideoId: "dQw4w9WgXcQ",
    youtubeUrl: youtubeUrl("dQw4w9WgXcQ"),
    uploadedBytes: 100,
  });
  s.source.replace("id:uploaded", {
    contentHash: "hash-uploaded-v2",
    size: 110,
    serverModified: OLD_MODIFIED,
  });
  const reDetected = await detectBookingVideos(s.deps, "booking-1");
  assert.equal(reDetected.superseded.length, 0);
  assert.equal(reDetected.added.length, 1);
  assert.equal(s.store.rows.size, 2);
  const stillUploaded = s.store.rows.get(uploadedRow.id)!;
  assert.equal(stillUploaded.status, "uploaded");
  assert.equal(stillUploaded.youtubeVideoId, "dQw4w9WgXcQ");
});

test("settle delay defers upload", async () => {
  const modified = new Date(NOW.getTime() - 60_000).toISOString();
  const video = folderVideo("id:file", "Video.mov", 100, { serverModified: modified });
  const { deps, fake, store } = setup({ videos: [video] });
  const detected = await detectBookingVideos(deps, "booking-1");
  const row = store.rows.get(detected.added[0].id)!;
  const outcome = await processUpload(deps, row, Date.now() + 60_000);
  assert.equal(outcome.result, "deferred");
  assert.equal(fake.starts, 0);
  assert.equal(store.rows.get(row.id)!.status, "pending");
  assert.equal(
    store.rows.get(row.id)!.nextAttemptAt?.toISOString(),
    new Date(NOW.getTime() + (SETTLE_MS - 60_000)).toISOString(),
  );
});

test("full upload in chunks", async () => {
  const bytes = new Uint8Array(25).map((_, i) => i + 1);
  const video = folderVideo("id:file", "Video.mov", bytes.length, { bytes });
  const { deps, fake, store } = setup({ videos: [video], chunkBytes: 10 });
  const detected = await detectBookingVideos(deps, "booking-1");
  const row = store.rows.get(detected.added[0].id)!;
  const outcome = await processUpload(deps, row, Date.now() + 60_000);
  assert.equal(outcome.result, "uploaded");
  assert.equal(fake.inserted, 1);
  assert.equal(fake.chunks, 3);

  const done = store.rows.get(row.id)!;
  assert.equal(done.status, "uploaded");
  assert.equal(done.youtubeVideoId, "fake_1");
  assert.equal(done.youtubeUrl, "https://youtu.be/fake_1");
  assert.equal(done.youtubePrivacy, "unlisted");
  assert.equal(done.uploadedBytes, 25);
  assert.equal(done.sessionUrl, null);
  assert.equal(done.thumbnailStatus, "set");
  assert.equal(done.leaseUntil, null);
  assert.equal(done.lastError, null);
  assert.deepEqual(fake.videos.get("fake_1")!.bytes, bytes);
  assert.equal(fake.thumbnails.has("fake_1"), true);
});

test("resume after deadline completes with one inserted upload", async () => {
  const bytes = new Uint8Array(25).map((_, i) => i + 1);
  const video = folderVideo("id:file", "Video.mov", bytes.length, { bytes });
  const { deps, fake, source, store } = setup({ videos: [video], chunkBytes: 10 });

  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;

  const realDateNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  const originalRead = source.readRange.bind(source);
  let reads = 0;
  source.readRange = async (fileId, start, end) => {
    const chunk = await originalRead(fileId, start, end);
    reads++;
    if (reads === 1) clock += 1000;
    return chunk;
  };
  try {
    const row = store.rows.get(rowId)!;
    const partial = await processUpload(deps, row, clock + 500);
    assert.equal(partial.result, "partial");
    assert.equal(fake.chunks, 1);
    assert.equal(fake.inserted, 0);
    const open = store.rows.get(rowId)!;
    assert.equal(open.status, "uploading");
    assert.ok(open.sessionUrl);
    assert.equal(open.uploadedBytes, 10);
  } finally {
    Date.now = realDateNow;
  }

  const summary = await runUploads(deps, { deadline: Date.now() + 60_000 });
  assert.equal(summary.claimed, 1);
  assert.equal(summary.outcomes[0].result, "uploaded");
  assert.equal(fake.inserted, 1);
  assert.equal(fake.chunks, 3);
  const done = store.rows.get(rowId)!;
  assert.equal(done.status, "uploaded");
  assert.equal(done.youtubeVideoId, "fake_1");
  assert.equal(done.uploadedBytes, 25);
});

test("crash after final chunk recovers via querySession without re-upload", async () => {
  const bytes = new Uint8Array(12).map((_, i) => i + 50);
  const video = folderVideo("id:file", "Video.mov", bytes.length, { bytes });
  const { deps, fake, store } = setup({ videos: [video], chunkBytes: 8 });
  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;
  const row = store.rows.get(rowId)!;

  const originalUpdate = store.update.bind(store);
  let shouldThrow = true;
  store.update = async (id, patch) => {
    if (shouldThrow && patch.status === "uploaded" && patch.youtubeVideoId) {
      shouldThrow = false;
      throw new Error("simulated crash before saving");
    }
    return originalUpdate(id, patch);
  };

  await assert.rejects(() => processUpload(deps, row, Date.now() + 60_000), /simulated crash/);
  assert.equal(fake.inserted, 1);
  assert.equal(fake.chunks, 2);
  const crashed = store.rows.get(rowId)!;
  assert.equal(crashed.status, "uploading");
  assert.equal(crashed.youtubeVideoId, null);
  assert.ok(crashed.sessionUrl);

  const summary = await runUploads(deps, { deadline: Date.now() + 60_000 });
  assert.equal(summary.outcomes[0].result, "uploaded");
  assert.equal(fake.inserted, 1);
  assert.equal(fake.chunks, 2);
  const done = store.rows.get(rowId)!;
  assert.equal(done.status, "uploaded");
  assert.equal(done.youtubeVideoId, "fake_1");
  assert.equal(done.sessionUrl, null);
});

test("retry on a row with a video id never uploads again", async () => {
  const b = testBooking();
  const store = createMemoryStore({
    bookings: [b],
    rows: [
      {
        id: "row-1",
        bookingId: b.id,
        dropboxFileId: "id:file",
        contentHash: "h",
        fileName: "Video.mov",
        sizeBytes: 10,
        status: "failed",
        errorKind: "other",
        lastError: "old error",
        youtubeVideoId: "dQw4w9WgXcQ",
        youtubeUrl: youtubeUrl("dQw4w9WgXcQ"),
        requestedPrivacy: "unlisted",
        privacyCheckedAt: NOW,
      } as YouTubeUpload,
    ],
  });
  const fake = createFakeYouTube();
  const deps = createFakeDeps({ store, source: createFakeSource({}), youtube: fake });

  const retried = await retryUpload(deps, "row-1");
  assert.equal(retried?.status, "uploaded");
  assert.equal(retried?.errorKind, null);
  assert.equal(retried?.lastError, null);
  assert.equal(retried?.privacyCheckedAt, null);

  const summary = await runUploads(deps, { deadline: Date.now() + 60_000 });
  assert.equal(summary.claimed, 0);
  assert.equal(fake.inserted, 0);

  const direct = await processUpload(deps, store.rows.get("row-1")!, Date.now() + 60_000);
  assert.equal(direct.result, "uploaded");
  assert.equal(fake.inserted, 0);
  assert.equal(store.rows.get("row-1")!.youtubeVideoId, "dQw4w9WgXcQ");
});

test("retry for a failed thumbnail re-runs only the thumbnail step", async () => {
  const bytes = new Uint8Array(8).fill(7);
  const video = folderVideo("id:file", "Video.mov", bytes.length, { bytes });
  const { deps, fake, store } = setup({
    videos: [video],
    fakeOpts: { thumbnailError: new Error("thumbnail rejected") },
  });
  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;
  const first = await processUpload(deps, store.rows.get(rowId)!, Date.now() + 60_000);
  assert.equal(first.result, "uploaded");
  assert.equal(store.rows.get(rowId)!.thumbnailStatus, "failed");
  assert.equal(fake.inserted, 1);

  const retried = await retryUpload(deps, rowId);
  assert.equal(retried?.status, "pending");
  assert.equal(retried?.thumbnailStatus, null);

  // Retry allows the thumbnail now; no new session/upload.
  const retryFake = createFakeYouTube();
  deps.youtube = retryFake;
  const summary = await runUploads(deps, { deadline: Date.now() + 60_000 });
  assert.equal(summary.claimed, 1);
  assert.equal(summary.outcomes[0].result, "uploaded");
  assert.equal(store.rows.get(rowId)!.status, "uploaded");
  assert.equal(store.rows.get(rowId)!.thumbnailStatus, "set");
  assert.equal(retryFake.inserted, 0);
  assert.equal(fake.inserted, 1);
});

test("quota error retries at next quota reset without incrementing attempts", async () => {
  const video = folderVideo("id:file", "Video.mov", 10, { bytes: new Uint8Array(10) });
  const { deps, fake, store } = setup({ videos: [video], fakeOpts: { quotaOnStart: true } });
  const detected = await detectBookingVideos(deps, "booking-1");
  const row = store.rows.get(detected.added[0].id)!;
  const outcome = await processUpload(deps, row, Date.now() + 60_000);
  assert.equal(outcome.result, "retrying");
  const updated = store.rows.get(row.id)!;
  assert.equal(updated.status, "pending");
  assert.equal(updated.attempts, 0);
  assert.equal(updated.errorKind, "quota");
  assert.equal(updated.nextAttemptAt?.toISOString(), nextQuotaReset(NOW).toISOString());
  assert.match(updated.lastError ?? "", /quota/i);
  assert.equal(fake.starts, 1);
});

test("five transient errors fail the row", async () => {
  const video = folderVideo("id:file", "Video.mov", 10, { bytes: new Uint8Array(10) });
  const { deps, fake, store } = setup({
    videos: [video],
    fakeOpts: {
      failAt: {
        call: "putChunk",
        n: 1,
        every: true,
        error: new YouTubeError("temporary network trouble", "other", true),
      },
    },
  });
  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;
  const outcomes: UploadOutcome[] = [];
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const row = store.rows.get(rowId)!;
    outcomes.push(await processUpload(deps, row, Date.now() + 60_000));
  }
  assert.deepEqual(
    outcomes.map((o) => o.result),
    ["retrying", "retrying", "retrying", "retrying", "failed"],
  );
  const final = store.rows.get(rowId)!;
  assert.equal(final.status, "failed");
  assert.equal(final.attempts, 5);
  assert.equal(final.errorKind, "other");
  assert.equal(final.lastError, "temporary network trouble");
  assert.ok(final.sessionUrl);
  assert.equal(fake.inserted, 0);
});

test("auth and missing-file failures are terminal", async () => {
  const video = folderVideo("id:auth", "Video.mov", 10, { bytes: new Uint8Array(10) });
  const authSetup = setup({
    videos: [video],
    fakeOpts: {
      failAt: {
        call: "startSession",
        n: 1,
        every: true,
        error: new YouTubeError("YouTube sign-in expired", "auth", false),
      },
    },
  });
  const authDetect = await detectBookingVideos(authSetup.deps, "booking-1");
  const authOutcome = await processUpload(
    authSetup.deps,
    authSetup.store.rows.get(authDetect.added[0].id)!,
    Date.now() + 60_000,
  );
  assert.equal(authOutcome.result, "failed");
  const authRow = authSetup.store.rows.get(authDetect.added[0].id)!;
  assert.equal(authRow.status, "failed");
  assert.equal(authRow.errorKind, "auth");
  assert.equal(authRow.attempts, 0);

  const missingSetup = setup({ videos: [video] });
  const missingDetect = await detectBookingVideos(missingSetup.deps, "booking-1");
  asFakeSource(missingSetup.source).remove("id:auth");
  const missingOutcome = await processUpload(
    missingSetup.deps,
    missingSetup.store.rows.get(missingDetect.added[0].id)!,
    Date.now() + 60_000,
  );
  assert.equal(missingOutcome.result, "failed");
  const missingRow = missingSetup.store.rows.get(missingDetect.added[0].id)!;
  assert.equal(missingRow.status, "failed");
  assert.equal(missingRow.errorKind, "missing");
  assert.equal(
    missingRow.lastError,
    "The video is no longer in Dropbox (moved out of the gallery folder or deleted)",
  );
});

test("replaced mid-upload becomes ignored", async () => {
  const video = folderVideo("id:file", "Video.mov", 20, { bytes: new Uint8Array(20) });
  const { deps, fake, source, store } = setup({ videos: [video], chunkBytes: 10 });
  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;

  // Open an upload session without finishing (deadline already passed).
  const partial = await processUpload(deps, store.rows.get(rowId)!, Date.now() - 1);
  assert.equal(partial.result, "partial");
  const open = store.rows.get(rowId)!;
  assert.equal(open.status, "uploading");
  assert.ok(open.sessionUrl);
  assert.equal(fake.inserted, 0);

  source.replace("id:file", {
    contentHash: "hash-new-export",
    size: 22,
    serverModified: OLD_MODIFIED,
  });
  const outcome = await processUpload(deps, open, Date.now() + 60_000);
  assert.equal(outcome.result, "ignored");
  const row = store.rows.get(rowId)!;
  assert.equal(row.status, "ignored");
  assert.equal(row.sessionUrl, null);
  assert.equal(
    row.lastError,
    "Replaced by a newer export mid-upload; the new version uploads separately",
  );
  assert.equal(fake.inserted, 0);

  // The next detect adds the new version separately.
  const detectedAgain = await detectBookingVideos(deps, "booking-1");
  assert.equal(detectedAgain.added.length, 1);
  assert.equal(detectedAgain.superseded.length, 0);
  assert.equal(detectedAgain.added[0].contentHash, "hash-new-export");
});

test("too_large fails before uploading", async () => {
  const hugeSize = MAX_YOUTUBE_BYTES + 1024 ** 3;
  const b = testBooking();
  const store = createMemoryStore({
    bookings: [b],
    rows: [
      {
        id: "row-huge",
        bookingId: b.id,
        dropboxFileId: "id:huge",
        contentHash: "huge-hash",
        fileName: "Video.mov",
        sizeBytes: hugeSize,
      } as YouTubeUpload,
    ],
  });
  const source: VideoSourceLike = {
    listFolderVideos: async () => [],
    stat: async () => ({
      exists: true,
      name: "Video.mov",
      size: hugeSize,
      contentHash: "huge-hash",
      serverModified: OLD_MODIFIED,
    }),
    readRange: async () => new Uint8Array(0),
    heroImage: async () => null,
  };
  const fake = createFakeYouTube();
  const deps = createFakeDeps({ store, source, youtube: fake });
  const outcome = await processUpload(deps, store.rows.get("row-huge")!, Date.now() + 60_000);
  assert.equal(outcome.result, "failed");
  const row = store.rows.get("row-huge")!;
  assert.equal(row.status, "failed");
  assert.equal(row.errorKind, "too_large");
  assert.match(row.lastError ?? "", /is over YouTube's 256 GB limit/);
  assert.equal(fake.starts, 0);
});

test("privacy lock is recorded and checkPrivacy fixes it when allowed", async () => {
  let nowDate = NOW;
  const bytes = new Uint8Array(8).fill(3);
  const video = folderVideo("id:file", "Video.mov", 8, { bytes });
  const { deps, fake, store } = setup({
    videos: [video],
    privacy: "unlisted",
    fakeOpts: { privacyResult: "private" },
    now: () => nowDate,
  });
  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;
  const outcome = await processUpload(deps, store.rows.get(rowId)!, Date.now() + 60_000);
  assert.equal(outcome.result, "uploaded");
  const locked = store.rows.get(rowId)!;
  assert.equal(locked.status, "uploaded");
  assert.equal(locked.youtubePrivacy, "private");
  assert.equal(locked.requestedPrivacy, "unlisted");
  assert.match(locked.lastError ?? "", /YouTube set this video to private; asked for unlisted/);
  assert.match(locked.lastError ?? "", /unaudited API project keeps uploads private/);

  nowDate = new Date(NOW.getTime() + 7 * 60 * 60 * 1000);
  const result = await checkPrivacy(deps);
  assert.deepEqual(result, { checked: 1, fixed: 1, deleted: 0 });
  const fixed = store.rows.get(rowId)!;
  assert.equal(fixed.youtubePrivacy, "unlisted");
  assert.equal(fixed.lastError, null);
  assert.equal(fixed.errorKind, null);
  assert.equal(fake.videoPrivacy.get("fake_1"), "unlisted");
});

test("checkPrivacy handles immutable privacy and deleted videos", async () => {
  let nowDate = NOW;
  const video = folderVideo("id:file", "Video.mov", 8, { bytes: new Uint8Array(8) });
  const s = setup({
    videos: [video],
    privacy: "unlisted",
    fakeOpts: { privacyResult: "private", privacyImmutable: true },
    now: () => nowDate,
  });
  const d = await detectBookingVideos(s.deps, "booking-1");
  const rowId = d.added[0].id;
  await processUpload(s.deps, s.store.rows.get(rowId)!, Date.now() + 60_000);
  nowDate = new Date(NOW.getTime() + 7 * 60 * 60 * 1000);
  const result = await checkPrivacy(s.deps);
  assert.deepEqual(result, { checked: 1, fixed: 0, deleted: 0 });
  const row = s.store.rows.get(rowId)!;
  assert.equal(row.youtubePrivacy, "private");
  assert.match(row.lastError ?? "", /YouTube set this video to private/);

  // Deleted video.
  const s2 = setup({ videos: [video], fakeOpts: { privacyResult: "private" } });
  const d2 = await detectBookingVideos(s2.deps, "booking-1");
  const id2 = d2.added[0].id;
  await processUpload(s2.deps, s2.store.rows.get(id2)!, Date.now() + 60_000);
  s2.fake.deleteVideo("fake_1");
  await s2.store.update(id2, { privacyCheckedAt: null });
  const deleted = await checkPrivacy(s2.deps);
  assert.deepEqual(deleted, { checked: 1, fixed: 0, deleted: 1 });
  const deletedRow = s2.store.rows.get(id2)!;
  assert.equal(deletedRow.youtubePrivacy, null);
  assert.equal(deletedRow.errorKind, "missing");
  assert.equal(deletedRow.lastError, "The video was deleted on YouTube");
  assert.equal(deletedRow.status, "uploaded");
});

test("attachExistingVideo validates and links a pasted video", async () => {
  const b = testBooking();
  const store = createMemoryStore({
    bookings: [b],
    rows: [
      {
        id: "row-1",
        bookingId: b.id,
        dropboxFileId: "id:file",
        contentHash: "h",
        fileName: "Video.mov",
        sizeBytes: 100,
        status: "failed",
        errorKind: "other",
        lastError: "boom",
        sessionUrl: "fake-session-1",
        uploadedBytes: 40,
      } as YouTubeUpload,
    ],
  });
  const deps = createFakeDeps({
    store,
    source: createFakeSource({}),
    youtube: createFakeYouTube(),
    now: () => NOW,
  });

  await assert.rejects(
    () => attachExistingVideo(deps, "row-1", "https://vimeo.com/12345678901"),
    /Not a YouTube link/,
  );

  const attached = await attachExistingVideo(
    deps,
    "row-1",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  );
  assert.equal(attached.status, "uploaded");
  assert.equal(attached.manual, true);
  assert.equal(attached.youtubeVideoId, "dQw4w9WgXcQ");
  assert.equal(attached.youtubeUrl, "https://youtu.be/dQw4w9WgXcQ");
  assert.equal(attached.sessionUrl, null);
  assert.equal(attached.errorKind, null);
  assert.equal(attached.lastError, null);
  assert.equal(isLinkVisibleToAgent(attached), true);

  // Same id is idempotent, a different id is refused.
  await attachExistingVideo(deps, "row-1", "dQw4w9WgXcQ");
  await assert.rejects(
    () => attachExistingVideo(deps, "row-1", "https://youtu.be/aaaaaaaaaaa"),
    /different YouTube video/,
  );
  assert.equal(store.rows.get("row-1")!.youtubeVideoId, "dQw4w9WgXcQ");
});

test("ignoreUpload and retryUpload work for pending, ignored and uploaded rows", async () => {
  const bytes = new Uint8Array(6).fill(2);
  const video = folderVideo("id:file", "Video.mov", bytes.length, { bytes });
  const { deps, fake, store } = setup({ videos: [video] });
  const detected = await detectBookingVideos(deps, "booking-1");
  const rowId = detected.added[0].id;

  const ignored = await ignoreUpload(deps, rowId);
  assert.equal(ignored?.status, "ignored");
  assert.equal(ignored?.leaseUntil, null);

  const retried = await retryUpload(deps, rowId);
  assert.equal(retried?.status, "pending");
  assert.equal(retried?.attempts, 0);
  assert.equal(retried?.nextAttemptAt, null);
  assert.equal(retried?.errorKind, null);
  assert.equal(retried?.lastError, null);

  // Upload then ignore should throw.
  await processUpload(deps, store.rows.get(rowId)!, Date.now() + 60_000);
  assert.equal(fake.inserted, 1);
  await assert.rejects(() => ignoreUpload(deps, rowId), /Already on YouTube/);

  // A row with a session but no video id retries as uploading.
  store.rows.set("row-session", {
    ...store.rows.get(rowId)!,
    id: "row-session",
    status: "failed",
    youtubeVideoId: null,
    youtubeUrl: null,
    sessionUrl: "fake-session-existing",
    attempts: 3,
    nextAttemptAt: new Date(NOW.getTime() + 60_000),
    errorKind: "other",
    lastError: "x",
  });
  const withSession = await retryUpload(deps, "row-session");
  assert.equal(withSession?.status, "uploading");
  assert.equal(withSession?.attempts, 0);
  assert.equal(withSession?.nextAttemptAt, null);
  assert.equal(await retryUpload(deps, "does-not-exist"), null);
  assert.equal(await ignoreUpload(deps, "does-not-exist"), null);
});

test("runSweep detects, uploads, checks privacy and tolerates detection errors", async () => {
  const bytes1 = new Uint8Array(16).fill(1);
  const bytes2 = new Uint8Array(8).fill(2);
  const { deps, fake, store } = setup({
    videos: [
      folderVideo("id:one", "Video.mov", 16, { bytes: bytes1 }),
      folderVideo("id:two", "Social.mov", 8, { bytes: bytes2 }),
    ],
    chunkBytes: 8,
  });
  const summary = await runSweep(deps, {
    deadline: Date.now() + 60_000,
    since: new Date("2026-12-01T00:00:00.000Z"),
  });
  assert.equal(summary.bookings, 1);
  assert.equal(summary.detected, 2);
  assert.equal(summary.uploads.claimed, 2);
  assert.equal(fake.inserted, 2);
  assert.equal(store.rows.size, 2);

  // Second sweep uploads nothing new.
  const again = await runSweep(deps, {
    deadline: Date.now() + 60_000,
    since: new Date("2026-12-01T00:00:00.000Z"),
  });
  assert.equal(again.detected, 0);
  assert.equal(again.uploads.claimed, 0);
  assert.equal(fake.inserted, 2);

  // A detection failure for one booking doesn't stop the rest.
  const b1 = testBooking({ id: "b1", dropboxFolderLink: FOLDER });
  const b2 = testBooking({ id: "b2", dropboxFolderLink: "https://dropbox/other" });
  const multiStore = createMemoryStore({
    bookings: [b1, b2],
    sweepIds: ["b1", "b2"],
  });
  const multiSource = createFakeSource({
    [FOLDER]: [folderVideo("id:b1", "Video.mov", 4, { bytes: new Uint8Array(4) })],
    "https://dropbox/other": [
      folderVideo("id:b2", "Video.mov", 4, { bytes: new Uint8Array(4) }),
    ],
  });
  const listOriginal = multiSource.listFolderVideos.bind(multiSource);
  let listingCalls = 0;
  multiSource.listFolderVideos = async (link) => {
    listingCalls++;
    if (link === FOLDER) throw new Error("Dropbox folder blocked");
    return listOriginal(link);
  };
  const multiFake = createFakeYouTube();
  const multiDeps = createFakeDeps({
    store: multiStore,
    source: multiSource,
    youtube: multiFake,
    now: () => NOW,
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const multi = await runSweep(multiDeps, {
      deadline: Date.now() + 60_000,
      since: new Date("2026-12-01T00:00:00.000Z"),
    });
    assert.equal(multi.bookings, 2);
    assert.equal(multi.detected, 1);
    assert.equal(listingCalls, 2);
    assert.equal(multiFake.inserted, 1);
  } finally {
    console.error = originalError;
  }
});

test("fake YouTube rejects gap and overlap chunks", async () => {
  const fake = createFakeYouTube();
  const meta = {
    title: "T",
    description: "D",
    privacy: "unlisted" as YouTubePrivacy,
    tags: [],
  };
  const url = await fake.startSession(meta, 10, "video/mp4");
  await fake.putChunk(url, new Uint8Array(4), 0, 10);
  await assert.rejects(
    () => fake.putChunk(url, new Uint8Array(2), 6, 10),
    /gap in chunk upload/,
  );
  await assert.rejects(
    () => fake.putChunk(url, new Uint8Array(2), 2, 10),
    /overlap in chunk upload/,
  );
  const progress = await fake.putChunk(url, new Uint8Array(6), 4, 10);
  assert.deepEqual(progress, { done: true, videoId: "fake_1", privacy: "unlisted" });
  assert.equal(fake.inserted, 1);
});

test("fake source counts reads and defaults deterministic bytes", async () => {
  const video = folderVideo("id:file", "Video.mov", 12);
  const { deps, source, fake, store } = setup({ videos: [video], chunkBytes: 5 });
  const detected = await detectBookingVideos(deps, "booking-1");
  await processUpload(deps, store.rows.get(detected.added[0].id)!, Date.now() + 60_000);
  assert.equal(source.reads, 3);
  assert.equal(source.readCount, 3);
  assert.equal(source.readRanges.length, 3);
  assert.deepEqual(
    source.readRanges.map((r) => [r.start, r.end]),
    [
      [0, 5],
      [5, 10],
      [10, 12],
    ],
  );
  assert.equal(fake.videos.get("fake_1")!.bytes.length, 12);
  // Explicit bytes replace the default content.
  const explicit = new Uint8Array([1, 2, 3, 4]);
  const explicitSource = createFakeSource({
    [FOLDER]: [folderVideo("id:explicit", "Video.mov", 4, { bytes: explicit })],
  });
  assert.deepEqual(await explicitSource.readRange("id:explicit", 0, 4), explicit);
  // Unknown file stat/read.
  assert.deepEqual(await explicitSource.stat("id:nope"), { exists: false });
  await assert.rejects(() => explicitSource.readRange("id:nope", 0, 1), /no file/);
});

test("a replaced file keeps the video its finished session already made", async () => {
  const bytes = new Uint8Array(12).map((_, i) => i + 7);
  const video = folderVideo("id:file", "Video.mov", bytes.length, { bytes });
  const { deps, fake, source, store } = setup({ videos: [video], chunkBytes: 8 });
  const rowId = (await detectBookingVideos(deps, "booking-1")).added[0].id;

  // YouTube finishes, then the run dies before saving the id.
  const originalUpdate = store.update.bind(store);
  let shouldThrow = true;
  store.update = async (id, patch) => {
    if (shouldThrow && patch.status === "uploaded" && patch.youtubeVideoId) {
      shouldThrow = false;
      throw new Error("simulated crash before saving");
    }
    return originalUpdate(id, patch);
  };
  await assert.rejects(() => processUpload(deps, store.rows.get(rowId)!, Date.now() + 60_000), /simulated crash/);

  // Lukas re-exports before the next run.
  source.replace("id:file", { contentHash: "hash-new-export", size: 20, serverModified: OLD_MODIFIED });
  const outcome = await processUpload(deps, store.rows.get(rowId)!, Date.now() + 60_000);
  assert.equal(outcome.result, "uploaded");
  const row = store.rows.get(rowId)!;
  assert.equal(row.status, "uploaded");
  assert.equal(row.youtubeVideoId, "fake_1");
  assert.equal(fake.inserted, 1);
});

test("a session that stops taking chunks backs off instead of spinning", async () => {
  const video = folderVideo("id:file", "Video.mov", 40);
  const { deps, fake, store } = setup({ videos: [video], chunkBytes: 8 });
  const rowId = (await detectBookingVideos(deps, "booking-1")).added[0].id;
  let calls = 0;
  fake.putChunk = async () => {
    calls++;
    return { done: false, received: 0 };
  };
  const outcome = await processUpload(deps, store.rows.get(rowId)!, Date.now() + 60_000);
  assert.equal(outcome.result, "retrying");
  assert.equal(calls, 3);
  const row = store.rows.get(rowId)!;
  assert.equal(row.attempts, 1);
  assert.equal(row.errorKind, "other");
  assert.ok(row.sessionUrl, "keeps the session so the retry resumes");
});
