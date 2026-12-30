import { randomBytes } from "crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  agentDashboards,
  agents,
  bookingLineItems,
  bookingMedia,
  bookingRequests,
  bookings,
  listings,
  portfolioLinks,
  type Agent,
  type BookingMedia,
  type DashboardAgentDetails,
} from "@/db/schema";
import {
  badgeForStage,
  type DashboardAddOn,
  type DashboardAgent,
  type DashboardBookingDetail,
  type DashboardBookingForm,
  type DashboardBookingSummary,
  type DashboardData,
  type DashboardKit,
  type DashboardKitPost,
} from "@/lib/agentDashboardTypes";
import type { BookingStage } from "@/lib/bookingStages";
import { listGalleryMedia } from "@/lib/dropbox";
import { loadVideoLinks } from "@/lib/youtube/links";
import { MarketIndex } from "@/lib/markets";
import { loadMarketDefs } from "@/lib/marketsData";
import type { PortfolioPrices } from "@/lib/portfolioPrices";
import { GALLERY_ORIGIN } from "@/lib/siteUrls";
import { pageFacts } from "@/lib/pageFacts";
import { resolveMenu, servicePrice, type PricingMenu } from "@/lib/pricingMenu";
import { DASHBOARD_BOOKING_DAYS_AHEAD, bookingFormDays, bookingToMenuService, type BookingService } from "@/lib/bookingRequests";
import { paymentActions } from "@/lib/titus/eligibility";
import { loadTitusStatus } from "@/lib/titus/store";
import { titusStateAllowedFor } from "@/lib/titus/service";
import type { PaidVia, TitusApplicationState, TitusCheckoutStatus } from "@/lib/titus/types";
import {
  LEGACY_PACKAGE_INCLUDES,
  buildBookingMenu,
  normalizeAddOnKey,
  postBookingAddOns,
  SOCIAL_KIT,
  type BookingAddOnKey,
  type BookingAddOnOption,
  type BookingMenu,
} from "@/lib/bookingMenu";
import { todayScheduleDate, toScheduleDateTime } from "@/lib/schedule";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RawKitPostDef {
  template?: unknown;
  image?: unknown;
  kind?: unknown;
  format?: unknown;
  width?: unknown;
  height?: unknown;
  text?: unknown;
  settings?: unknown;
}

export interface KitPostEdit {
  text?: Record<string, string>;
  caption?: string;
  /** Rendered JPEG of this post's edited text (Blob URL), when it has been saved. */
  imageUrl?: string;
}

/** The agent's private dashboard row, creating its token on first use. */
export async function getOrCreateAgentDashboard(agentId: string): Promise<{ token: string; url: string }> {
  const [existing] = await db
    .select({ token: agentDashboards.token })
    .from(agentDashboards)
    .where(eq(agentDashboards.agentId, agentId))
    .limit(1);

  let token = existing?.token ?? null;
  if (!token) {
    const fresh = randomBytes(18).toString("base64url"); // 24 URL-safe chars
    const [inserted] = await db
      .insert(agentDashboards)
      .values({ agentId, token: fresh })
      .onConflictDoNothing()
      .returning({ token: agentDashboards.token });
    if (inserted?.token) {
      token = inserted.token;
    } else {
      // Lost an insert race, or the token collided with an existing row.
      const [again] = await db
        .select({ token: agentDashboards.token })
        .from(agentDashboards)
        .where(eq(agentDashboards.agentId, agentId))
        .limit(1);
      if (!again) throw new Error("Could not create the agent dashboard");
      token = again.token;
    }
  }

  return { token, url: `${GALLERY_ORIGIN}/a/${token}` };
}

export async function touchDashboardView(token: string): Promise<void> {
  if (!token) return;
  await db.update(agentDashboards).set({ lastViewedAt: new Date() }).where(eq(agentDashboards.token, token));
}

function cleanString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Dashboard details over the agent row (null fields fall back). */
export function effectiveDashboardAgent(
  details: DashboardAgentDetails | null | undefined,
  agent: Pick<Agent, "name" | "phone" | "brokerage" | "headshotUrl" | "licenseNumber"> | null | undefined,
): DashboardAgent {
  return {
    name: cleanString(details?.name) ?? cleanString(agent?.name) ?? "",
    phone: cleanString(details?.phone) ?? cleanString(agent?.phone),
    brokerage: cleanString(details?.brokerage) ?? cleanString(agent?.brokerage),
    license: cleanString(details?.license) ?? cleanString(agent?.licenseNumber),
    headshot: cleanString(details?.headshot) ?? cleanString(agent?.headshotUrl),
    logo: cleanString(details?.logo),
  };
}

function readTextMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

export function kitPostDefs(data: Record<string, unknown> | null | undefined): Record<string, RawKitPostDef> {
  const posts = (data as { posts?: unknown } | null | undefined)?.posts;
  if (!posts || typeof posts !== "object" || Array.isArray(posts)) return {};
  const out: Record<string, RawKitPostDef> = {};
  for (const [key, value] of Object.entries(posts as Record<string, unknown>)) {
    if (value && typeof value === "object" && !Array.isArray(value)) out[key] = value as RawKitPostDef;
  }
  return out;
}

const CAPTION_STOP_WORDS = new Set([
  "the",
  "and",
  "plus",
  "post",
  "posts",
  "story",
  "stories",
  "carousel",
  "with",
  "for",
  "from",
  "into",
  "this",
  "that",
]);

/**
 * kit.json captions are a flat array whose `post` label names the group
 * ("Just Listed (carousel, plus the story)"); the post keys carry the same
 * words ("1-listed-1-cover"). Match each caption to the first non-story post
 * whose key shares a meaningful word — so a carousel's caption lands on its
 * first slide only, and stories never get one.
 */
export function kitCaptionsByPost(posts: Record<string, RawKitPostDef>, rawCaptions: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(rawCaptions)) return out;
  const keys = Object.keys(posts);
  for (const raw of rawCaptions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const caption = raw as { post?: unknown; text?: unknown };
    if (typeof caption.text !== "string") continue;
    const label = typeof caption.post === "string" ? caption.post : "";
    const tokens = (label.replace(/\([^)]*\)/g, " ").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
      (token) => token.length >= 3 && !CAPTION_STOP_WORDS.has(token),
    );
    if (tokens.length === 0) continue;
    const matches = keys
      .filter((key) => {
        const def = posts[key];
        if (!def || def.format === "story") return false;
        if (out.has(key)) return false;
        const segments = key.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
        return tokens.some((token) => segments.includes(token));
      })
      // JSONB loses kit.json's key order, so pick the group's first slide by
      // key ("1-listed-1-cover" before "1-listed-2").
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const match = matches[0];
    if (match) out.set(match, caption.text);
  }
  return out;
}

/** Merge a post's original text/caption with the agent's saved edit. */
export function kitMergedPost(
  originalText: Record<string, string>,
  edit: KitPostEdit | undefined,
  baseCaption: string | null,
): { text: Record<string, string>; caption: string | null; edited: boolean } {
  const savedText: Record<string, string> = {};
  if (edit?.text && typeof edit.text === "object" && !Array.isArray(edit.text)) {
    for (const [key, value] of Object.entries(edit.text)) {
      if (key in originalText && typeof value === "string") savedText[key] = value;
    }
  }
  return {
    text: { ...originalText, ...savedText },
    caption: typeof edit?.caption === "string" ? edit.caption : baseCaption,
    edited: Object.keys(savedText).length > 0 || typeof edit?.caption === "string",
  };
}

function stripRelativePrefix(path: string): string {
  return path.replace(/^(?:\.\.?\/)+/, "").replace(/^\/+/, "");
}

function normalizeEdits(raw: BookingMedia["edits"]): Record<string, KitPostEdit> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, KitPostEdit> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as { text?: unknown; caption?: unknown; imageUrl?: unknown };
    const next: KitPostEdit = {};
    if (entry.text && typeof entry.text === "object" && !Array.isArray(entry.text)) {
      const text = readTextMap(entry.text);
      if (Object.keys(text).length > 0) next.text = text;
    }
    if (typeof entry.caption === "string") next.caption = entry.caption;
    if (typeof entry.imageUrl === "string" && entry.imageUrl) next.imageUrl = entry.imageUrl;
    if (next.text || typeof next.caption === "string" || typeof next.imageUrl === "string") out[key] = next;
  }
  return out;
}

