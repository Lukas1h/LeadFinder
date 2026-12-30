import { bookingProfit, bookingRevenue, realRevenue } from "@/app/booked/bookingMath";
import type { Agent, AgentRelationshipStatus, Listing } from "@/db/schema";
import { FEW_PHOTOS_THRESHOLD, isUnscored } from "@/lib/pipeline";
import { isBuilderListing } from "@/lib/leadSections";
import { officeClientBadge, agentDeclinedBadge, agentIgnoredBadge, fewPhotosBadge, photoScoreTier, priceCutBadge, unscoredBadge, type BadgeText } from "@/lib/leadBadges";
import { sampleCardPhotos } from "@/lib/cardPhotos";
import type { MarketIndex } from "@/lib/markets";
import type { BookingWithDetails } from "@/app/booked/BookedList";
import type { LeadGroup, LeadListing } from "@/app/leads-data";
import { GALLERY_ORIGIN } from "@/lib/siteUrls";
import { jobFolderPathFromUploadPath } from "@/lib/dropbox";

/**
 * DB rows → JSON for the iPhone app (/api/app/v1/*).
 *
 * Everything the app shows exists as a React component in the web app, and
 * those components can't be imported server-side (they're "use client"). So
 * each row is flattened to plain data here and the app draws it itself. The
 * wording it needs (badges, caller labels) comes from plain modules that the
 * web components also render from, rather than being retyped — see
 * lib/leadBadges.ts.
 *
 * Dates are left as Date objects: NextResponse.json serializes them to ISO
 * strings on the way out.
 */

/**
 * Postgres `numeric` columns arrive as strings; the app wants JSON numbers, and
 * `number | null` rather than 0 for "not recorded".
 */
function numericToNumber(value: string | number | null): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * How many photos go out with a listing:
 *
 * - "first" — one image, for the rows that only reference a listing.
 * - "card"  — the same spread the web lead card swipes through, so the phone
 *             shows the photos the web shows rather than one hero shot.
 * - "all"   — the full set, for a detail screen.
 *
 * The full array on every lead would multiply the payload by an order of
 * magnitude, which is why "first" and "card" exist.
 *
 * altZpids is the one column left out: it's Zillow's bookkeeping for
 * deduplication (see lib/listingDedupe.ts), which means nothing to the app.
 *
 * A lead listing also carries the trade's server-computed drive lines
 * (LeadListing); they're dropped here because the JSON gets its own driveTime
 * from the market index instead, and shooterDrives has no app UI.
 */
export function listingJson(
  l: Listing & Partial<Pick<LeadListing, "driveTime" | "shooterDrives">>,
  photos: "first" | "card" | "all",
  mk: MarketIndex
) {
  const { altZpids, bedrooms, bathrooms, photos: allPhotos, driveTime: leadDriveTime, shooterDrives, ...rest } = l;
  void altZpids;
  void leadDriveTime;
  void shooterDrives;

  const photosOut =
    photos === "all" ? allPhotos : photos === "card" ? sampleCardPhotos(allPhotos ?? []) : allPhotos?.slice(0, 1) ?? [];

  return {
    ...rest,
    bedrooms: numericToNumber(bedrooms),
    bathrooms: numericToNumber(bathrooms),
    driveTime: mk.listingDriveTime(l),
    photos: photosOut,
  };
}

/**
 * The badges a lead card shows, in the same order card() renders them in
 * src/app/page.tsx.
 */
export function leadBadges(
  lead: Listing,
  agent: Agent | null,
  declinedAddress?: string | null,
  officeClient?: Parameters<typeof officeClientBadge>[0] | null
): BadgeText[] {
  const badges: BadgeText[] = [{ kind: "new", label: "New" }];
  if (officeClient) badges.push(officeClientBadge(officeClient));

  if (lead.isComingSoon) badges.push({ kind: "comingSoon", label: "Coming soon" });

  const cut = priceCutBadge(lead);
  if (cut) badges.push(cut);

  if (lead.photoCount != null && lead.photoCount < FEW_PHOTOS_THRESHOLD) {
    badges.push(fewPhotosBadge(lead.photoCount));
  }

  if (lead.score != null) {
    badges.push({ kind: "photoScore", label: `${photoScoreTier(lead.score).label} (${lead.score}/10)`, detail: lead.scoreReasoning ?? undefined });
  } else if (isUnscored(lead)) {
    badges.push(unscoredBadge());
  }

  // Builder/corporate hard excludes and soft-signal exclusions alike: the
  // stored unlikely_reason names which rule fired (lib/leadSections.ts), so
  // the badge also covers names added to the builder_brokers table after
  // this code's defaults were written. The reason rides along as the tooltip.
  const builderReason = lead.unlikelyReason ?? null;
  if (
    isBuilderListing(lead.brokerName) ||
    builderReason?.includes("builder") ||
    builderReason?.includes("corporate") ||
    builderReason?.includes("community_url") ||
    builderReason?.includes("plan_address")
  ) {
    badges.push({ kind: "builder", label: "Builder", detail: builderReason ?? undefined });
  }

  if (agent?.relationshipStatus === "declined" || agent?.relationshipStatus === "ignored") {
    const badge =
      agent.relationshipStatus === "ignored"
        ? agentIgnoredBadge(agent, declinedAddress)
        : agentDeclinedBadge(agent, declinedAddress);
    if (badge) badges.push(badge);
  }

  return badges;
}

