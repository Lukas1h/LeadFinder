import webpush from "web-push";
import { db } from "@/db";
import { pushSubscriptions } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getVertical } from "@/lib/verticals";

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

interface PushPayload {
  title: string;
  body: string;
  url?: string;
}

/**
 * Notifies every subscribed device (the iOS PWA install, any desktop
 * browser subscription, etc) that new leads showed up — called from
 * insertAndEnrichListings so both the bbox sync and the AgentMail webhook
 * path trigger it the same way. A subscription that comes back 404/410
 * (uninstalled PWA, revoked permission) is deleted rather than retried —
 * it will never succeed again.
 *
 * `url` is where tapping the notification lands — defaults to the Leads
 * page ("/"), where auto-synced "new"-status listings actually show up.
 * Manual/Shortcut imports land in "saved" instead (see insertAndEnrichListings's
 * notificationUrl option), which lives on /pipeline, not /.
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
    title: action === "save_contact" ? `${who} saved your contact` : `${who} tapped Book a shoot`,
    body: action === "save_contact" ? "From their portfolio page" : "They opened the booking form",
    url: `/portfolio-links/${linkId}`,
  });
}

/** Someone opened an other-verticals page (a roofing company…); kept apart from the agent page pushes. */
export async function notifyVerticalView(linkId: string, vertical: string, company: string, viewCount: number): Promise<void> {
  const nth = viewCount === 1 ? "" : viewCount === 2 ? " (2nd visit)" : ` (${viewCount}th visit)`;
  await broadcast({
    title: `${company} is looking at their page`,
    body: `View${viewCount === 1 ? "" : "s"}: ${viewCount}${nth}`,
    url: `/verticals/${vertical}`,
  });
}

/** They tapped Save contact or Text me on an other-verticals page. */
export async function notifyVerticalAction(linkId: string, vertical: string, company: string, action: "save_contact" | "text_me"): Promise<void> {
  const label = getVertical(vertical)?.label.toLowerCase() ?? vertical;
  await broadcast({
    title: action === "save_contact" ? `${company} saved your contact` : `${company} tapped Text me`,
    body: `From their ${label} page`,
    url: `/verticals/${vertical}`,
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

/** Any one-off notification (the upload page's started/finished pushes). */
export function broadcastPush(payload: PushPayload): Promise<void> {
  return broadcast(payload);
}

async function broadcast(payload: PushPayload): Promise<void> {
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
  await broadcast({ title: `${name} replied`, body: body.slice(0, 120), url });
}

/** An automated line's Mac stopped checking in during sending hours (cron/imessage-lines). */
export async function notifyLineOffline(phone: string, lastSeenAt: Date, timeZone: string): Promise<void> {
  const area = phone.replace(/^\+1/, "").slice(0, 3);
  const since = lastSeenAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone });
  await broadcast({
    title: `${area} Mac offline`,
    body: `Automatic texting from the ${area} has stopped since ${since}. It resumes on its own when the Mac is back online.`,
    url: "/",
  });
}