export function buildKit(token: string, media: BookingMedia): DashboardKit {
  const defs = kitPostDefs(media.data);
  const captions = kitCaptionsByPost(defs, (media.data as { captions?: unknown } | null | undefined)?.captions);
  const edits = normalizeEdits(media.edits);
  const rawPrefix = media.blobPrefix ?? "";
  const prefix = rawPrefix && !rawPrefix.endsWith("/") ? `${rawPrefix}/` : rawPrefix;

  const rawOrder = (media.data as { postOrder?: unknown } | null | undefined)?.postOrder;
  const savedOrder = Array.isArray(rawOrder)
    ? rawOrder.filter((key): key is string => typeof key === "string" && key in defs)
    : [];
  const orderedKeys = [...savedOrder, ...Object.keys(defs).filter((key) => !savedOrder.includes(key))];

  const posts: DashboardKitPost[] = orderedKeys.map((key) => {
    const def = defs[key];
    const originalText = readTextMap(def.text);
    const format: DashboardKitPost["format"] = def.format === "story" ? "story" : "post";
    const baseCaption = format === "story" ? null : (captions.get(key) ?? null);
    const merged = kitMergedPost(originalText, edits[key], baseCaption);
    const imagePath = typeof def.image === "string" ? stripRelativePrefix(def.image) : "";
    const template = typeof def.template === "string" ? def.template : "";
    const width = typeof def.width === "number" && Number.isFinite(def.width) ? def.width : 1080;
    const height =
      typeof def.height === "number" && Number.isFinite(def.height) ? def.height : format === "story" ? 1920 : 1350;
    const kind = (typeof def.kind === "string" ? def.kind : "full") as DashboardKitPost["kind"];
    const editedImageUrl = typeof edits[key]?.imageUrl === "string" && edits[key]?.imageUrl ? edits[key]!.imageUrl! : null;
    return {
      key,
      kind,
      format,
      width,
      height,
      imageUrl: editedImageUrl ?? `${prefix}${imagePath}`,
      templateUrl: `/api/a/${token}/kit/${media.id}/${template
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`,
      text: merged.text,
      originalText,
      caption: merged.caption,
      edited: merged.edited,
    };
  });

  return { mediaId: media.id, posts };
}

const bookingSelect = {
  id: bookings.id,
  listingId: bookings.listingId,
  address: bookings.address,
  city: bookings.city,
  state: bookings.state,
  jobDate: bookings.jobDate,
  dateTentative: bookings.dateTentative,
  stage: bookings.stage,
  shotAt: bookings.shotAt,
  createdAt: bookings.createdAt,
  galleryToken: bookings.galleryToken,
  dropboxFolderLink: bookings.dropboxFolderLink,
  squareInvoiceUrl: bookings.squareInvoiceUrl,
  hidePayOnline: bookings.hidePayOnline,
  paidAt: bookings.paidAt,
  invoiceNumber: bookings.invoiceNumber,
  paidVia: bookings.paidVia,
  titusStatus: bookings.titusStatus,
  titusApplication: bookings.titusApplication,
  listingAddress: listings.address,
  listingCity: listings.city,
  listingState: listings.state,
};

type BookingJoinRow = {
  id: string;
  listingId: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  jobDate: Date | null;
  dateTentative: boolean;
  stage: BookingStage;
  shotAt: Date | null;
  createdAt: Date;
  galleryToken: string | null;
  dropboxFolderLink: string | null;
  squareInvoiceUrl: string | null;
  hidePayOnline: boolean;
  paidAt: Date | null;
  invoiceNumber: number | null;
  paidVia: PaidVia | null;
  titusStatus: TitusCheckoutStatus | null;
  titusApplication: TitusApplicationState | null;
  listingAddress: string | null;
  listingCity: string | null;
  listingState: string | null;
};

function summaryBase(row: BookingJoinRow): Omit<DashboardBookingSummary, "thumbUrl"> {
  const city = row.listingCity ?? row.city;
  const state = row.listingState ?? row.state;
  return {
    id: row.id,
    address: row.listingAddress ?? row.address ?? "",
    cityLine: [city, state].filter(Boolean).join(", "),
    jobDate: row.jobDate ? row.jobDate.toISOString() : null,
    dateTentative: row.dateTentative,
    stage: row.stage,
    badge: badgeForStage(row.stage),
  };
}

async function galleryFor(
  galleryToken: string | null,
  dropboxFolderLink: string | null,
): Promise<Awaited<ReturnType<typeof listGalleryMedia>>> {
  if (!galleryToken || !dropboxFolderLink) return { photos: [], videos: [] };
  try {
    return await listGalleryMedia(dropboxFolderLink);
  } catch (err) {
    console.error("agent dashboard: Dropbox folder listing failed", err);
    return { photos: [], videos: [] };
  }
}