/** One lead card: the agent, the listing that leads the card, and the rest. */
export function leadGroupJson(g: LeadGroup, addressById: Map<string, string | null>, mk: MarketIndex) {
  const best = g.best;
  const agent = g.agent;

  return {
    key: g.key,
    agent: agent ? agentJson(agent) : null,
    // Straight off the best listing, as the web card does — they're the
    // listing's snapshot of the source, which is what's displayed there.
    agentName: best.agentName,
    agentPhone: best.agentPhone,
    brokerName: best.brokerName,
    contactLine: g.contactLine,
    // When this agent was last texted, separate from contactLine so the app can
    // say only what has actually happened: contactLine reads "Never texted ·
    // emailed Sep 27", which leads with a negative the phone has no use for.
    textedAt: g.textedAt ?? null,
    knownGroup: g.known ?? null,
    section: g.section,
    best: listingJson(best, "card", mk),
badges: leadBadges(best, agent, agent?.lastContactedListingId ? addressById.get(agent.lastContactedListingId) : null, g.officeClient),
    others: g.entries.slice(1).map((e) => listingJson(e.lead, "first", mk)),
    // Every listing in the card, so the app's Pass can drop the whole group the
    // way the web's "Pass all N" does.
    listingIds: g.entries.map((e) => e.lead.id),
  };
}

/** The bare agent row, as the Agents tab shows it. */
export function agentJson(agent: Agent) {
  const {
    id,
    name,
    phone,
    email,
    instagramHandle,
    relationshipStatus,
    lastContactedAt,
    notes,
    createdAt,
    brokerage,
    savedContactAt,
    relistedAfterContactAt,
    relistedCount,
    portfolioEngagement,
    avgListingsPerYear,
    avgListingPrice,
    avgDaysBetweenListings,
  } = agent;
  // `brokerage` is the hand-entered one (the edit form's field); the derived
  // one from their listings travels separately as `brokerage` beside `agent`.
  return {
    id,
    name,
    phone,
    email,
    instagramHandle,
    relationshipStatus,
    lastContactedAt,
    notes,
    createdAt,
    brokerage,
    savedContactAt,
    relistedAfterContactAt,
    relistedCount,
    portfolioEngagement,
    avgListingsPerYear,
    avgListingPrice,
    avgDaysBetweenListings,
  };
}

