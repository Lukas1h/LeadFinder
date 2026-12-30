import webpush from "web-push";
import { db } from "@/db";
import { pushSubscriptions } from "@/db/schema";
import { eq } from "drizzle-orm";

let configured = false;

function ensureConfigured() {
  if (configured) return;
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) {
    throw new Error("VAPID keys are not set");
  }
  webpush.setVapidDetails("mailto:lukas1h07@gmail.com", publicKey, privateKey);
  configured = true;
}

/**
 * The only notification kinds that still reach a device (2026-12-09):
 * auto-reply scheduled/going-out, needs-attention (flagged runs and
 * replies automation didn't handle), contact-saved, book-shoot (an agent
 * tapped Book a shoot), line-offline (a sending Mac stopped checking in),
 * line-phone/phone-hub (line and hub hardware) and sms-sync (the nightly
 * text check found missing texts or failed). Everything else LeadFinder used
 * to push is deliberately silent now — the inbox dot and the in-app activity
 * feed carry it instead.
 */
export type PushKind =
  | "auto-reply-scheduled"
  | "auto-reply-going-out"
  | "needs-attention"
  | "contact-saved"
  // Back on (Lukas, 2026-12-09): an agent tapped Book a shoot, and a sending Mac went offline.
  | "book-shoot"
  | "line-offline"
  // 2026-12-11: a Bluetooth line's phone dropped off, has the wrong number or a low battery.
  | "line-phone"
  // 2026-12-13: the phone hub raised an alert (WDA down, re-sign failed, bridge stopped).
  | "phone-hub"
  // 2026-12-14: the nightly sms.db check found texts LeadFinder doesn't have, or failed.
  | "sms-sync"
  // 2026-12-15: a line's cold texts stopped early for the day (replies far under normal).
  | "outreach-held"
  // 2026-12-16: automations waiting for Lukas's approval, or handing a run to him.
  | "automation";

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  /**
   * Unset means "don't send": broadcast() drops any payload without one of the
   * live kinds. The notify* wrappers below all leave it unset on purpose
   * (except notifyImessageReply, which is itself a needs-attention signal).
   */
  kind?: PushKind;
}

const LIVE_PUSH_KINDS: ReadonlySet<PushKind> = new Set([
  "auto-reply-scheduled",
  "auto-reply-going-out",
  "needs-attention",
  "contact-saved",
  "book-shoot",
  "line-offline",
  "line-phone",
  "phone-hub",
  "sms-sync",
  "outreach-held",
  "automation",
]);

/**
 * Notifies every subscribed device (the iOS PWA install, any desktop
 * browser subscription, etc) that new leads showed up — called from
 * insertAndEnrichListings so both the bbox sync and the AgentMail webhook
 * path trigger it the same way. A subscription that comes back 404/410
 * (uninstalled PWA, revoked permission) is deleted rather than retried —
 * it will never succeed again.
 *
 * `url` is where tapping the notification lands — defaults to the Leads
 * page ("/"), where listings actually show up.
 */
export async function notifyNewListings(count: number, url: string = "/"): Promise<void> {
  if (count === 0) return;
  const payload: PushPayload = {
    title: count === 1 ? "1 new lead" : `${count} new leads`,
    body: "New listings just came in on LeadFinder.",
    url,
  };
  await broadcast(payload);
}

/**
 * A push notification specifically for new listings that came from an agent
 * we already have a relationship with (warm/interested/worked_once/regular) —
 * the listings worth looking at right away, as opposed to the generic count
 * notification. When this fires instead of notifyNewListings (see
 * insertAndEnrichListings), the "n new leads" summary is deliberately NOT sent
 * too — the warm one IS the "there's something new worth acting on" signal.
 */
export interface WarmListingNotice {
  agentName: string;
  relationshipStatus: string;
  address: string;
  city: string;
  url?: string;
}

export async function notifyWarmListings(notices: WarmListingNotice[]): Promise<void> {
  if (notices.length === 0) return;
  const payload: PushPayload =
    notices.length === 1
      ? {
          title: "Warm agent just listed",
          body: `${notices[0].agentName} (${notices[0].relationshipStatus}) listed ${notices[0].address}${
            notices[0].city ? `, ${notices[0].city}` : ""
          }`,
          url: notices[0].url ?? "/",
        }
      : {
          title: `${notices.length} warm-agent listings`,
          body: notices.map((n) => `${n.agentName} — ${n.address}`).join(" · "),
          url: "/",
        };
  await broadcast(payload);
}

/**
 * A price cut on a listing with weak photos — the "relaunch with new photos"
 * moment, which puts the listing back in the leads queue (see
 * src/lib/priceCuts.ts). Sent separately from the new-leads count because
 * nothing new was inserted; an existing lead just became worth a look again.
 */
export interface PriceCutNotice {
  address: string;
  city: string;
  amount: number | null;
}