function thumbUrlFor(galleryToken: string | null, photoName: string | undefined): string | null {
  if (!galleryToken || !photoName) return null;
  return `/api/gallery/${galleryToken}/thumbnail?name=${encodeURIComponent(photoName)}&size=w480h320`;
}

export type BookingAddOnBookingRow = {
  id: string;
  stage: BookingStage;
  createdAt: Date;
  address: string | null;
  city: string | null;
  state: string | null;
  listingAddress: string | null;
  listingCity: string | null;
  listingState: string | null;
};

type BookingAddOnRequestFacts = { packageKey: string | null; addOns: string[] | null; preferredDates?: string[] };
type BookingAddOnLineItemFacts = { description: string };
type BookingAddOnMediaFacts = { kind: string; status: string; data: Record<string, unknown> | null };

export interface BookingAddOnSelection {
  offered: BookingAddOnOption[];
  requested: Set<BookingAddOnKey>;
  addOns: DashboardAddOn[];
  included: { name: string; note: string }[];
}

/**
 * The booking menu a booking's page offers under "Add-ons": the same menu the
 * booking carousel showed, resolved for this booking's address and agent.
 */
export async function bookingAddOnMenu(
  row: Pick<BookingAddOnBookingRow, "address" | "city" | "state" | "listingAddress" | "listingCity" | "listingState">,
  agentId: string,
): Promise<BookingMenu> {
  const { resolveBookingPricing } = await import("@/lib/bookingRequests");
  // Just the street line (some rows hold the whole address), so the city is found.
  const street = (row.listingAddress ?? row.address ?? "").split(",")[0].trim() || "-";
  const city = row.listingCity ?? row.city ?? "";
  const state = row.listingState ?? row.state ?? "";
  const address = city ? [street, city, state].filter(Boolean).join(", ") : "";
  const pricing = await resolveBookingPricing({ address, agentId });
  return buildBookingMenu({ area: pricing.area, marketKey: pricing.marketKey, prices: pricing.prices, menu: pricing.menu });
}

/**
 * Works out what a booking already has (its booking request, or its line items
 * when there isn't one), whether it has been shot, and which add-ons were
 * already requested from the booking page. Shared by the dashboard loader and
 * the add-on request API so both offer the same list.
 */