export function bookingJson(b: BookingWithDetails & { showcase?: boolean }, mk: MarketIndex) {
  return {
    id: b.id,
    listingId: b.listingId,
    contactAgentId: b.contactAgentId,
    address: b.address,
    city: b.city,
    state: b.state,
    listing: b.listing ? listingJson(b.listing, "first", mk) : null,
    jobDate: b.jobDate,
    // Booked, but the day isn't settled: jobDate is a placeholder or null.
    dateTentative: b.dateTentative,
    // Client gallery switches: the "Request virtual staging" button, and
    // hiding "Pay online" on the gallery and invoice.
    stagingRequestsEnabled: b.stagingRequestsEnabled,
    hidePayOnline: b.hidePayOnline,
    // Where the booking is: tentative | scheduled | editing | invoice_sent | completed
    // (completed = paid). The stage the app should branch on — the timestamps
    // below are kept in step with it for older clients.
    stage: b.stage,
    contactLastContactedAt: b.contactLastContactedAt,
    lockboxCode: b.lockboxCode,
    notes: b.notes,
    invoiceNote: b.invoiceNote,
    completedAt: b.completedAt,
    // How the booking was paid (square | titus | manual) and its Titus state.
    paidVia: b.paidVia ?? null,
    titusStatus: b.titusStatus ?? null,
    titusApplication: b.titusApplication ?? null,
    // Shot, photos still being edited (the "Editing" section).
    shotAt: b.shotAt,
    invoiceSentAt: b.invoiceSentAt,
    // Drive time and costs now come from the job's trips and expenses (see
    // src/lib/finance). Kept under the old names so the app's profit and
    // per-hour math (total − additionalCosts) stays right without an update.
    driveHours: b.driveHours,
    editingHours: b.editingHours,
    shootingHours: b.shootingHours,
    logisticsHours: b.logisticsHours,
    // Plus a contracted job's unpaid shooter pay and HDR editor, so the app's
    // profit is real profit (a paid shooter is already in costs.expenses).
    additionalCosts: (() => {
      const extra = bookingRevenue(b) - bookingProfit(b);
      return extra > 0 ? Math.round(extra) : null;
    })(),
    // The full breakdown behind those two, for the booking's "Time & money"
    // section: miles, gas, mileageDeduction, its trips and its expenses.
    costs: b.costs,
    createdAt: b.createdAt,
    contactName: b.contactName,
    contactPhone: b.contactPhone,
    lineItems: b.lineItems,
    total: b.lineItems.reduce((sum, item) => sum + item.amount, 0),
    // Line items minus the shooter's pay and HDR editor on contracted jobs (Lukas, 2026-11-26).
    realRevenue: realRevenue(b),
    driveTime: b.driveTime,
    invoiceNumber: b.invoiceNumber,
    invoicedAt: b.invoicedAt,
    dropboxFolderLink: b.dropboxFolderLink,
    // The subcontracted shooter's raw-upload folder (lib/mediaUploads.ts); Flambient pulls it as an import source.
    dropboxUploadLink: b.dropboxUploadLink ?? null,
    // That folder's path and, for jobs made under DROPBOX_JOBS_ROOT, the job
    // folder around it ("<job>/1 Shooter Upload" → "<job>"). Null on older
    // /Media Uploads jobs, which Flambient gives a fresh job folder instead.
    dropboxUploadPath: b.dropboxUploadPath ?? null,
    dropboxJobFolderPath: jobFolderPathFromUploadPath(b.dropboxUploadPath),
    galleryUrl: b.galleryToken ? `${GALLERY_ORIGIN}/${b.galleryToken}` : null,
    // A shoot worth showing other agents: cold follow-ups pitch it and the
    // portfolio page built for the reply leads with it (bookings.showcase).
    showcase: b.showcase === true,
    // The share link for non-clients (POST ./share-link makes it); null until first made.
    shareUrl: b.shareToken ? `${GALLERY_ORIGIN}/${b.shareToken}` : null,
    // "1811 NE Alameda Ave, Eugene, OR" — what the app hands to Maps for the
    // directions sheet. Empty parts are dropped so a half-filled booking
    // doesn't turn into ", , OR".
    mapsQuery: [b.address, b.city, b.state].filter(Boolean).join(", ") || null,
    // The drone airspace check (src/lib/airspace.ts): "controlled" means ATC
    // authorization (LAANC or DroneZone) before flying. Null = no street
    // address, not checked yet, or the check failed (airspaceCheckedAt set).
    airspace: b.airspace,
    airspaceCheckedAt: b.airspaceCheckedAt,
    // The subcontracted photographer on the job (Portland shoots), what he
    // agreed to pay them, and whether that's been paid — see lib/shooters.
    shooter: b.shooter
      ? {
          id: b.shooter.id,
          name: b.shooter.name,
          pay: b.shooter.pay,
          paid: b.shooter.expenseId != null,
          paidAt: b.shooter.paidAt,
          // "hdr" | "flambient"; the photo editor's cost on this job (recorded, else
          // the style's default) and whether it's still that default.
          style: b.shooter.style,
          editorCost: b.shooter.editorCost,
          editorCostIsDefault: b.shooter.editorCostIsDefault,
          // The editor, paid like the shooter (POST ../editor-paid).
          editorName: b.shooter.editorName,
          // Paid = a logged expense ("expense") or from the prepaid Pixlmob
          // balance ("balance", no expense; the top-ups are the expenses).
          editorPaid: b.shooter.editorPaidVia != null,
          editorPaidAt: b.shooter.editorPaidAt,
          editorPaidVia: b.shooter.editorPaidVia,
          editorPaidReference: b.shooter.editorPaidReference,
          // Exact cost in cents (editorCost is dollars and may carry cents, e.g. 4.02).
          editorCostCents: Math.round(b.shooter.editorCost * 100),
        }
      : null,
  };
}

// The tag the app shows next to a caller ID: how Lukas knows them.
const RELATIONSHIP_TAGS: Record<AgentRelationshipStatus, string> = {
  regular: "Client",
  worked_once: "Client",
  interested: "Interested",
  warm: "Warm",
  declined: "Declined",
  ignored: "Ignored",
  // Cold has no relationship to report, so it borrows the one useful fact we
  // do have: who they work for.
  cold: "Realtor",
};

/** "Jane Doe · Warm", or "Jane Doe · Coldwell Banker" for a cold agent. */
export function callerLabel(agent: Pick<Agent, "name" | "relationshipStatus">, brokerage: string | null | undefined): string {
  const tag =
    agent.relationshipStatus === "cold"
      ? brokerage?.trim() || RELATIONSHIP_TAGS.cold
      : RELATIONSHIP_TAGS[agent.relationshipStatus];
  return `${agent.name ?? "Unknown agent"} · ${tag}`;
}

/**
 * The number iOS caller ID matches on: "1" + the 10 digits, as a plain number.
 * Null unless it's exactly a 10-digit US number after dropping a leading 1 —
 * an extension or a foreign number would silently produce a wrong caller ID
 * entry, which is worse than none.
 */
export function callerNumber(phone: string | null | undefined): number | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return Number(digits);
  if (digits.length === 10) return Number(`1${digits}`);
  return null;
}
