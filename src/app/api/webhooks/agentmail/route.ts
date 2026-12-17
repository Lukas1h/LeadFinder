import { Webhook } from "svix";
import { db } from "@/db";
import { alertEmails, listings } from "@/db/schema";
import { inArray } from "drizzle-orm";
import { fetchFullListing, zillowLinkFromZpid } from "@/lib/zillapi";
import { fetchCompassListing } from "@/lib/compass";
import { parseAlertCards, type AlertCard } from "@/lib/alertCards";
import { isUnderPriceFloor, isBuilderExcluded } from "@/lib/leadSections";
import { getBuilderBrokerConfig, type BuilderBrokerConfig } from "@/lib/builderBrokers";
import { insertAndEnrichListings, retryMissingPhotoScores } from "@/lib/sync";
import { fetchAgentMailMessage } from "@/lib/agentmail";
import { applyPriceCutsToExisting, parseEmailPriceCuts } from "@/lib/priceCuts";
import { alertKindFromStats, parseAlertEmailStats } from "@/lib/alertEmailStats";
import type { NewListing } from "@/db/schema";

// See matching comment in src/app/page.tsx — Hobby plan's real ceiling is
// 300s with Fluid compute, and 60 wasn't leaving enough margin.
export const maxDuration = 300;

// AgentMail sends "message.received" events for inbound mail, signed via
// Svix (same HMAC scheme as e.g. Clerk/Resend webhooks). Zillow alert
// emails link listings as https://www.zillow.com/homedetails/{zpid}_zpid/
// — this regex pulls zpids out of the raw HTML/text body. Global-flagged
// on purpose now (extractLeadZpids below always builds a fresh RegExp
// per call via matchAll's own copy, so there's no cross-call lastIndex
// state to worry about — see extractLeadZpids' own comment).
const ZPID_RE = /(\d+)_zpid/g;

interface AgentMailMessageReceived {
  // AgentMail's real envelope carries the event kind in `event_type`
  // ("message.received", "message.received.spam", etc) — `type` is a
  // separate, constant field (always "event"). Verified 2026-09-04 against
  // docs.agentmail.to/api-reference/webhooks/events/message-received.md
  // after a real forwarded email produced a 200 with zero DB/Zillapi calls:
  // the route had been checking the wrong field (`type`) since day one, so
  // every genuine AgentMail delivery silently no-op'd despite my own
  // synthetic tests "passing" (they matched my own wrong assumption).
  type?: string;
  event_type?: string;
  message?: {
    message_id?: string;
    inbox_id?: string;
    subject?: string;
    html?: string;
    text?: string;
    // AgentMail's Message object carries the raw headers map, X-CID included
    // (docs.agentmail.to/api-reference/inboxes/messages/get). The inline copy
    // in a webhook event doesn't always include them, hence the fallback to
    // the refetched message and then to the email's own shape.
    headers?: Record<string, string>;
  };
}

// Trying to enumerate every "this means a fresh lead" subject phrasing was
// a losing game — three different real formats ("Newly listed!"/"New
// Listing: <addr>", "Just listed at $<price> in <area>", "<N> Result(s)
// for '<saved search>'") each slipped through a narrower include-list
// before being caught, one at a time, each time after a real email had
// already been silently dropped. Flipped 2026-09-05 to an exclude-list
// instead: accept anything except the alert types that are clearly NOT an
// outreach opportunity. None of these exact phrases are verified against
// a real subject line yet (no example seen so far) — written defensively
// from Zillow's known alert categories, to be corrected the first time
// one of these actually fires.
const EXCLUDED_ALERT_RE = /sale pending|pending sale|\bsold\b|off.?market|tour reminder|open house reminder/i;

// Rental saved searches (2026-10-19, testing whether Zillow emails rental
// alerts at all, for property-manager outreach) share this inbox. Their
// alerts must not become agent leads or spend Zillapi credits, so they stop
// here; the message itself stays in AgentMail. Rental prices read "$1,850/mo",
// which none of 40 recent for-sale alerts contained.
const RENTAL_SUBJECT_RE = /\brental|for rent\b/i;
const RENTAL_PRICE_RE = /\$\s?[\d,.]+K?\s*\/\s*mo\b/i;

