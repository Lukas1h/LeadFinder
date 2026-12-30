import { NextResponse } from "next/server";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, max, or } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  bookings,
  bridgeEvents,
  galleryViews,
  imessageMessages,
  imessageOutbox,
  listings,
  messagePresets,
  messageSends,
  portfolioEvents,
  portfolioLinks,
  portfolioSessions,
  reminders,
  replyRuns,
  youtubeUploads,
  type PaidVia,
} from "@/db/schema";
import { requireAppAuth } from "@/lib/appApiAuth";
import { groupBookings, loadBookingsWithDetails } from "@/app/booked/data";
import { parseUserAgent } from "@/lib/galleryViews";
import type { RenderedCandidate, RenderedReplyStep } from "@/lib/autoReply/types";
import { PORTFOLIO_LINK_PLACEHOLDER } from "@/lib/messageTemplate";
import { PORTFOLIO_EVENT_LABELS } from "@/lib/portfolioEvents";
import { portfolioUrl } from "@/lib/portfolioLink";
import { formatDuration } from "@/lib/bridgeEvents";

/**
 * One glance at everything that has actually happened lately, for the
 * assistant's periodic check-ins — no pipeline, follow-up feeds or reply
 * triage here, by design. The activity other pages already track, in one
 * place:
 *
 * - contact history: agent_interactions (calls, texts, emails, in person)
 * - message history: message_sends (sent, and separately, responded)
 * - client-gallery history: gallery_views (opens, downloads, invoice views,
 *   staging requests; link-preview fetchers filtered out, as on the
 *   gallery-visits route)
 * - portfolio-page history: portfolio_sessions (a visit, with time on page
 *   and scroll) and portfolio_events (save_contact, book_shoot, …)
 * - booking milestones: shot, invoice sent, paid, completed
 * - auto-reply lifecycle: reply_runs joined to the outbox rows and messages
 *   they produced (scheduled, sent, cancelled, needs attention, and a failed
 *   outbox row whose run itself didn't fail)
 * - bridge events: bridge_events (Bluetooth drops/reconnects and bridge
 *   restarts from the map bridge heartbeats, phone-hub alerts, Bluetooth-line
 *   alerts, and the nightly sms.db text check). Brief (< 60 s) Bluetooth drops
 *   collapse to one item per line per Pacific day; an agent filter leaves
 *   bridge events out entirely because they aren't agent activity.
 *
 * Plus an `attention` section for the things that stall without a nudge and
 * that the activity alone doesn't surface: invoices out but not paid (with
 * each job's last gallery view, so "has she even looked?" is answered in the
 * same call), jobs shot but not invoiced yet, auto-reply runs currently
 * flagged for Lukas, the latest nightly text check per phone when it found
 * missing texts or failed, and failed or stalled YouTube uploads. Open
 * reminders are included for the same reason.
 *
 * Read-only. Nothing here sends, schedules or otherwise contacts anyone.
 *
 * Each section is capped at 50 items (the timeline is those sections
 * combined, newest 200), matching the other app-API routes' caps — this
 * is a glance feed, not a full export.
 *
 * Query params:
 * - `days` (default 14, clamped 1–90): how far back the activity window goes.
 *   Attention items are not windowed: an unpaid invoice from a month ago
 *   is still unpaid.
 * - `agent` (optional): a name fragment, matched case-insensitively, to
 *   narrow every section to one agent — e.g. `?agent=Melissa` when checking
 *   on one client's payment and gallery views. Bridge events are omitted.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;
const SECTION_LIMIT = 50;
const TIMELINE_LIMIT = 200;

type ActivityItem = {
  kind: string;
  at: Date | null;
  agentId: string | null;
  agentName: string | null;
  bookingId: string | null;
  listingId: string | null;
  title: string;
  detail: string | null;
  /** Auto-reply items only: the reply_runs row this event belongs to. */
  runId?: string;
  /** Auto-reply items only: the phone/handle the reply goes to. */
  handle?: string;
  /** A "scheduled" item's exact send instant (reply_runs.scheduled_for). */
  sendAt?: Date | null;
  /** Auto-reply items only: the messages exactly as they (will) send, one per text/email. */
  parts?: string[];
  /** booking_paid items only: how it was paid. */
  paidVia?: PaidVia | null;
};

function item(
  kind: string,
  at: Date | null,
  agentId: string | null,
  agentName: string | null,
  bookingId: string | null,
  listingId: string | null,
  title: string,
  detail: string | null = null,
): ActivityItem {
  return { kind, at, agentId, agentName, bookingId, listingId, title, detail };
}