export function selectBookingAddOns(
  menu: BookingMenu,
  input: {
    stage: BookingStage;
    createdAt: Date;
    request: BookingAddOnRequestFacts | null;
    lineItems: readonly BookingAddOnLineItemFacts[];
    mediaRows: readonly BookingAddOnMediaFacts[];
  },
): BookingAddOnSelection {
  const hasRequestedMedia = (kind: string) =>
    input.mediaRows.some(
      (m) =>
        m.kind === kind &&
        m.status === "draft" &&
        Boolean((m.data as { requested?: unknown } | null | undefined)?.requested),
    );
  const lineDescriptions = new Set(input.lineItems.map((item) => item.description));
  const requested = new Set<BookingAddOnKey>();
  for (const addOn of menu.addOns) {
    if (addOn.key === "reel") {
      if (hasRequestedMedia("video")) requested.add(addOn.key);
    } else if (addOn.key === "flyers") {
      if (hasRequestedMedia("flyer")) requested.add(addOn.key);
    } else if (lineDescriptions.has(`${addOn.name} (add-on)`)) {
      requested.add(addOn.key);
    }
  }

  const requestAddOns = input.request
    ? [
        ...new Set(
          (input.request.addOns ?? [])
            .map((raw) => normalizeAddOnKey(raw))
            .filter((key): key is BookingAddOnKey => key !== null),
        ),
      ]
    : null;
  const bookedBeforeToday = toScheduleDateTime(input.createdAt).date < todayScheduleDate();
  const showSocialKit = !input.request || bookedBeforeToday || requestAddOns!.includes("socialKit");

  let services: string[];
  let addOns: string[];
  if (input.request) {
    const packageKey = input.request.packageKey;
    const pkg = menu.packages.find((p) => p.key === packageKey);
    const legacy = packageKey ? LEGACY_PACKAGE_INCLUDES[packageKey] : undefined;
    services = pkg ? [...pkg.includes] : legacy ? [...legacy] : ["photos"];
    addOns = [...(requestAddOns ?? [])];
  } else {
    const lineServices = new Set<string>();
    const lineAddOns = new Set<string>();
    for (const item of input.lineItems) {
      const description = item.description.trim();
      if (description.toLowerCase().endsWith(" (add-on)")) continue;
      const lc = description.toLowerCase();
      if (lc.includes("bundle")) {
        lineServices.add("photos");
        lineServices.add("drone");
        lineServices.add("video");
      }
      if (lc.includes("drone")) lineServices.add("drone");
      if (lc.includes("floor plan")) lineServices.add("floorPlan");
      if (lc.includes("3d")) {
        lineServices.add("tour3d");
        lineServices.add("floorPlan");
      }
      const isReel =
        lc.includes("listing reel") || lc.includes("social video") || lc.includes("social reel") || lc.includes("reel");
      if (isReel) lineServices.add("reel");
      else if (lc.includes("video") || lc.includes("film")) lineServices.add("video");
      if (lc.includes("social walkthrough")) lineAddOns.add("socialWalkthrough");
      if (lc.includes("twilight")) lineAddOns.add("twilight");
      if (lc.includes("staging")) lineAddOns.add("staging");
      if (lc.includes("social kit")) lineAddOns.add("socialKit");
      if (lc.includes("flyer")) lineAddOns.add("flyers");
    }
    services = [...lineServices];
    addOns = [...lineAddOns];
  }
  if (showSocialKit && !addOns.includes("socialKit")) addOns.push("socialKit");

  const shot = input.stage !== "tentative" && input.stage !== "scheduled";
  const offered = postBookingAddOns(menu, { services, addOns }, shot);
  const offeredKeys = new Set(offered.map((a) => a.key));
  const addOnsList: DashboardAddOn[] = menu.addOns
    .filter((a) => offeredKeys.has(a.key) || requested.has(a.key))
    .map((a) => ({
      key: a.key,
      label: a.name,
      price: a.price,
      note: a.note ?? null,
      quantities: a.quantities ?? null,
      requested: requested.has(a.key),
      free: a.free === true,
      unit: a.unit ?? null,
    }));
  return {
    offered,
    requested,
    addOns: addOnsList,
    included: showSocialKit ? [{ name: SOCIAL_KIT.name, note: SOCIAL_KIT.note }] : [],
  };
}

/** Loads the booking's menu and the add-ons it offers, with their requested state. */
export async function loadBookingAddOns(
  row: BookingAddOnBookingRow,
  agentId: string,
  preloaded?: {
    lineItems?: readonly BookingAddOnLineItemFacts[];
    mediaRows?: readonly BookingAddOnMediaFacts[];
  },
): Promise<BookingAddOnSelection & { menu: BookingMenu; packageKey: string; preferredDates: string[] }> {
  const lineItemsPromise: Promise<readonly BookingAddOnLineItemFacts[]> = preloaded?.lineItems
    ? Promise.resolve(preloaded.lineItems)
    : db
        .select({ description: bookingLineItems.description })
        .from(bookingLineItems)
        .where(eq(bookingLineItems.bookingId, row.id));
  const mediaRowsPromise: Promise<readonly BookingAddOnMediaFacts[]> = preloaded?.mediaRows
    ? Promise.resolve(preloaded.mediaRows)
    : db
        .select({ kind: bookingMedia.kind, status: bookingMedia.status, data: bookingMedia.data })
        .from(bookingMedia)
        .where(eq(bookingMedia.bookingId, row.id));
  const [menu, requestRows, lineItems, mediaRows] = await Promise.all([
    bookingAddOnMenu(row, agentId),
    db
      .select({ packageKey: bookingRequests.packageKey, addOns: bookingRequests.addOns, preferredDates: bookingRequests.preferredDates })
      .from(bookingRequests)
      .where(eq(bookingRequests.bookingId, row.id))
      .orderBy(desc(bookingRequests.createdAt))
      .limit(1),
    lineItemsPromise,
    mediaRowsPromise,
  ]);
  const request = requestRows[0] ?? null;
  return {
    menu,
    preferredDates: request?.preferredDates ?? [],
    packageKey: request?.packageKey ?? "photos",
    ...selectBookingAddOns(menu, { stage: row.stage, createdAt: row.createdAt, request, lineItems, mediaRows }),
  };
}