export async function notifyPriceCutRelaunch(notices: PriceCutNotice[]): Promise<void> {
  if (notices.length === 0) return;
  const cut = (n: PriceCutNotice) => (n.amount != null ? ` −$${+(n.amount / 1000).toFixed(1)}K` : "");
  const payload: PushPayload =
    notices.length === 1
      ? {
          title: "Price cut on a weak-photo listing",
          body: `${notices[0].address}${notices[0].city ? `, ${notices[0].city}` : ""}${cut(notices[0])} — relaunch pitch`,
          url: "/",
        }
      : {
          title: `${notices.length} price cuts on weak-photo listings`,
          body: notices.map((n) => `${n.address}${cut(n)}`).join(" · "),
          url: "/",
        };
  await broadcast(payload);
}

/** A client paid a booking's invoice online (its Square copy). */
export async function notifyPaymentReceived(amountDollars: number, where: string): Promise<void> {
  await broadcast({ title: `Paid online: $${amountDollars.toLocaleString("en-US")}`, body: where, url: "/booked" });
}

/** A Titus pay-at-close event: paid, application review, refund, canceled. */
export async function notifyTitus(title: string, body: string): Promise<void> {
  await broadcast({ title, body, url: "/booked" });
}

/** It's a Profit First allocation day (the 10th or 25th) — move the money. */
export async function notifyProfitFirstAllocation(title: string, body: string): Promise<void> {
  await broadcast({ title, body, url: "/finances/profit-first" });
}

/** Someone opened a personalized agent page (lib/portfolioLink.ts) — only Lukas's own notice; opens the link's activity. */
export async function notifyPortfolioView(linkId: string, agentName: string | null, viewCount: number): Promise<void> {
  const nth = viewCount === 1 ? "" : viewCount === 2 ? " (2nd visit)" : ` (${viewCount}th visit)`;
  await broadcast({
    title: agentName ? `${agentName} is looking at their portfolio page` : "Someone's looking at a portfolio page",
    body: `View${viewCount === 1 ? "" : "s"}: ${viewCount}${nth}`,
    url: `/portfolio-links/${linkId}`,
  });
}

/** They tapped Save contact or Book a shoot on their agent page — the moment to reach out. */
export async function notifyPortfolioAction(linkId: string, agentName: string | null, action: "save_contact" | "book_shoot"): Promise<void> {
  const who = agentName ?? "Someone";
  await broadcast({
    // Both portfolio actions push; the caller gates save_contact to the first save.
    kind: action === "save_contact" ? "contact-saved" : "book-shoot",
    title: action === "save_contact" ? `${who} saved your contact` : `${who} tapped Book a shoot`,
    body: action === "save_contact" ? "From their portfolio page" : "They opened the booking form",
    url: `/portfolio-links/${linkId}`,
  });
}

/** A client picked photos on their gallery to be virtually staged. */
export async function notifyStagingRequest(address: string | null, count: number, note: string): Promise<void> {
  await broadcast({
    title: `Virtual staging request: ${count} photo${count === 1 ? "" : "s"}`,
    body: `${address ?? "A gallery"}${note ? ` — ${note}` : ""}`,
    url: "/booked",
  });
}

/** An agent requested an add-on (listing reel, printed flyers, …) from their dashboard. */
export async function notifyAddOnRequested(agentName: string, address: string, label: string): Promise<void> {
  await broadcast({
    kind: "needs-attention",
    title: `Add-on requested: ${label}`,
    body: `${agentName || "An agent"} — ${address || "a booking"}`,
    url: "/booked",
  });
}

/**
 * Any one-off notification (the upload page's started/finished pushes). Kept
 * for its existing call sites; a payload without a live `kind` is dropped by
 * broadcast(), so these no longer reach devices.
 */
export function broadcastPush(payload: PushPayload): Promise<void> {
  return broadcast(payload);
}

async function broadcast(payload: PushPayload): Promise<void> {
  // The single funnel (every notify* wrapper and broadcastPush ends here).
  // Only scheduled/going-out auto-replies and needs-attention may push;
  // DB or network work. Kind-less payloads are the old notifications, silenced
  // on purpose (2026-12-09).
  if (!payload.kind || !LIVE_PUSH_KINDS.has(payload.kind)) return;

  if (!process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return;

  ensureConfigured();

  const subs = await db.select().from(pushSubscriptions);
  if (subs.length === 0) return;

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload)
        );
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
        } else {
          console.error("push send failed", sub.endpoint, err);
        }
      }
    })
  );
}

/**
 * An agent replied on one of the bridge lines (lib/imessageInbox.ts). The
 * inbox is where the conversation lives, so the notification opens that
 * conversation on its line; `name` is the agent's name, or a masked number for
 * someone not on file yet.
 */
export async function notifyImessageReply(name: string, body: string, url: string): Promise<void> {
  // Needs-attention: a reply automation didn't handle (after the flow, market
  // off, not a first reply) — the inbox dot alone isn't enough.
  await broadcast({ kind: "needs-attention", title: `${name} replied`, body: body.slice(0, 120), url });
}

