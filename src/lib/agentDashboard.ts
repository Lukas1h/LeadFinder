import { randomBytes } from "crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agentDashboards,
  agents,
  bookingLineItems,
  bookingMedia,
  bookings,
  listings,
  portfolioLinks,
  portfolioTemplates,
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
import { MarketIndex } from "@/lib/markets";
import { loadMarketDefs } from "@/lib/marketsData";
import { DEFAULT_PORTFOLIO_PRICES, resolvePortfolioPrices, type PortfolioPrices } from "@/lib/portfolioPrices";
import { GALLERY_ORIGIN } from "@/lib/siteUrls";
import { pageFacts } from "@/lib/pageFacts";
import { resolveMenu, servicePrice, type PricingMenu } from "@/lib/pricingMenu";
import { DASHBOARD_BOOKING_DAYS_AHEAD, bookingFormDays, bookingToMenuService, type BookingService } from "@/lib/bookingRequests";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ADDON_SOCIAL_VIDEO = {
  key: "social_video" as const,
  label: "Social video",
  price: 99,
  mediaKind: "video" as const,
  lineItemDescription: "Social video (add-on)",
};

export const ADDON_FLYERS = {
  key: "flyers" as const,
  label: "Printed flyers",
  mediaKind: "flyer" as const,
  lineItemDescription: "Printed flyers (add-on)",
};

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
  stage: bookings.stage,
  createdAt: bookings.createdAt,
  galleryToken: bookings.galleryToken,
  dropboxFolderLink: bookings.dropboxFolderLink,
  squareInvoiceUrl: bookings.squareInvoiceUrl,
  hidePayOnline: bookings.hidePayOnline,
  paidAt: bookings.paidAt,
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
  stage: BookingStage;
  createdAt: Date;
  galleryToken: string | null;
  dropboxFolderLink: string | null;
  squareInvoiceUrl: string | null;
  hidePayOnline: boolean;
  paidAt: Date | null;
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

export async function loadDashboardBooking(token: string, bookingId: string): Promise<DashboardBookingDetail | null> {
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

  const requested = (kind: "video" | "flyer") =>
    mediaRows.some(
      (m) =>
        m.kind === kind &&
        m.status === "draft" &&
        Boolean((m.data as { requested?: unknown } | null | undefined)?.requested),
    );

  const city = row.listingCity ?? row.city;
  const state = row.listingState ?? row.state;
  const flyersPrice = await resolveFlyersPrice({ city, state });

  const addOns: DashboardAddOn[] = [
    {
      key: ADDON_SOCIAL_VIDEO.key,
      label: ADDON_SOCIAL_VIDEO.label,
      price: ADDON_SOCIAL_VIDEO.price,
      requested: requested("video"),
    },
    {
      key: ADDON_FLYERS.key,
      label: ADDON_FLYERS.label,
      price: flyersPrice,
      requested: requested("flyer"),
    },
  ];

  const total = lineItems.reduce((sum, item) => sum + item.amount, 0);
  const paid = row.paidAt != null;
  const invoice =
    lineItems.length > 0 || paid
      ? {
          items: lineItems,
          total,
          paid,
          payUrl: row.hidePayOnline ? null : (row.squareInvoiceUrl ?? null),
          invoiceUrl: `/api/bookings/${row.id}/invoice?from=gallery`,
        }
      : null;

  return {
    ...summaryBase(row),
    thumbUrl: thumbUrlFor(row.galleryToken, gallery.photos[0]?.name),
    galleryToken: row.galleryToken ?? null,
    photoNames: gallery.photos.map((photo) => photo.name),
    videoNames: gallery.videos.map((video) => video.name),
    reels,
    flyers,
    kit,
    invoice,
    addOns,
  };
}

/**
 * A booking's market flyers ("from") price, resolved the same way the
 * portfolio page does: the market's pricing template prices, then its own
 * overrides, over the defaults (src/lib/portfolioPrices.ts).
 */
export async function resolveFlyersPrice(place: { city?: string | null; state?: string | null }): Promise<number> {
  const area = place.city?.trim();
  if (!area) return DEFAULT_PORTFOLIO_PRICES.flyers;
  try {
    const mk = new MarketIndex(await loadMarketDefs());
    const shooter = mk.shooterMarketForArea(area);
    const towns = [area.toLowerCase()];
    if (shooter) {
      towns.push(shooter.base.name.toLowerCase());
      const firstTown = mk.shooterMarketTowns(shooter.key)[0];
      if (firstTown) towns.push(firstTown.toLowerCase());
    }

    let templatePrices: Partial<PortfolioPrices> = {};
    for (const town of towns) {
      if (!town) continue;
      const [template] = await db
        .select({ content: portfolioTemplates.content })
        .from(portfolioTemplates)
        .where(sql`${town} = any(${portfolioTemplates.towns})`)
        .orderBy(desc(portfolioTemplates.updatedAt))
        .limit(1);
      const prices = template?.content?.prices;
      if (prices) {
        templatePrices = prices;
        break;
      }
    }

    const market = shooter ?? mk.get(mk.marketFor({ city: area, state: place.state ?? null }));
    const prices = resolvePortfolioPrices({
      ...templatePrices,
      ...market?.templatePrices,
      ...market?.prices,
    });
    return prices.flyers;
  } catch (err) {
    console.error("agent dashboard: resolving flyers price failed", err);
    return DEFAULT_PORTFOLIO_PRICES.flyers;
  }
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