export async function loadDashboard(token: string): Promise<DashboardData | null> {
  if (!token) return null;
  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId, details: agentDashboards.details })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return null;

  const [agentRow] = await db
    .select({
      name: agents.name,
      phone: agents.phone,
      brokerage: agents.brokerage,
      headshotUrl: agents.headshotUrl,
      licenseNumber: agents.licenseNumber,
    })
    .from(agents)
    .where(eq(agents.id, dashboard.agentId))
    .limit(1);

  const rows = await db
    .select(bookingSelect)
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .where(eq(bookings.contactAgentId, dashboard.agentId))
    .orderBy(desc(bookings.createdAt));

  const summaries = await Promise.all(
    rows.map(async (row) => {
      const gallery = await galleryFor(row.galleryToken, row.dropboxFolderLink);
      return {
        ...summaryBase(row),
        thumbUrl: thumbUrlFor(row.galleryToken, gallery.photos[0]?.name),
      };
    }),
  );

  return {
    token,
    agent: effectiveDashboardAgent(dashboard.details, agentRow ?? null),
    bookings: summaries,
  };
}

export async function loadDashboardBooking(
  token: string,
  bookingId: string,
  opts?: { titusReturned?: boolean },
): Promise<DashboardBookingDetail | null> {
  if (!token || !UUID_RE.test(bookingId)) return null;
  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return null;

  const [row] = await db
    .select(bookingSelect)
    .from(bookings)
    .leftJoin(listings, eq(listings.id, bookings.listingId))
    .where(and(eq(bookings.id, bookingId), eq(bookings.contactAgentId, dashboard.agentId)))
    .limit(1);
  if (!row) return null;

  const [mediaRows, lineItems] = await Promise.all([
    db.select().from(bookingMedia).where(eq(bookingMedia.bookingId, bookingId)).orderBy(asc(bookingMedia.createdAt)),
    db
      .select({ description: bookingLineItems.description, amount: bookingLineItems.amount })
      .from(bookingLineItems)
      .where(eq(bookingLineItems.bookingId, bookingId))
      .orderBy(asc(bookingLineItems.createdAt)),
  ]);
  const gallery = await galleryFor(row.galleryToken, row.dropboxFolderLink);
  const videoLinks = await loadVideoLinks(row.id, gallery.videos).catch((err) => {
    console.error("agent dashboard: loading YouTube video links failed", err);
    return {};
  });

  const approved = mediaRows.filter((m) => m.status === "approved");

  const reels = approved
    .filter((m) => m.kind === "reel" || m.kind === "video")
    .flatMap((m) => {
      const data = (m.data ?? {}) as Record<string, unknown>;
      if (typeof data.url !== "string" || !data.url) return [];
      return [{ url: data.url, poster: typeof data.poster === "string" && data.poster ? data.poster : null }];
    });

  const flyers = approved
    .filter((m) => m.kind === "flyer")
    .flatMap((m) => {
      const data = (m.data ?? {}) as Record<string, unknown>;
      const files = Array.isArray(data.files) ? data.files : [];
      return files.flatMap((file) => {
        if (!file || typeof file !== "object" || Array.isArray(file)) return [];
        const f = file as { url?: unknown; name?: unknown };
        if (typeof f.url !== "string" || !f.url) return [];
        const name =
          typeof f.name === "string" && f.name ? f.name : decodeURIComponent(f.url.split("/").pop() || "Flyer");
        return [{ url: f.url, name }];
      });
    });

  const kitMedia = approved.filter((m) => m.kind === "social_kit").at(-1) ?? null;
  const kit = kitMedia ? buildKit(token, kitMedia) : null;

  const addOnData = await loadBookingAddOns(row, dashboard.agentId, { lineItems, mediaRows });

  const total = lineItems.reduce((sum, item) => sum + item.amount, 0);
  const paid = row.paidAt != null;
  let invoice: DashboardBookingDetail["invoice"] = null;
  if (lineItems.length > 0 || paid) {
    const [status, stateAllowed] = await Promise.all([
      loadTitusStatus(),
      titusStateAllowedFor({
        listingState: row.listingState,
        bookingState: row.state,
        agentId: dashboard.agentId,
      }),
    ]);
    const actions = paymentActions({
      paid,
      paidVia: row.paidVia,
      total,
      invoiced: row.invoiceNumber != null || row.stage === "invoice_sent",
      hidePayOnline: row.hidePayOnline,
      squarePayUrl: row.squareInvoiceUrl,
      invoiceUrl: `/api/bookings/${row.id}/invoice?from=gallery`,
      titus: {
        status,
        stateAllowed,
        checkoutStatus: row.titusStatus,
        application: row.titusApplication,
        returned: opts?.titusReturned === true,
      },
    });
    invoice = {
      items: lineItems,
      total,
      paid: actions.paid,
      actions,
      invoiceUrl: actions.viewInvoice,
    };
  }

  return {
    ...summaryBase(row),
    thumbUrl: thumbUrlFor(row.galleryToken, gallery.photos[0]?.name),
    galleryToken: row.galleryToken ?? null,
    photoNames: gallery.photos.map((photo) => photo.name),
    videoNames: gallery.videos.map((video) => video.name),
    videoLinks,
    reels,
    flyers,
    kit,
    invoice,
    addOns: addOnData.addOns,
    included: addOnData.included,
    shotAt: row.shotAt ? row.shotAt.toISOString() : null,
    preferredDates: addOnData.preferredDates,
  };
}

