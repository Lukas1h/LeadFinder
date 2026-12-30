/**
 * Shapes shared by the agent dashboard's loader (lib/agentDashboard.ts), its
 * API routes (src/app/api/a/[token]/…) and its pages (src/app/a/[token]/…).
 * See exports/agent-dashboard/SPEC.md and the Agent dashboard section of
 * docs/AGENT-GUIDE.md.
 */
import type { BookingStage } from "@/lib/bookingStages";
import type { MarketPackage } from "@/lib/pricingMenu";
import type { BookingAddOnKey } from "@/lib/bookingMenu";
import type { PaymentActions } from "@/lib/titus/types";

/** What the sidebar badge says for a booking stage. */
export type DashboardBadge = "Booked" | "Shot" | "Needs payment" | "Paid";

export function badgeForStage(stage: BookingStage): DashboardBadge {
  switch (stage) {
    case "tentative":
    case "scheduled":
      return "Booked";
    case "editing":
      return "Shot";
    case "invoice_sent":
      return "Needs payment";
    case "completed":
      return "Paid";
  }
}

/** One post or story of a social kit, as the dashboard shows it. */
export interface DashboardKitPost {
  /** kit.json posts key, e.g. "5-open-house". */
  key: string;
  kind: "cover" | "page" | "full" | "figure" | "door" | "back";
  format: "post" | "story";
  width: number;
  height: number;
  /** The rendered image as Lukas approved it (Blob URL). */
  imageUrl: string;
  /** Same-origin URL of the post's HTML template (for the live-edit iframe). */
  templateUrl: string;
  /** The editable words: kit.json's text merged with the agent's saved edits. */
  text: Record<string, string>;
  /** kit.json's text before edits (for "Reset"). */
  originalText: Record<string, string>;
  /** The caption for this post (agent's edit, else kit.json's), or null when the post has none (carousel slides after the first, stories). */
  caption: string | null;
  /** True when the agent has saved edits for this post (its download must be rendered, not the approved image). */
  edited: boolean;
}

export interface DashboardKit {
  mediaId: string;
  posts: DashboardKitPost[];
}

/**
 * An add-on on a booking's page: one of the booking menu's add-ons
 * (lib/bookingMenu.ts postBookingAddOns), so it's the same set, names and
 * prices the booking carousel offered.
 */
export interface DashboardAddOn {
  key: BookingAddOnKey;
  label: string;
  /** Whole dollars; flyers: the 100 run ("from"), `quantities` has each run's price. */
  price: number;
  /** One line on what it is. */
  note: string | null;
  /** Flyers only: the runs to pick from with their prices (100 to 300). */
  quantities: { quantity: number; price: number }[] | null;
  /** Already requested from this page for this booking. */
  requested: boolean;
  /** Free with every booking (the social kit): shown as "Free", never "$0". */
  free: boolean;
  /** "per image" for twilight and virtual staging. */
  unit: string | null;
}

export interface DashboardBookingSummary {
  id: string;
  address: string;
  cityLine: string;
  /** ISO date of the shoot, or null when not set. */
  jobDate: string | null;
  /** True while jobDate is only the agent's requested day (not confirmed yet). */
  dateTentative: boolean;
  stage: BookingStage;
  badge: DashboardBadge;
  /** A small cover image for the sidebar (first gallery photo thumbnail), or null. */
  thumbUrl: string | null;
}

export interface DashboardBookingDetail extends DashboardBookingSummary {
  /** The booking's client gallery token (photos/videos are served by /api/gallery/<token>/…); null = not delivered yet. */
  galleryToken: string | null;
  /** Dropbox photo file names, in gallery order (empty when not delivered). */
  photoNames: string[];
  /** Dropbox video file names. */
  videoNames: string[];
  /** "Link for MLS" per gallery video name. */
  videoLinks: Record<string, { state: "ready"; url: string } | { state: "pending" }>;
  /** Approved reel / video media from booking_media (Blob URLs). */
  reels: { url: string; poster: string | null }[];
  /** Approved flyer files. */
  flyers: { url: string; name: string }[];
  /** Approved social kit, or null. */
  kit: DashboardKit | null;
  /** Invoice: line items, total, whether paid, the payment buttons/notices, and the printable invoice URL. */
  invoice: {
    items: { description: string; amount: number }[];
    total: number;
    paid: boolean;
    actions: PaymentActions;
    invoiceUrl: string | null;
  } | null;
  addOns: DashboardAddOn[];
  /** The booking's free social kit (bookingMenu SOCIAL_KIT), when it has it. */
  included: { name: string; note: string }[];
  /** The days they asked for when booking online (booking_requests.preferred_dates, "YYYY-MM-DD"); empty otherwise. */
  preferredDates: string[];
  /** When the shoot was marked shot (bookings.shot_at), ISO, or null. */
  shotAt: string | null;
}

export interface DashboardAgent {
  /** Effective details for posts: dashboard edits over the agents row. */
  name: string;
  phone: string | null;
  brokerage: string | null;
  license: string | null;
  headshot: string | null;
  logo: string | null;
}

export interface DashboardData {
  token: string;
  agent: DashboardAgent;
  bookings: DashboardBookingSummary[];
}

/** What the dashboard's "book a shoot" form offers: days, priced services (null = no market known yet) and the market's packages. */
export interface DashboardBookingForm {
  days: { date: string; label: string }[];
  services: { key: string; label: string; price: number | null }[];
  packages?: MarketPackage[];
}