export interface NeedsAttentionNotice {
  agentName: string;
  /** Why the auto-reply engine handed this one to Lukas. */
  reason: string;
  /** Inbox deep link for the thread. */
  url: string;
}

/** The auto-replier couldn't answer this one (flagged run): Lukas takes over. */
export async function notifyNeedsAttention(args: NeedsAttentionNotice): Promise<void> {
  await broadcast({
    kind: "needs-attention",
    title: `Needs you: ${args.agentName}`,
    body: args.reason,
    url: args.url,
  });
}

export interface AutoReplyScheduledNotice {
  agentName: string;
  /** The reply's first line — a text, or "Email: subject". */
  preview: string;
  /** Inbox deep link for the thread, so tapping opens the reply he can cancel. */
  url: string;
  scheduledFor: Date;
}

/**
 * The instant an auto reply is queued (live mode, or an approved run): it is
 * not sent yet, so this is Lukas's window to open the inbox and cancel it.
 */
export async function notifyAutoReplyScheduled(args: AutoReplyScheduledNotice): Promise<void> {
  const minutes = Math.max(1, Math.round((args.scheduledFor.getTime() - Date.now()) / 60_000));
  await broadcast({
    kind: "auto-reply-scheduled",
    title: "Auto-reply scheduled",
    body: `${args.agentName}: ${args.preview} — sends in about ${minutes} min. Tap to open and cancel if needed.`,
    url: args.url,
  });
}

export interface AutoReplyGoingOutNotice {
  agentName: string;
  /** The first step's text, or "Email: subject". */
  preview: string;
  /** Inbox deep link for the thread the reply went out on. */
  url: string;
}

/** The first segment of an auto reply just went out (texts queued, email sent). */
export async function notifyAutoReplyGoingOut(args: AutoReplyGoingOutNotice): Promise<void> {
  await broadcast({
    kind: "auto-reply-going-out",
    title: "Auto-reply sending",
    body: `${args.agentName}: ${args.preview}`,
    url: args.url,
  });
}

/** A Bluetooth line's phone or bridge needs a look (lib/autoOutreach/phoneAlerts.ts). */
export async function notifyLinePhone(title: string, body: string): Promise<void> {
  await broadcast({ kind: "line-phone", title, body, url: "/server" });
}

/**
 * A phone hub raised an alert (bridge/hub/ lib/alerts.mjs, POSTed to
 * /api/hub/v1/alert): WebDriverAgent down, a re-sign failed, a line's bridge
 * stopped. The hub already dedupes and clears its own alerts, so this pushes
 * once per occurrence; the Server page has the detail.
 */
export async function notifyPhoneHub(title: string, body: string): Promise<void> {
  await broadcast({ kind: "phone-hub", title, body, url: "/server" });
}

/**
 * The nightly sms.db check (api/hub/v1/sms-sync): texts are missing from
 * LeadFinder, or the check itself failed. Opens the inbox where they live.
 */
export async function notifySmsSync(title: string, body: string): Promise<void> {
  await broadcast({ kind: "sms-sync", title, body, url: "/inbox" });
}

/**
 * A line's automated cold texts stopped early for the day (lib/autoOutreach/
 * healthDb.ts). Opens that market's Leads tab so Lukas can keep sending.
 */
export async function notifyOutreachHeld(title: string, body: string, marketKey: string): Promise<void> {
  await broadcast({
    kind: "outreach-held",
    title,
    body,
    url: `/?market=${encodeURIComponent(marketKey)}`,
  });
}

/**
 * A batch of automation sends is waiting on Lukas's one-tap approval
 * (lib/automations/runtime.ts enrolls them in approve mode). One push per
 * enrollment pass, never one per agent; deep-links straight to the approve tab.
 */
export async function notifyAutomationApprovals(count: number, firstLine: string): Promise<void> {
  if (count <= 0) return;
  const line = firstLine.trim();
  const title = count === 1 ? "1 follow-up to approve" : `${count} follow-ups to approve`;
  const body = count === 1 ? line || "Open Automations to review it." : `${line || "First follow-up"} and ${count - 1} more`;
  await broadcast({
    kind: "automation",
    title,
    body,
    url: "/automations?tab=approve",
  });
}

/** An automation handed a conversation to Lukas (handoff node). */
export async function notifyAutomationHandoff(title: string, body: string, url: string): Promise<void> {
  await broadcast({ kind: "automation", title, body, url });
}

/** An automated line's Mac stopped checking in during sending hours (cron/imessage-lines). */
export async function notifyLineOffline(phone: string, lastSeenAt: Date, timeZone: string): Promise<void> {
  const area = phone.replace(/^\+1/, "").slice(0, 3);
  const since = lastSeenAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone });
  await broadcast({
    kind: "line-offline",
    title: `${area} Mac offline`,
    body: `Automatic texting from the ${area} has stopped since ${since}. It resumes on its own when the Mac is back online.`,
    url: "/",
  });
}