/** The services the dashboard booking form offers, in order: Photos, Drone, Video (plus Floor plan / 3D tour where priced). */
const DASHBOARD_BOOKING_SERVICES: { key: BookingService; label: string }[] = [
  { key: "photos", label: "Photos" },
  { key: "drone", label: "Drone" },
  { key: "video", label: "Video" },
  { key: "floorPlan", label: "Floor plan" },
  { key: "tour3d", label: "3D Tour" },
];

/**
 * The market an agent's dashboard booking form prices: the one their agent
 * page (/book?p=) prices, else their most recent booking's market, else null.
 */
export async function agentMarketPricing(
  agentId: string,
): Promise<{ prices: PortfolioPrices; menu: PricingMenu | null; area: string; marketKey: string | null } | null> {
  if (!agentId) return null;
  try {
    const [link] = await db
      .select({ content: portfolioLinks.content })
      .from(portfolioLinks)
      .where(eq(portfolioLinks.agentId, agentId))
      .orderBy(desc(portfolioLinks.createdAt), desc(portfolioLinks.id))
      .limit(1);
    if (link) {
      const f = await pageFacts(link.content, null);
      return { prices: f.prices, menu: f.menu, area: f.area, marketKey: f.marketKey };
    }
    const [booking] = await db
      .select({
        city: listings.city,
        state: listings.state,
        bookingCity: bookings.city,
        bookingState: bookings.state,
      })
      .from(bookings)
      .leftJoin(listings, eq(listings.id, bookings.listingId))
      .where(eq(bookings.contactAgentId, agentId))
      .orderBy(desc(bookings.createdAt))
      .limit(1);
    const city = booking?.city?.trim() || booking?.bookingCity?.trim() || "";
    const state = booking?.state?.trim() || booking?.bookingState?.trim() || null;
    if (city) {
      const f = await pageFacts({ area: city }, null);
      return { prices: f.prices, menu: f.menu, area: f.area, marketKey: f.marketKey };
    }
    if (state) {
      const mk = new MarketIndex(await loadMarketDefs());
      const market = mk.marketFor({ city: null, state });
      return { prices: mk.prices(market), menu: mk.pricingMenu(market), area: "", marketKey: market };
    }
    return null;
  } catch (err) {
    console.error("agent dashboard: resolving booking form prices failed", err);
    return null;
  }
}

/**
 * What the dashboard's booking form offers for this token: the next two weeks
 * of days, the services priced for the agent's market, and that market's
 * packages (when it has a pricing menu).
 */
export async function loadDashboardBookingForm(token: string): Promise<DashboardBookingForm | null> {
  if (!token) return null;
  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return null;

  const facts = await agentMarketPricing(dashboard.agentId);
  const prices = facts?.prices ?? null;
  const menu = facts?.menu ?? null;
  const services: { key: string; label: string; price: number | null }[] = [];
  for (const { key, label } of DASHBOARD_BOOKING_SERVICES) {
    if (prices) {
      const price = servicePrice(prices, bookingToMenuService(key));
      if ((key === "floorPlan" || key === "tour3d") && price <= 0) continue;
      services.push({ key, label, price });
    } else if (key !== "floorPlan" && key !== "tour3d") {
      services.push({ key, label, price: null });
    }
  }
  const resolved = prices && menu ? resolveMenu(prices, menu) : null;

  return {
    days: bookingFormDays(DASHBOARD_BOOKING_DAYS_AHEAD),
    services,
    ...(resolved ? { packages: resolved.packages } : {}),
  };
}