/** reply_runs.candidates as stored: rendered steps only (lib/autoReply/dispatch.ts reads it the same way). */
function parseCandidates(value: unknown): RenderedCandidate[] {
  if (Array.isArray(value)) return value as RenderedCandidate[];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as RenderedCandidate[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The exact messages of a rendered text step, mirroring dispatch.ts: parts
 * when the run has them, else the old joined-text split on blank lines.
 */
function stepParts(step: Extract<RenderedReplyStep, { type: "text" }>): string[] {
  const parts = (step as { parts?: unknown }).parts;
  if (Array.isArray(parts)) {
    const clean = parts.filter((part): part is string => typeof part === "string" && !!part.trim());
    if (clean.length > 0) return clean;
  }
  if (typeof step.text !== "string") return [];
  return step.text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * What the chosen candidate sends, in order: every text step's parts, plus an
 * "Email: {subject}" line per email step. The stored PORTFOLIO_LINK_PLACEHOLDER
 * sentinel is shown as the agent's current page URL when they have one, else
 * as the words the renderer itself uses for a preview ("your portfolio link");
 * this feed is read-only and never creates the page a send would create.
 */
function autoReplyMessages(run: { chosenIndex: number | null; candidates: unknown }, agentUrl: string | null): string[] {
  const candidates = parseCandidates(run.candidates);
  const chosen = run.chosenIndex == null ? null : candidates[run.chosenIndex] ?? null;
  if (!chosen) return [];
  const link = agentUrl ?? "your portfolio link";
  const messages: string[] = [];
  for (const step of chosen.steps) {
    if (step.type === "text") {
      for (const part of stepParts(step)) messages.push(part.split(PORTFOLIO_LINK_PLACEHOLDER).join(link));
    } else if (step.type === "email") {
      messages.push(`Email: ${step.subject}`);
    }
  }
  return messages;
}

/** Newest-first, inside the `days` window, capped like every other section. */
function capItems(list: ActivityItem[], since: Date): ActivityItem[] {
  return list
    .filter((e) => e.at != null && e.at >= since)
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
    .slice(0, SECTION_LIMIT);
}

function daysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY_MS));
}