// Zillow's "New Listing: <addr>. Your search" digest (and the "instant
// home recs" price-cut alert, e.g. "A $5K price cut in Sutherlin") puts
// the one real result first, then a recommendation carousel — headed
// "Our recommendations for you" / "Based on your recent activity" /
// "Improve your recommendations" depending on the template — linking
// several unrelated listings. Verified against real emails: one digest
// had 7 unique zpids total, only the first matched the subject; another
// (a price-cut alert, 2026-09-20) had the same shape but its carousel
// heading wasn't one of the two patterns previously matched here, so all
// 6 carousel zpids slipped through as if they were the real result.
//
// Rather than discard the carousel outright (a genuinely new listing can
// legitimately show up as a "recommendation"), zpids found after this
// marker are kept but only trusted if the listing itself is recent — see
// RECOMMENDATION_MAX_AGE_DAYS below.
const RECOMMENDATIONS_SECTION_RE = /our recommendations for you|based on your recent activity|improve your recommendations/i;

// How new a "recommended" listing has to be (by Zillow's own daysOnZillow)
// to be trusted as a real lead rather than noise from the recommendation
// carousel. A zpid that appears in the email's main body (before the
// recommendations marker) is always trusted regardless of age — the email
// is specifically about that listing (e.g. a price cut on a long-listed
// property), so its own listing age says nothing about relevance.
const RECOMMENDATION_MAX_AGE_DAYS = 10;

/**
 * Splits every zpid mentioned in an alert's body into "trusted" (appears
 * before any recommendations-section marker, or the email has no such
 * section at all) and "recommended" (appears only after one). A
 * single-listing alert repeats its one zpid 2-3x (thumbnail/address/
 * button links to the same property) — deduping with a Set collapses
 * that back to one. A "<N> Result(s) for" digest genuinely contains N
 * different real results — verified against two real emails ("2 Results
 * for 'Newest Luxury Listings in Eugene'" → 2 unique zpids, "1 Result for
 * 'New Douglas Listings'" → 1) — so all of them land in `trusted`, not
 * just the first.
 */
function splitLeadZpids(body: string): { trusted: string[]; recommended: string[] } {
  const cut = body.search(RECOMMENDATIONS_SECTION_RE);
  if (cut === -1) {
    return { trusted: [...new Set([...body.matchAll(ZPID_RE)].map((m) => m[1]))], recommended: [] };
  }
  const trusted = [...new Set([...body.slice(0, cut).matchAll(ZPID_RE)].map((m) => m[1]))];
  const trustedSet = new Set(trusted);
  const recommended = [...new Set([...body.slice(cut).matchAll(ZPID_RE)].map((m) => m[1]))].filter(
    (z) => !trustedSet.has(z)
  );
  return { trusted, recommended };
}

/**
 * Zillow's alert kind lives in the X-CID header ("instantsearchdigest",
 * "instantsavedsearch", …), but header case depends on the sender. Null when
 * the message doesn't expose headers at all.
 */
