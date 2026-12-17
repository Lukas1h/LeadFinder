/**
 * On-demand screenshots of inbox threads, taken on the line's real iPhone.
 *
 * The web inbox creates a pending row here; the phone hub (bridge/hub/)
 * claims it from the /api/hub/v1/report reply on its next 60 s poll, drives
 * Messages open on the thread through WebDriverAgent, and posts the PNG back
 * to /api/hub/v1/screenshot-result. So a screenshot normally lands within
 * ~1–2 minutes of asking. A request the hub never picks up (phone unplugged,
 * WDA down) expires to failed after PENDING_TTL_MS, checked lazily on every
 * read/list. Completed rows are pruned after a week when a new request is
 * created.
 */
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { db } from "@/db";
import { imessageLines, phones, screenshotRequests, type ScreenshotRequest } from "@/db/schema";

/** How long a request may sit pending before it is failed as timed out. */
export const SCREENSHOT_PENDING_TTL_MS = 10 * 60_000;
/** Completed screenshots are deleted once older than this (on the next create). */
const COMPLETED_KEEP_MS = 7 * 24 * 60 * 60_000;
/** Sanity cap on the base64 PNG the hub posts back. */
export const SCREENSHOT_IMAGE_MAX_CHARS = 8_000_000;
/** How many pending requests one hub report may carry. */
const PENDING_PER_REPORT = 20;

export type ScreenshotStatus = "pending" | "done" | "failed";

export interface ThreadScreenshot {
  id: string;
  status: ScreenshotStatus;
  error: string | null;
  /** `data:image/png;base64,…` when done, else null. */
  imageDataUrl: string | null;
}

function errorText(err: unknown, max = 300): string {
  return String(err instanceof Error ? err.message : (err ?? "unknown error"))
    .split("\n")[0]
    .slice(0, max);
}

/** Fail pending requests past the TTL (lazy expiry, called on reads). */
async function expireStalePending(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - SCREENSHOT_PENDING_TTL_MS);
  await db
    .update(screenshotRequests)
    .set({ status: "failed", error: "timed out waiting for the phone hub", completedAt: now })
    .where(and(eq(screenshotRequests.status, "pending"), lt(screenshotRequests.createdAt, cutoff)));
}

/** Delete completed screenshots older than the keep window. */
async function pruneCompleted(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - COMPLETED_KEEP_MS);
  await db
    .delete(screenshotRequests)
    .where(
      and(
        inArray(screenshotRequests.status, ["done", "failed"]),
        lt(screenshotRequests.completedAt, cutoff)
      )
    );
}

/** Queue a screenshot of one thread. Throws with a readable message on bad input. */
export async function createThreadScreenshot(lineId: string, handle: string): Promise<{ id: string }> {
  const cleanHandle = String(handle ?? "").trim();
  if (!lineId) throw new Error("line is required");
  if (!cleanHandle || cleanHandle.length > 200) throw new Error("handle is required");

  const [line] = await db.select({ id: imessageLines.id }).from(imessageLines).where(eq(imessageLines.id, lineId));
  if (!line) throw new Error("line not found");

  await expireStalePending();
  await pruneCompleted();

  const [row] = await db
    .insert(screenshotRequests)
    .values({ lineId, handle: cleanHandle, status: "pending" })
    .returning({ id: screenshotRequests.id });
  return { id: row.id };
}

function toThreadScreenshot(row: ScreenshotRequest): ThreadScreenshot {
  return {
    id: row.id,
    status: (row.status === "done" || row.status === "failed" ? row.status : "pending") as ScreenshotStatus,
    error: row.error,
    imageDataUrl: row.status === "done" && row.imageBase64 ? `data:image/png;base64,${row.imageBase64}` : null,
  };
}

/** One request's state for the inbox's polling. Null when the id is unknown. */
export async function getThreadScreenshot(id: string): Promise<ThreadScreenshot | null> {
  if (!id) return null;
  await expireStalePending();
  const [row] = await db.select().from(screenshotRequests).where(eq(screenshotRequests.id, id));
  return row ? toThreadScreenshot(row) : null;
}

export interface PendingScreenshot {
  id: string;
  lineId: string;
  handle: string;
}

/** Pending requests for the given lines, oldest first (the hub report reply). */
export async function listPendingThreadScreenshots(lineIds: string[]): Promise<PendingScreenshot[]> {
  if (lineIds.length === 0) return [];
  await expireStalePending();
  const rows = await db
    .select({ id: screenshotRequests.id, lineId: screenshotRequests.lineId, handle: screenshotRequests.handle })
    .from(screenshotRequests)
    .where(and(eq(screenshotRequests.status, "pending"), inArray(screenshotRequests.lineId, lineIds)))
    .orderBy(asc(screenshotRequests.createdAt))
    .limit(PENDING_PER_REPORT);
  return rows;
}

/**
 * Records the hub's result. Only a pending row transitions; a repeat result
 * for an already-completed row is ignored (the hub may retry its POST).
 * Returns false when the id is unknown.
 */
export async function completeThreadScreenshot(
  id: string,
  result: { ok: boolean; imageBase64?: string | null; error?: string | null; phoneId?: string | null }
): Promise<boolean> {
  if (!id) return false;
  const now = new Date();
  // The hub's phone id should exist (it came from our own report reply), but
  // never let a stale id break recording the result on the FK.
  let phoneId: string | null = result.phoneId ?? null;
  if (phoneId) {
    const [phone] = await db.select({ id: phones.id }).from(phones).where(eq(phones.id, phoneId));
    if (!phone) phoneId = null;
  }
  const updated = await db
    .update(screenshotRequests)
    .set({
      status: result.ok ? "done" : "failed",
      imageBase64: result.ok ? (result.imageBase64 ?? null) : null,
      error: result.ok ? null : (result.error ? errorText(result.error) : "screenshot failed"),
      phoneId,
      completedAt: now,
    })
    .where(and(eq(screenshotRequests.id, id), eq(screenshotRequests.status, "pending")))
    .returning({ id: screenshotRequests.id });
  if (updated.length > 0) return true;

  const [row] = await db.select({ id: screenshotRequests.id }).from(screenshotRequests).where(eq(screenshotRequests.id, id));
  return !!row;
}