function location(city: string | null, region: string | null, country: string | null): string | null {
  return [city, region, country && country !== "US" ? country : null].filter(Boolean).join(", ") || null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const PACIFIC_DAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** YYYY-MM-DD in America/Los_Angeles, for collapsing Bluetooth blips per local day. */
function pacificDay(at: Date): string {
  const parts = PACIFIC_DAY_FORMAT.formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The sms_sync timeline detail: missing agent texts as `Jane Doe ← "…"`, else the event's own detail. */
function smsSyncDetail(data: unknown, fallback: string | null): string | null {
  const missing = asRecord(data)?.missing;
  if (!Array.isArray(missing) || missing.length === 0) return fallback;
  const parts: string[] = [];
  for (const raw of missing) {
    const row = asRecord(raw);
    if (!row) continue;
    const name = typeof row.agentName === "string" && row.agentName ? row.agentName : row.handle;
    const who = typeof name === "string" && name ? name : "Agent";
    const arrow = row.direction === "out" ? "→" : "←";
    const text = typeof row.text === "string" ? row.text.slice(0, 60) : "";
    parts.push(`${who} ${arrow} "${text}"`);
  }
  return parts.length > 0 ? parts.join("; ") : fallback;
}

function interactionChannelLabel(channel: string): string {
  if (channel === "instagram_dm") return "Instagram DM";
  if (channel === "in_person") return "in-person";
  return channel;
}

export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const rawDays = url.searchParams.get("days");
  const parsedDays = rawDays == null ? NaN : Number(rawDays);
  const days = Number.isFinite(parsedDays) ? Math.min(MAX_DAYS, Math.max(1, Math.floor(parsedDays))) : DEFAULT_DAYS;
  const agentFilter = url.searchParams.get("agent")?.trim() || null;
  const since = new Date(Date.now() - days * DAY_MS);
  const now = new Date();

  // An agent filter narrows by the agent row's name wherever a section has
  // one. Gallery views and bookings only know a contact agent, so they
  // filter through the booking's contact; portfolio activity through the
  // link's agent.
  const agentNameMatches = (name: string | null) =>
    !agentFilter || (name ?? "").toLowerCase().includes(agentFilter.toLowerCase());

  const [
    interactionRows,
    sendRows,
    galleryRows,
    sessionRows,
    eventRows,
    bookingDetails,
    reminderRows,
    lastGalleryRows,
    replyRunRows,
    flaggedRunRows,
    bridgeEventRows,
  ] = await Promise.all([
    db
      .select({
        id: agentInteractions.id,
        agentId: agentInteractions.agentId,
        agentName: agents.name,
        listingId: agentInteractions.listingId,
        address: listings.address,
        channel: agentInteractions.channel,
        direction: agentInteractions.direction,
        outcome: agentInteractions.outcome,
        note: agentInteractions.note,
        occurredAt: agentInteractions.occurredAt,
      })
      .from(agentInteractions)
      .leftJoin(agents, eq(agents.id, agentInteractions.agentId))
      .leftJoin(listings, eq(listings.id, agentInteractions.listingId))
      .where(gte(agentInteractions.occurredAt, since))
      .orderBy(desc(agentInteractions.occurredAt))
      .limit(SECTION_LIMIT * 2),
    db
      .select({
        id: messageSends.id,
        agentId: messageSends.agentId,
        agentName: agents.name,
        listingId: messageSends.listingId,
        address: listings.address,
        presetName: messagePresets.name,
        channel: messageSends.channel,
        sentAt: messageSends.sentAt,
        respondedAt: messageSends.respondedAt,
        result: messageSends.result,
      })
      .from(messageSends)
      .leftJoin(agents, eq(agents.id, messageSends.agentId))
      .leftJoin(listings, eq(listings.id, messageSends.listingId))
      .leftJoin(messagePresets, eq(messagePresets.id, messageSends.presetId))
      .where(or(gte(messageSends.sentAt, since), gte(messageSends.respondedAt, since)))
      .orderBy(desc(messageSends.sentAt))
      .limit(SECTION_LIMIT * 2),
    db
      .select({
        id: galleryViews.id,
        bookingId: galleryViews.bookingId,
        event: galleryViews.event,
        detail: galleryViews.detail,
        at: galleryViews.at,
        city: galleryViews.city,
        region: galleryViews.region,
        country: galleryViews.country,
        userAgent: galleryViews.userAgent,
        address: bookings.address,
        bookingCity: bookings.city,
        contactAgentId: bookings.contactAgentId,
        contactName: agents.name,
        listingAddress: listings.address,
      })
      .from(galleryViews)
      .innerJoin(bookings, eq(bookings.id, galleryViews.bookingId))
      .leftJoin(agents, eq(agents.id, bookings.contactAgentId))
      .leftJoin(listings, eq(listings.id, bookings.listingId))
      .where(gte(galleryViews.at, since))
      .orderBy(desc(galleryViews.at))
      .limit(SECTION_LIMIT * 3),
    db
      .select({
        id: portfolioSessions.id,
        linkId: portfolioSessions.linkId,
        agentId: portfolioLinks.agentId,
        agentName: agents.name,
        startedAt: portfolioSessions.startedAt,
        lastSeenAt: portfolioSessions.lastSeenAt,
        activeSeconds: portfolioSessions.activeSeconds,
        maxScrollPct: portfolioSessions.maxScrollPct,
        city: portfolioSessions.city,
        region: portfolioSessions.region,
        country: portfolioSessions.country,
      })
      .from(portfolioSessions)
      .innerJoin(portfolioLinks, eq(portfolioLinks.id, portfolioSessions.linkId))
      .leftJoin(agents, eq(agents.id, portfolioLinks.agentId))
      .where(gte(portfolioSessions.lastSeenAt, since))
      .orderBy(desc(portfolioSessions.lastSeenAt))
      .limit(SECTION_LIMIT),
    db
      .select({
        id: portfolioEvents.id,
        linkId: portfolioEvents.linkId,
        agentId: portfolioLinks.agentId,
        agentName: agents.name,
        event: portfolioEvents.event,
        detail: portfolioEvents.detail,
        at: portfolioEvents.at,
      })
      .from(portfolioEvents)
      .innerJoin(portfolioLinks, eq(portfolioLinks.id, portfolioEvents.linkId))
      .leftJoin(agents, eq(agents.id, portfolioLinks.agentId))
      .where(gte(portfolioEvents.at, since))
      .orderBy(desc(portfolioEvents.at))
      .limit(SECTION_LIMIT),
    loadBookingsWithDetails(),
    db
      .select({
        id: reminders.id,
        title: reminders.title,
        date: reminders.date,
        time: reminders.time,
        agentId: reminders.agentId,
        agentName: agents.name,
        bookingId: reminders.bookingId,
      })
      .from(reminders)
      .leftJoin(agents, eq(agents.id, reminders.agentId))
      .where(isNull(reminders.completedAt))
      .orderBy(reminders.date),
    // Last gallery activity per booking, for the waiting-for-payment section.
    db
      .select({
        bookingId: galleryViews.bookingId,
        lastViewAt: max(galleryViews.at),
      })
      .from(galleryViews)
      .groupBy(galleryViews.bookingId),
    // Auto-reply lifecycle: every run touched inside the window, by any of its
    // three timestamps (a run created before it can still be scheduled now).
    // Do_NOT_CONTACT, shadow and awaiting-approval runs have nothing to show
    // on the timeline and are filtered out below.
    db
      .select({
        id: replyRuns.id,
        status: replyRuns.status,
        mode: replyRuns.mode,
        handle: replyRuns.handle,
        agentId: replyRuns.agentId,
        agentName: agents.name,
        candidates: replyRuns.candidates,
        chosenIndex: replyRuns.chosenIndex,
        flagReason: replyRuns.flagReason,
        scheduledFor: replyRuns.scheduledFor,
        decidedAt: replyRuns.decidedAt,
        createdAt: replyRuns.createdAt,
      })
      .from(replyRuns)
      .leftJoin(agents, eq(agents.id, replyRuns.agentId))
      .where(
        or(
          gte(replyRuns.createdAt, since),
          gte(replyRuns.decidedAt, since),
          gte(replyRuns.scheduledFor, since),
        ),
      )
      .orderBy(desc(replyRuns.createdAt))
      .limit(SECTION_LIMIT * 4),
    // Currently flagged runs, for the attention section. Not windowed: a reply
    // that still needs Lukas does not stop needing him after a fortnight.
    db
      .select({
        id: replyRuns.id,
        agentId: replyRuns.agentId,
        agentName: agents.name,
        handle: replyRuns.handle,
        mode: replyRuns.mode,
        flagReason: replyRuns.flagReason,
        decidedAt: replyRuns.decidedAt,
        scheduledFor: replyRuns.scheduledFor,
      })
      .from(replyRuns)
      .leftJoin(agents, eq(agents.id, replyRuns.agentId))
      .where(eq(replyRuns.status, "flagged"))
      .orderBy(desc(replyRuns.decidedAt), desc(replyRuns.createdAt))
      .limit(SECTION_LIMIT),
    db
      .select({
        id: bridgeEvents.id,
        kind: bridgeEvents.kind,
        severity: bridgeEvents.severity,
        at: bridgeEvents.at,
        lineId: bridgeEvents.lineId,
        phoneId: bridgeEvents.phoneId,
        title: bridgeEvents.title,
        detail: bridgeEvents.detail,
        data: bridgeEvents.data,
      })
      .from(bridgeEvents)
      .where(gte(bridgeEvents.at, since))
      .orderBy(desc(bridgeEvents.at))
      .limit(1000),
  ]);

  const youtubeFailed = agentFilter
    ? []
    : (
        await db
          .select({
            id: youtubeUploads.id,
            bookingId: youtubeUploads.bookingId,
            listingAddress: listings.address,
            bookingAddress: bookings.address,
            fileName: youtubeUploads.fileName,
            status: youtubeUploads.status,
            errorKind: youtubeUploads.errorKind,
            lastError: youtubeUploads.lastError,
            updatedAt: youtubeUploads.updatedAt,
          })
          .from(youtubeUploads)
          .leftJoin(bookings, eq(bookings.id, youtubeUploads.bookingId))
          .leftJoin(listings, eq(listings.id, bookings.listingId))
          .where(
            or(
              eq(youtubeUploads.status, "failed"),
              // On YouTube but not as asked (e.g. locked private), or deleted there.
              and(eq(youtubeUploads.status, "uploaded"), isNotNull(youtubeUploads.lastError)),
              and(
                inArray(youtubeUploads.status, ["pending", "uploading"]),
                isNotNull(youtubeUploads.errorKind),
                lt(youtubeUploads.updatedAt, new Date(now.getTime() - 60 * 60 * 1000)),
              ),
            ),
          )
          .orderBy(desc(youtubeUploads.updatedAt))
          .limit(20)
      ).map((r) => ({
        id: r.id,
        bookingId: r.bookingId,
        address: r.listingAddress ?? r.bookingAddress ?? "",
        fileName: r.fileName,
        status: r.status,
        errorKind: r.errorKind,
        lastError: r.lastError,
        updatedAt: r.updatedAt,
      }));

  const gallery = galleryRows
    .map((r) => ({ r, ua: parseUserAgent(r.userAgent) }))
    .filter(({ ua }) => !ua.isPreview)
    .filter(({ r }) => agentNameMatches(r.contactName))
    .slice(0, SECTION_LIMIT)
    .map(({ r, ua }) => ({
      id: r.id,
      bookingId: r.bookingId,
      address: r.listingAddress ?? r.address ?? r.bookingCity,
      contactAgentId: r.contactAgentId,
      contactName: r.contactName,
      event: r.event,
      detail: r.detail,
      at: r.at,
      location: location(r.city, r.region, r.country),
      device: ua.device,
      browser: ua.browser,
    }));

  const interactions = interactionRows.filter((r) => agentNameMatches(r.agentName)).slice(0, SECTION_LIMIT);
  const sends = sendRows.filter((r) => agentNameMatches(r.agentName)).slice(0, SECTION_LIMIT);
  const sessions = sessionRows.filter((r) => agentNameMatches(r.agentName)).slice(0, SECTION_LIMIT);
  const portfolioEventsList = eventRows.filter((r) => agentNameMatches(r.agentName)).slice(0, SECTION_LIMIT);

  const { waiting, editing } = groupBookings(bookingDetails);
  const lastGalleryByBooking = new Map(lastGalleryRows.map((r) => [r.bookingId, r]));
  // The most recent gallery event per waiting booking, so "invoice_view"
  // vs a plain view is visible, not just the timestamp.
  const waitingIds = waiting.map((b) => b.id);
  const latestGalleryEvents =
    waitingIds.length > 0
      ? await db
          .select({ bookingId: galleryViews.bookingId, event: galleryViews.event, at: galleryViews.at })
          .from(galleryViews)
          .where(inArray(galleryViews.bookingId, waitingIds))
          .orderBy(desc(galleryViews.at))
      : [];
  const latestGalleryEventByBooking = new Map<string, string>();
  for (const r of latestGalleryEvents) {
    if (!latestGalleryEventByBooking.has(r.bookingId)) latestGalleryEventByBooking.set(r.bookingId, r.event);
  }
  const waitingForPayment = waiting
    .filter((b) => agentNameMatches(b.contactName))
    .map((b) => {
      const lastGallery = lastGalleryByBooking.get(b.id);
      const total = b.lineItems.reduce((sum, li) => sum + li.amount, 0);
      return {
        bookingId: b.id,
        address: b.address,
        city: b.city,
        contactAgentId: b.contactAgentId,
        contactName: b.contactName,
        total,
        invoiceSentAt: b.invoiceSentAt,
        daysWaiting: b.invoiceSentAt ? daysBetween(b.invoiceSentAt, now) : null,
        paidAt: b.paidAt,
        titusStatus: b.titusStatus,
        titusApplication: b.titusApplication,
        lastGalleryViewAt: lastGallery?.lastViewAt ?? null,
        lastGalleryEvent: latestGalleryEventByBooking.get(b.id) ?? null,
        daysSinceLastGalleryView:
          lastGallery?.lastViewAt != null ? daysBetween(lastGallery.lastViewAt, now) : null,
      };
    })
    .sort((a, b) => (b.daysWaiting ?? 0) - (a.daysWaiting ?? 0));
  const editingList = editing
    .filter((b) => agentNameMatches(b.contactName))
    .map((b) => ({
      bookingId: b.id,
      address: b.address,
      city: b.city,
      contactAgentId: b.contactAgentId,
      contactName: b.contactName,
      total: b.lineItems.reduce((sum, li) => sum + li.amount, 0),
      shotAt: b.shotAt,
      daysSinceShot: b.shotAt ? daysBetween(b.shotAt, now) : null,
    }))
    .sort((a, b) => (b.daysSinceShot ?? 0) - (a.daysSinceShot ?? 0));
  const titusList = bookingDetails
    .filter(
      (b) =>
        b.paidAt == null &&
        (b.titusApplication === "under_review" || b.titusApplication === "denied"),
    )
    .filter((b) => agentNameMatches(b.contactName))
    .map((b) => ({
      bookingId: b.id,
      address: b.address ?? b.city ?? "",
      city: b.city,
      contactAgentId: b.contactAgentId,
      contactName: b.contactName,
      total: b.lineItems.reduce((sum, li) => sum + li.amount, 0),
      titusApplication: b.titusApplication,
      titusStatus: b.titusStatus,
      invoiceSentAt: b.invoiceSentAt,
    }));
  const openReminders = reminderRows
    .filter((r) => agentNameMatches(r.agentName))
    .map((r) => ({ ...r, overdue: r.date < now.toISOString().slice(0, 10) }));

  // Auto-reply lifecycle, all derived from reply_runs and the rows it wrote:
  // no extra storage. Runs are read first so the outbox rows and portfolio
  // links can be fetched for exactly those runs/agents.
  const autoRuns = replyRunRows.filter((r) => agentNameMatches(r.agentName));
  const autoRunIds = autoRuns.map((r) => r.id);
  const outboxRows =
    autoRunIds.length > 0
      ? await db
          .select({
            id: imessageOutbox.id,
            replyRunId: imessageOutbox.replyRunId,
            status: imessageOutbox.status,
            error: imessageOutbox.error,
            createdAt: imessageOutbox.createdAt,
            sentAt: imessageOutbox.sentAt,
          })
          .from(imessageOutbox)
          .where(inArray(imessageOutbox.replyRunId, autoRunIds))
      : [];
  const autoOutboxIds = outboxRows.map((r) => r.id);
  // When each outbox row's outbound messages actually landed, from the Mac's
  // own Messages database (the bridge's ingest) — the truest send time there is.
  const messageTimes =
    autoOutboxIds.length > 0
      ? await db
          .select({ outboxId: imessageMessages.outboxId, lastSentAt: max(imessageMessages.sentAt) })
          .from(imessageMessages)
          .where(and(inArray(imessageMessages.outboxId, autoOutboxIds), eq(imessageMessages.direction, "out")))
          .groupBy(imessageMessages.outboxId)
      : [];
  const autoAgentIds = [...new Set(autoRuns.map((r) => r.agentId).filter((id): id is string => !!id))];
  const portfolioRows =
    autoAgentIds.length > 0
      ? await db
          .select({ agentId: portfolioLinks.agentId, slug: portfolioLinks.slug, createdAt: portfolioLinks.createdAt })
          .from(portfolioLinks)
          .where(inArray(portfolioLinks.agentId, autoAgentIds))
          .orderBy(desc(portfolioLinks.createdAt), desc(portfolioLinks.id))
      : [];
  // Newest page per agent, the same one a send would put in the text
  // (lib/portfolioLink.ts newestPortfolioLinkForAgent).
  const portfolioUrlByAgent = new Map<string, string>();
  for (const row of portfolioRows) {
    if (row.agentId && !portfolioUrlByAgent.has(row.agentId)) portfolioUrlByAgent.set(row.agentId, portfolioUrl(row.slug));
  }
  const lastMessageAtByOutbox = new Map<string, Date>();
  for (const row of messageTimes) {
    if (row.outboxId && row.lastSentAt) lastMessageAtByOutbox.set(row.outboxId, row.lastSentAt);
  }
  const outboxByRun = new Map<string, typeof outboxRows>();
  for (const row of outboxRows) {
    if (!row.replyRunId) continue;
    const list = outboxByRun.get(row.replyRunId);
    if (list) list.push(row);
    else outboxByRun.set(row.replyRunId, [row]);
  }

  const autoReplyScheduled: ActivityItem[] = [];
  const autoReplySent: ActivityItem[] = [];
  const autoReplyAttention: ActivityItem[] = [];
  const autoReplyCancelled: ActivityItem[] = [];
  const autoReplySendFailed: ActivityItem[] = [];
  const autoRunById = new Map(autoRuns.map((r) => [r.id, r]));

  for (const run of autoRuns) {
    const rows = outboxByRun.get(run.id) ?? [];
    const name = run.agentName ?? run.handle;
    const messages = autoReplyMessages(run, run.agentId ? portfolioUrlByAgent.get(run.agentId) ?? null : null);
    const parts = messages.length > 0 ? messages : undefined;
    const detail = messages.length > 0 ? messages.join("\n\n") : null;
    const shared = { runId: run.id, handle: run.handle, parts };

    // A run that was committed to sending and then sent, failed or was
    // cancelled still shows the moment it was scheduled. For a still-queued
    // run decided_at IS that moment (approveRun / trigger's live decision);
    // dispatch overwrites decided_at with the terminal transition later, so a
    // finished run uses its first outbox row (the first dispatch attempt,
    // seconds after the decision) and only then decided_at/created_at.
    if (run.scheduledFor) {
      const firstOutboxAt = rows.reduce<Date | null>(
        (earliest, row) => (!earliest || row.createdAt < earliest ? row.createdAt : earliest),
        null,
      );
      const scheduledAt =
        run.status === "scheduled" ? run.decidedAt ?? run.createdAt : firstOutboxAt ?? run.decidedAt ?? run.createdAt;
      autoReplyScheduled.push({
        ...item("auto_reply_scheduled", scheduledAt, run.agentId, run.agentName, null, null, `Auto reply scheduled · ${name}`, detail),
        ...shared,
        // The exact instant it goes out — only while it is still queued.
        // Dispatch's claim overwrites scheduled_for with its 2-minute lease on
        // the runs it has touched, so a finished run's original instant is
        // gone: it gets no sendAt rather than a wrong one (its sent item's
        // `at` is when it actually went).
        sendAt: run.status === "scheduled" ? run.scheduledFor : null,
      });
    }

    if (run.status === "sent") {
      // Latest outbound message this run's own outbox rows produced, else the
      // bridge's own row sent_at, else dispatch's decided_at (written in the
      // same update that marked the run sent).
      let sentAt = rows.reduce<Date | null>(
        (latest, row) => {
          const at = lastMessageAtByOutbox.get(row.id) ?? row.sentAt ?? null;
          return at && (!latest || at > latest) ? at : latest;
        },
        null,
      );
      sentAt ??= run.decidedAt ?? run.createdAt;
      autoReplySent.push({
        ...item("auto_reply_sent", sentAt, run.agentId, run.agentName, null, null, `Auto reply sent · ${name}`, detail),
        ...shared,
      });
    }

    if (run.status === "flagged" || run.status === "failed") {
      autoReplyAttention.push({
        ...item(
          "auto_reply_attention",
          run.decidedAt ?? run.createdAt,
          run.agentId,
          run.agentName,
          null,
          null,
          `Auto reply needs you · ${name}`,
          run.flagReason ?? (run.status === "failed" ? "The send failed." : "Flagged for Lukas."),
        ),
        ...shared,
      });
    }

    if (run.status === "cancelled") {
      autoReplyCancelled.push({
        ...item(
          "auto_reply_cancelled",
          run.decidedAt ?? run.createdAt,
          run.agentId,
          run.agentName,
          null,
          null,
          `Auto reply cancelled · ${name}`,
          run.flagReason ?? "Cancelled before sending.",
        ),
        ...shared,
      });
    }
  }

  // A failed outbox row is only its own event when the run it belongs to did
  // not itself fail: a failed run's attention item already says what broke,
  // and repeating the row error would be the same news twice. Repeats of the
  // same error within one run collapse to the newest row.
  const seenFailures = new Set<string>();
  for (const row of outboxRows) {
    if (row.status !== "failed" || !row.replyRunId) continue;
    const run = autoRunById.get(row.replyRunId);
    if (!run || run.status === "failed") continue;
    const error = row.error ?? "The send failed.";
    const key = `${run.id}:${error}`;
    if (seenFailures.has(key)) continue;
    seenFailures.add(key);
    const name = run.agentName ?? run.handle;
    autoReplySendFailed.push({
      ...item(
        "auto_reply_send_failed",
        row.sentAt ?? row.createdAt,
        run.agentId,
        run.agentName,
        null,
        null,
        `Auto reply step failed · ${name}`,
        error,
      ),
      runId: run.id,
      handle: run.handle,
      parts: autoReplyMessages(run, run.agentId ? portfolioUrlByAgent.get(run.agentId) ?? null : null),
    });
  }

  const flaggedReplies = flaggedRunRows
    .filter((r) => agentNameMatches(r.agentName))
    .slice(0, SECTION_LIMIT)
    .map((r) => ({
      runId: r.id,
      agentId: r.agentId,
      agentName: r.agentName,
      handle: r.handle,
      mode: r.mode,
      reason: r.flagReason,
      flaggedAt: r.decidedAt,
      daysSinceFlagged: r.decidedAt ? daysBetween(r.decidedAt, now) : null,
      scheduledFor: r.scheduledFor,
    }));

  // Hardware/bridge history: brief Bluetooth drops collapse per line per
  // Pacific day; everything else is one item per event. An agent filter omits
  // the whole section since none of it is agent activity.
  const bridgeTimeline: ActivityItem[] = [];
  if (!agentFilter) {
    const blipGroups = new Map<
      string,
      { lineName: string; count: number; newestAt: Date; longestSec: number }
    >();
    for (const row of bridgeEventRows) {
      if (row.kind === "bt_drop" && row.severity === "info") {
        const lineName = row.title.split(": ")[0] || "Line";
        const key = `${row.lineId ?? lineName}\u0000${pacificDay(row.at)}`;
        const rawDuration = asRecord(row.data)?.durationSec;
        const durationSec = typeof rawDuration === "number" && Number.isFinite(rawDuration) ? rawDuration : 0;
        const group = blipGroups.get(key);
        if (!group) {
          blipGroups.set(key, { lineName, count: 1, newestAt: row.at, longestSec: durationSec });
        } else {
          group.count++;
          if (row.at > group.newestAt) group.newestAt = row.at;
          if (durationSec > group.longestSec) group.longestSec = durationSec;
        }
        continue;
      }
      const detail = row.kind === "sms_sync" ? smsSyncDetail(row.data, row.detail) : row.detail;
      bridgeTimeline.push(item(`bridge_${row.kind}`, row.at, null, null, null, null, row.title, detail));
    }
    for (const group of blipGroups.values()) {
      bridgeTimeline.push(
        item(
          "bridge_bt_blips",
          group.newestAt,
          null,
          null,
          null,
          null,
          `${group.lineName}: ${group.count} brief Bluetooth blip(s) (longest ${formatDuration(group.longestSec)})`,
          null,
        ),
      );
    }
  }

  // Per phone, the latest nightly text check inside 48 h, only when it needs
  // attention (missing texts or a failed check).
  const textCheck: { phoneId: string; at: Date; title: string; detail: string | null; missing: unknown }[] = [];
  if (!agentFilter) {
    const cutoff48 = now.getTime() - 48 * 60 * 60 * 1000;
    const seenPhones = new Set<string>();
    for (const row of bridgeEventRows) {
      if (row.kind !== "sms_sync" || !row.phoneId) continue;
      if (row.at.getTime() < cutoff48 || seenPhones.has(row.phoneId)) continue;
      seenPhones.add(row.phoneId);
      if (row.severity !== "warn" && row.severity !== "error") continue;
      textCheck.push({
        phoneId: row.phoneId,
        at: row.at,
        title: row.title,
        detail: row.detail,
        missing: asRecord(row.data)?.missing,
      });
    }
  }

  // One timeline, newest first, across every history source.
  const timeline: ActivityItem[] = [
    ...capItems(autoReplyScheduled, since),
    ...capItems(autoReplySent, since),
    ...capItems(autoReplyAttention, since),
    ...capItems(autoReplyCancelled, since),
    ...capItems(autoReplySendFailed, since),
    ...interactions.map((r) =>
      item(
        "interaction",
        r.occurredAt,
        r.agentId,
        r.agentName,
        null,
        r.listingId,
        `${r.direction === "inbound" ? "Inbound" : "Outbound"} ${interactionChannelLabel(r.channel)}${r.outcome ? ` · ${r.outcome}` : ""} · ${r.agentName ?? "unknown agent"}`,
        r.address ?? r.note,
      ),
    ),
    ...sends.flatMap((r) => {
      const out = [
        item(
          "message_sent",
          r.sentAt,
          r.agentId,
          r.agentName,
          null,
          r.listingId,
          `${r.channel === "email" ? "Email" : "Text"} sent · ${r.agentName ?? "unknown agent"}${r.presetName ? ` · ${r.presetName}` : ""}`,
          r.address,
        ),
      ];
      if (r.respondedAt && r.respondedAt >= since) {
        out.push(
          item(
            "message_responded",
            r.respondedAt,
            r.agentId,
            r.agentName,
            null,
            r.listingId,
            `Reply · ${r.agentName ?? "unknown agent"}${r.result !== "pending" ? ` · ${r.result}` : ""}`,
            r.address,
          ),
        );
      }
      return out;
    }),
    ...gallery.map((r) =>
      item(
        "gallery",
        r.at,
        r.contactAgentId,
        r.contactName,
        r.bookingId,
        null,
        `Gallery ${r.event.replaceAll("_", " ")} · ${r.address ?? "unknown job"}`,
        [r.contactName, r.location, `${r.device} · ${r.browser}`, r.detail].filter(Boolean).join(" · ") || null,
      ),
    ),
    ...sessions.map((r) =>
      item(
        "portfolio_session",
        r.lastSeenAt,
        r.agentId,
        r.agentName,
        null,
        null,
        `Portfolio page viewed · ${r.agentName ?? "unknown agent"}`,
        [
          r.activeSeconds ? `${r.activeSeconds}s active` : null,
          r.maxScrollPct ? `${r.maxScrollPct}% scrolled` : null,
          location(r.city, r.region, r.country),
        ]
          .filter(Boolean)
          .join(" · ") || null,
      ),
    ),
    ...portfolioEventsList.map((r) =>
      item(
        "portfolio_event",
        r.at,
        r.agentId,
        r.agentName,
        null,
        null,
        `Portfolio · ${PORTFOLIO_EVENT_LABELS[r.event] ?? r.event.replaceAll("_", " ")} · ${r.agentName ?? "unknown agent"}`,
        r.detail,
      ),
    ),
    ...bookingDetails.flatMap((b) => {
      if (!agentNameMatches(b.contactName)) return [];
      const address = b.address ?? b.city ?? "unknown job";
      const events: ActivityItem[] = [];
      if (b.shotAt && b.shotAt >= since)
        events.push(item("booking_shot", b.shotAt, b.contactAgentId, b.contactName, b.id, b.listingId, `Shot · ${address}`));
      if (b.invoiceSentAt && b.invoiceSentAt >= since)
        events.push(
          item("booking_invoiced", b.invoiceSentAt, b.contactAgentId, b.contactName, b.id, b.listingId, `Invoice sent · ${address}`),
        );
      if (b.paidAt && b.paidAt >= since)
        events.push({
          ...item("booking_paid", b.paidAt, b.contactAgentId, b.contactName, b.id, b.listingId, `Paid${b.paidVia === "titus" ? " via Titus (pay at close)" : b.paidVia === "square" ? " via Square" : ""} · ${address}`),
          paidVia: b.paidVia ?? null,
        });
      if (b.completedAt && b.completedAt >= since)
        events.push(
          item("booking_completed", b.completedAt, b.contactAgentId, b.contactName, b.id, b.listingId, `Completed · ${address}`),
        );
      return events;
    }),
    ...bridgeTimeline,
  ]
    .filter((e) => e.at != null && e.at >= since)
    .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
    .slice(0, TIMELINE_LIMIT);

  const counts = new Map<string, number>();
  for (const e of timeline) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);

  return NextResponse.json({
    generatedAt: now.toISOString(),
    windowDays: days,
    since: since.toISOString(),
    agentFilter,
    counts: Object.fromEntries(counts),
    timeline,
    sections: {
      interactions: interactions.map((r) => ({
        id: r.id,
        agentId: r.agentId,
        agentName: r.agentName,
        listingId: r.listingId,
        address: r.address,
        channel: r.channel,
        direction: r.direction,
        outcome: r.outcome,
        note: r.note,
        occurredAt: r.occurredAt,
      })),
      messageSends: sends.map((r) => ({
        id: r.id,
        agentId: r.agentId,
        agentName: r.agentName,
        listingId: r.listingId,
        address: r.address,
        presetName: r.presetName,
        channel: r.channel,
        sentAt: r.sentAt,
        respondedAt: r.respondedAt,
        result: r.result,
      })),
      galleryViews: gallery,
      portfolioSessions: sessions,
      portfolioEvents: portfolioEventsList,
      bridgeEvents: agentFilter
        ? []
        : bridgeEventRows.slice(0, SECTION_LIMIT).map((row) => ({
            id: row.id,
            kind: row.kind,
            severity: row.severity,
            at: row.at,
            lineId: row.lineId,
            phoneId: row.phoneId,
            title: row.title,
            detail: row.detail,
            data: row.data,
          })),
    },
    attention: {
      waitingForPayment,
      editing: editingList,
      titus: titusList,
      openReminders,
      flaggedReplies,
      textCheck,
      youtubeFailed,
    },
  });
}