function headerValue(headers: Record<string, string> | undefined, name: string): string | null {
  if (!headers) return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * fetchAgentMailMessage types only the body parts it was written for, but it
 * returns AgentMail's whole Message object, headers included.
 */
function agentMailHeaders(message: { html?: string; text?: string }): Record<string, string> | undefined {
  const headers = (message as unknown as { headers?: unknown }).headers;
  return headers != null && typeof headers === "object" ? (headers as Record<string, string>) : undefined;
}

/**
 * One health row per alert email (see alertEmails in src/db/schema.ts), for
 * spotting saved searches Zillow's 10-item digest cap is truncating. Logged
 * for ignored/rental/excluded emails too — cheap, and those still say what
 * their search looks like. Never throws: the email's own handling must not
 * depend on this row landing, so a failure is only console.error'd.
 */
async function recordAlertEmail(opts: {
  subject: string;
  text: string;
  kind: string | null;
  zpidsFound: number;
  inserted: number;
}): Promise<void> {
  try {
    const stats = parseAlertEmailStats(opts.subject, opts.text);
    await db.insert(alertEmails).values({
      searchName: stats.searchName,
      kind: opts.kind ?? alertKindFromStats(stats),
      subject: opts.subject || null,
      newListings: stats.newListings,
      itemsTotal: stats.itemsTotal,
      cardsShown: stats.cardsShown,
      truncated: stats.truncated,
      zpidsFound: opts.zpidsFound,
      inserted: opts.inserted,
    });
  } catch (error) {
    console.error("agentmail webhook: alert email log failed", opts.subject, error);
  }
}

export async function POST(req: Request) {
  try {
    return await handle(req);
  } catch (err) {
    console.error("agentmail webhook error", err);
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

async function handle(req: Request): Promise<Response> {
  const secret = process.env.AGENTMAIL_WEBHOOK_SECRET;
  if (!secret) {
    console.error("AGENTMAIL_WEBHOOK_SECRET is not set");
    return new Response("Webhook not configured", { status: 500 });
  }

  const payload = await req.text();
  const headers = {
    "svix-id": req.headers.get("svix-id") ?? "",
    "svix-timestamp": req.headers.get("svix-timestamp") ?? "",
    "svix-signature": req.headers.get("svix-signature") ?? "",
  };

  try {
    // verify() only validates the signature and returns undefined (by
    // design, per node_modules/svix/src/webhook.ts) — it does NOT hand back
    // the parsed payload the way e.g. Stripe's SDK does, so the body still
    // has to be parsed separately below.
    new Webhook(secret).verify(payload, headers);
  } catch {
    return new Response("Invalid signature", { status: 401 });
  }

  const event = JSON.parse(payload) as AgentMailMessageReceived;

  if (event.event_type !== "message.received") {
    // Logged rather than silently dropped — this exact class of bug (a
    // field-name mismatch nobody noticed because the response was still a
    // clean 200) is what caused two real forwarded emails to vanish with
    // no trace before this was caught.
    console.log("agentmail webhook: ignoring event_type", event.event_type, "raw type field:", event.type);
    return new Response("Ignored", { status: 200 });
  }

  const subject = event.message?.subject ?? "";
  let xcid = headerValue(event.message?.headers, "x-cid");
  if (EXCLUDED_ALERT_RE.test(subject)) {
    console.log("agentmail webhook: excluded alert type:", subject);
    await recordAlertEmail({ subject, text: event.message?.text ?? "", kind: xcid, zpidsFound: 0, inserted: 0 });
    return new Response("Ignored: not an outreach opportunity", { status: 200 });
  }

  let html = event.message?.html ?? "";
  let text = event.message?.text ?? "";
  let body = html + " " + text;
  let { trusted, recommended } = splitLeadZpids(body);

  if (trusted.length === 0 && recommended.length === 0 && event.message?.message_id && event.message?.inbox_id) {
    // The webhook's inline body didn't contain a zpid — re-fetch the
    // message directly rather than trusting the inline copy, since a real
    // delivery has already been seen where the two disagreed (see
    // fetchAgentMailMessage's doc comment).
    const full = await fetchAgentMailMessage(event.message.inbox_id, event.message.message_id);
    if (full) {
      html = full.html ?? "";
      text = full.text ?? "";
      body = html + " " + text;
      ({ trusted, recommended } = splitLeadZpids(body));
      xcid = xcid ?? headerValue(agentMailHeaders(full), "x-cid");
    }
  }

  if (RENTAL_SUBJECT_RE.test(subject) || RENTAL_PRICE_RE.test(body)) {
    console.log("agentmail webhook: rental alert, not a lead:", subject);
    await recordAlertEmail({ subject, text, kind: xcid, zpidsFound: 0, inserted: 0 });
    return new Response("Ignored: rental alert", { status: 200 });
  }

  const zpids = [...trusted, ...recommended];
  if (zpids.length === 0) {
    console.log("agentmail webhook: no zpid found, subject:", subject);
    await recordAlertEmail({ subject, text, kind: xcid, zpidsFound: 0, inserted: 0 });
    return new Response("No zpid found", { status: 200 });
  }

  const existingRows = await db.select({ zpid: listings.zpid }).from(listings).where(inArray(listings.zpid, zpids));
  const existingZpids = new Set(existingRows.map((r) => r.zpid));
  const trustedSet = new Set(trusted);
  const newZpids = zpids.filter((z) => !existingZpids.has(z));

  // Price cuts announced in the email (only for the email's own results, not
  // the recommendation carousel). Cuts on listings we already have were
  // previously dropped along with the rest of the alert — now they're
  // recorded, and a weak-photo one goes back in the leads queue.
  const priceCuts = parseEmailPriceCuts(text, html).filter((c) => trustedSet.has(c.zpid));
  const priceCutByZpid = new Map(priceCuts.map((c) => [c.zpid, c]));
  const priceCutsApplied = await applyPriceCutsToExisting(priceCuts.filter((c) => existingZpids.has(c.zpid)));

  // Free sources first: the email's own card for each listing, then Compass.
  // Zillapi is only paid for what neither can answer (see lookUpAlertListing).
  const cards = parseAlertCards(text);
  const brokerConfig = await getBuilderBrokerConfig();
  const agentEmails = new Map<string, string>();
  const paths: Record<AlertLookup["source"], number> = { compass: 0, email: 0, zillapi: 0, skipped: 0 };
  const fetched: (NewListing | null)[] = [];
  for (let i = 0; i < newZpids.length; i += 2) {
    const batch = await Promise.all(
      newZpids.slice(i, i + 2).map((zpid) => lookUpAlertListing(zpid, cards.get(zpid), trustedSet.has(zpid), brokerConfig))
    );
    for (const found of batch) {
      paths[found.source]++;
      if (found.agentEmail && found.listing) agentEmails.set(found.listing.zpid, found.agentEmail);
      fetched.push(found.listing);
    }
  }
  const recommendationCutoff = new Date(Date.now() - RECOMMENDATION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const staleRecommendations: string[] = [];
  const candidates = fetched
    .filter((l): l is NewListing => l !== null)
    .filter((l) => {
      if (trustedSet.has(l.zpid)) return true;
      const recent = l.listedAt != null && l.listedAt >= recommendationCutoff;
      if (!recent) staleRecommendations.push(l.zpid);
      return recent;
    })
    .map((l) => {
      // The fetched price history usually already has this cut; the email's
      // copy only fills in when the history didn't (or wasn't returned).
      const cut = priceCutByZpid.get(l.zpid);
      const fromEmail =
        cut && !l.priceCutAt
          ? { priceCutAt: cut.cutAt, priceCutAmount: cut.amount, priceCutCount: Math.max(l.priceCutCount ?? 0, 1) }
          : {};
      return { ...l, ...fromEmail, sourceLabel: "Zillow email alert" } satisfies NewListing;
    });

  // fetchFullListing already asked Zillapi about the agent.
  const inserted = await insertAndEnrichListings(candidates, { agentAlreadyFetched: true, agentEmails });
  await recordAlertEmail({ subject, text, kind: xcid, zpidsFound: zpids.length, inserted });

  // Listings arrive here all day and the sync cron runs once, so this is where
  // a backlog of unscored listings (scoring was down, then came back) gets
  // worked off. A few per alert; it stops at once if scoring is still down.
  await retryMissingPhotoScores(8).catch((error) => console.error("agentmail webhook: score retry failed", error));

  if (staleRecommendations.length > 0) {
    console.log("agentmail webhook: skipped stale recommendations", staleRecommendations);
  }

  return Response.json({
    zpids,
    alreadyExisted: existingZpids.size,
    skippedStaleRecommendations: staleRecommendations.length,
    // Where each new listing's details came from: only "zillapi" costs a credit.
    lookups: paths,
    fetchFailed: newZpids.length - candidates.length - staleRecommendations.length - paths.skipped,
    inserted,
    priceCutsApplied,
  });
}

interface AlertLookup {
  listing: NewListing | null;
  agentEmail?: string | null;
  source: "compass" | "email" | "zillapi" | "skipped";
}

/** Under the price floor, a builder, or a brokerage with its own photographers: the unlikely rules, on the email's card alone. */
function unlikelyFromCard(card: AlertCard, brokerConfig: BuilderBrokerConfig): boolean {
  // The card has no property type, but a lot is the one listing with neither
  // bedrooms nor square footage, so it gets land's lower floor.
  const homeType = !card.bedrooms && card.livingArea == null ? "LOT" : null;
  if (isUnderPriceFloor(card.price, homeType)) return true;
  // The full builder rules on what a card carries: builder/corporate broker,
  // a "Plan" address, and soft signals from the card fields (no house
  // number, $…990/999 pricing, Lot/Phase/Residence/Collection). The card has
  // no listing URL, score reasoning, photo count or agent volume, so those
  // signals simply don't fire here — the fetched row's section refresh
  // applies the rest.
  return isBuilderExcluded({
    price: card.price,
    score: null,
    homeType,
    brokerName: card.brokerName,
    address: card.address,
    builderBrokers: brokerConfig.builders,
    corporateBrokers: brokerConfig.corporates,
  });
}

/**
 * One new listing's details, as cheaply as they can be had. Zillapi was
 * costing about 3,000 credits a month over its plan (2026-10-17), one for
 * every listing an alert mentioned, while Compass has the same listing for
 * free about three times in four, agent email included.
 *
 * 1. Compass, found by the street and city on the email's card.
 * 2. If Compass can't help: a listing the email already shows is unlikely
 *    (under the price floor, a builder, Redfin) isn't getting texted anyway,
 *    so it's saved from the card alone, or dropped if it was only a
 *    recommendation.
 * 3. Otherwise, Zillapi. Recommendation-carousel listings included: over 400
 *    alerts (to 2026-10-17) Lukas texted 28% of the ones saved against 16% of
 *    his own searches' results, and one became a booking.
 */
async function lookUpAlertListing(
  zpid: string,
  card: AlertCard | undefined,
  trusted: boolean,
  brokerConfig: BuilderBrokerConfig
): Promise<AlertLookup> {
  if (card?.address && card.city) {
    const compass = await fetchCompassListing({ address: card.address, city: card.city, price: card.price, state: card.state }).catch(
      (error) => {
        console.error("agentmail webhook: compass lookup failed", zpid, error);
        return null;
      }
    );
    if (compass) {
      return {
        source: "compass",
        agentEmail: compass.agentEmail,
        listing: {
          ...compass.listing,
          zpid,
          listingUrl: zillowLinkFromZpid(zpid),
          // The email's spelling ("Exp Realty, Llc" vs Compass's capitals) when it has one.
          brokerName: card.brokerName ?? compass.listing.brokerName,
          price: card.price ?? compass.listing.price,
        },
      };
    }
    if (unlikelyFromCard(card, brokerConfig)) {
      // A carousel listing that's unlikely anyway isn't worth a row at all.
      if (!trusted) return { source: "skipped", listing: null };
      return {
        source: "email",
        listing: {
          zpid,
          address: card.address,
          city: card.city,
          state: card.state,
          price: card.price,
          bedrooms: card.bedrooms,
          bathrooms: card.bathrooms,
          livingArea: card.livingArea,
          brokerName: card.brokerName,
          listingUrl: zillowLinkFromZpid(zpid),
        },
      };
    }
  }
  return { source: "zillapi", listing: await fetchFullListing(zpid) };
}
