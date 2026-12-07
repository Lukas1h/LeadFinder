/**
 * Meta lead ads <-> LeadFinder (docs/AGENT-GUIDE.md "Meta lead ads").
 *
 * In: Meta's `leadgen` Page webhook (/api/webhooks/meta) hands over a lead id;
 * its answers are fetched from the Graph API, the agent found (phone, then
 * email) or created as `interested`, an inbound interaction logged and Lukas
 * pushed.
 *
 * Out: Conversions API CRM events on the Page's dataset, keyed by the lead id:
 * "Lead" when it comes in, "Booked" when that agent books a shoot. With
 * "Conversion leads" as the ad set's goal, Meta then optimizes for the people
 * who turn into jobs. Nothing here contacts an agent.
 *
 * Env: META_APP_SECRET (webhook signature + appsecret_proof),
 * META_VERIFY_TOKEN (webhook subscribe handshake), META_ACCESS_TOKEN (a Page
 * or system-user token with leads_retrieval), META_DATASET_ID (the dataset /
 * pixel the lead forms are connected to in Events Manager),
 * META_CAPI_ACCESS_TOKEN (optional, defaults to META_ACCESS_TOKEN),
 * META_TEST_EVENT_CODE (optional, routes CAPI events to Test events).
 */
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { and, eq, gte, isNull, isNotNull, lt, asc, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, agentInteractions, bookings, bookingLineItems, metaLeads, type MetaLead } from "@/db/schema";
import { normalizeEmail, normalizeName, normalizePhone, EMAIL_RE } from "@/lib/normalize";
import { broadcastPush } from "@/lib/push";

const GRAPH = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION ?? "v24.0"}`;
const LEAD_SOURCE = "LeadFinder";
const MAX_FETCH_ATTEMPTS = 5;

// ---------------------------------------------------------------- webhook

export function verifyMetaSignature(rawBody: string, header: string | null): boolean {
  const secret = process.env.META_APP_SECRET;
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const given = header.slice("sha256=".length);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
}

export interface LeadgenChange {
  leadgen_id: string;
  page_id?: string;
  form_id?: string;
  ad_id?: string;
  adgroup_id?: string;
  created_time?: number;
}

/** The leadgen changes in a Page webhook body. */
export function leadgenChanges(body: unknown): LeadgenChange[] {
  const out: LeadgenChange[] = [];
  const entries = (body as { object?: string; entry?: unknown[] })?.entry;
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    const changes = (entry as { changes?: { field?: string; value?: LeadgenChange }[] }).changes ?? [];
    for (const change of changes) {
      if (change.field === "leadgen" && change.value?.leadgen_id) {
        out.push({ ...change.value, leadgen_id: String(change.value.leadgen_id) });
      }
    }
  }
  return out;
}

/** Records the lead (idempotent: Meta retries deliveries) and returns its row id. */
export async function recordLeadgen(change: LeadgenChange): Promise<string | null> {
  const [row] = await db
    .insert(metaLeads)
    .values({
      leadgenId: change.leadgen_id,
      pageId: change.page_id ? String(change.page_id) : null,
      formId: change.form_id ? String(change.form_id) : null,
      adId: change.ad_id ? String(change.ad_id) : null,
      adsetId: change.adgroup_id ? String(change.adgroup_id) : null,
      leadCreatedAt: change.created_time ? new Date(change.created_time * 1000) : null,
    })
    .onConflictDoNothing({ target: metaLeads.leadgenId })
    .returning({ id: metaLeads.id });
  return row?.id ?? null;
}

// ---------------------------------------------------------------- Graph API

function appsecretProof(token: string): string | null {
  const secret = process.env.META_APP_SECRET;
  return secret ? createHmac("sha256", secret).update(token).digest("hex") : null;
}

interface GraphLead {
  id: string;
  created_time?: string;
  field_data?: { name: string; values: string[] }[];
  ad_id?: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
  platform?: string;
  is_organic?: boolean;
}

async function fetchLead(leadgenId: string): Promise<GraphLead> {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) throw new Error("META_ACCESS_TOKEN not set");
  const params = new URLSearchParams({
    fields: "created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic",
    access_token: token,
  });
  const proof = appsecretProof(token);
  if (proof) params.set("appsecret_proof", proof);
  const res = await fetch(`${GRAPH}/${encodeURIComponent(leadgenId)}?${params}`, { cache: "no-store" });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Graph ${res.status}: ${JSON.stringify((json as { error?: unknown }).error ?? json).slice(0, 300)}`);
  return json as GraphLead;
}

/** First answer whose question key matches one of `keys`. */
function answer(fields: { name: string; values: string[] }[], ...keys: string[]): string | null {
  for (const key of keys) {
    const f = fields.find((x) => x.name.toLowerCase() === key);
    const v = f?.values?.find((s) => s?.trim());
    if (v) return v.trim();
  }
  return null;
}

function parseContact(fields: { name: string; values: string[] }[]) {
  const full = answer(fields, "full_name", "name");
  const first = answer(fields, "first_name");
  const last = answer(fields, "last_name");
  const name = full ?? ([first, last].filter(Boolean).join(" ") || null);
  const rawPhone = answer(fields, "phone_number", "phone");
  const phone = rawPhone ? normalizePhone(rawPhone) : null;
  const rawEmail = answer(fields, "email", "work_email");
  const email = rawEmail && EMAIL_RE.test(rawEmail) ? normalizeEmail(rawEmail) : null;
  const city = answer(fields, "city");
  return { name: name ? normalizeName(name) : null, phone: phone && /^\d{3}-\d{3}-\d{4}$/.test(phone) ? phone : null, email, city };
}

const STANDARD_KEYS = new Set(["full_name", "name", "first_name", "last_name", "phone_number", "phone", "email", "work_email"]);

/** Answers to the form's own questions, for the interaction note. */
function customAnswers(fields: { name: string; values: string[] }[]): string {
  return fields
    .filter((f) => !STANDARD_KEYS.has(f.name.toLowerCase()) && f.values?.some((v) => v?.trim()))
    .map((f) => `${f.name.replace(/_/g, " ")}: ${f.values.join(", ")}`)
    .join("; ");
}

// ---------------------------------------------------------------- intake

/** Agent statuses a form fill moves to `interested` (they raised a hand). */
const BUMP_FROM = new Set(["cold", "warm", "declined", "ignored"]);

/**
 * Fetches the lead's answers, links or creates the agent, logs the form fill
 * as an inbound interaction, pushes Lukas, and sends the "Lead" CRM event.
 * Safe to re-run: a processed lead is skipped.
 */
export async function processMetaLead(id: string): Promise<{ ok: boolean; error?: string }> {
  const [lead] = await db.select().from(metaLeads).where(eq(metaLeads.id, id));
  if (!lead) return { ok: false, error: "no such lead" };
  if (lead.processedAt) return { ok: true };

  let graph: GraphLead;
  try {
    graph = await fetchLead(lead.leadgenId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .update(metaLeads)
      .set({ fetchError: message, fetchAttempts: sql`${metaLeads.fetchAttempts} + 1` })
      .where(eq(metaLeads.id, id));
    console.error("meta lead fetch failed", lead.leadgenId, message);
    return { ok: false, error: message };
  }

  const fields = graph.field_data ?? [];
  const contact = parseContact(fields);
  const agentId = await linkAgent(contact);
  const createdAt = graph.created_time ? new Date(graph.created_time) : lead.leadCreatedAt ?? lead.receivedAt;

  await db
    .update(metaLeads)
    .set({
      agentId,
      fieldData: fields,
      name: contact.name,
      phone: contact.phone,
      email: contact.email,
      formId: graph.form_id ?? lead.formId,
      adId: graph.ad_id ?? lead.adId,
      adName: graph.ad_name ?? null,
      adsetId: graph.adset_id ?? lead.adsetId,
      adsetName: graph.adset_name ?? null,
      campaignId: graph.campaign_id ?? null,
      campaignName: graph.campaign_name ?? null,
      platform: graph.platform ?? null,
      isOrganic: graph.is_organic ?? null,
      leadCreatedAt: createdAt,
      processedAt: new Date(),
      fetchError: null,
      fetchAttempts: sql`${metaLeads.fetchAttempts} + 1`,
    })
    .where(eq(metaLeads.id, id));

  if (agentId) {
    const extra = customAnswers(fields);
    const where = [graph.campaign_name, graph.ad_name].filter(Boolean).join(" / ");
    await db.insert(agentInteractions).values({
      agentId,
      channel: "other",
      direction: "inbound",
      note: `Filled out the Meta instant form${where ? ` (${where})` : ""}.${extra ? ` ${extra}` : ""}`,
      occurredAt: createdAt,
      source: "app",
    });
  }

  await broadcastPush({
    title: "New Meta lead",
    body: [contact.name ?? "Someone", contact.phone ?? contact.email, graph.campaign_name].filter(Boolean).join(" · "),
    url: "/agents",
  }).catch((err) => console.error("meta lead push failed", err));

  const leadEvent = await sendCrmEvent({
    eventName: "Lead",
    eventId: `lead:${lead.leadgenId}`,
    eventTime: createdAt,
    leadgenId: lead.leadgenId,
    email: contact.email,
    phone: contact.phone,
  });
  if (leadEvent.ok) await db.update(metaLeads).set({ leadEventSentAt: new Date() }).where(eq(metaLeads.id, id));

  // An agent already booked since the form fill (a re-run after a long outage).
  await reportBookedForAgent(agentId);
  return { ok: true };
}

/** Finds the agent by phone, then email; fills gaps; else creates one. */
async function linkAgent(c: ReturnType<typeof parseContact>): Promise<string | null> {
  if (!c.phone && !c.email) return null;
  let [agent] = c.phone ? await db.select().from(agents).where(eq(agents.phone, c.phone)) : [];
  if (!agent && c.email) [agent] = await db.select().from(agents).where(eq(agents.email, c.email));

  if (!agent) {
    const [row] = await db
      .insert(agents)
      .values({
        name: c.name,
        phone: c.phone,
        email: c.email,
        homeCity: c.city,
        relationshipStatus: "interested",
        notes: `Meta instant form lead, ${new Date().toISOString().slice(0, 10)}.`,
      })
      .returning({ id: agents.id });
    return row?.id ?? null;
  }

  const patch: Partial<typeof agents.$inferInsert> = {};
  if (!agent.name && c.name) patch.name = c.name;
  if (!agent.homeCity && c.city) patch.homeCity = c.city;
  if (BUMP_FROM.has(agent.relationshipStatus)) {
    patch.relationshipStatus = "interested";
    patch.declinedAt = null;
    patch.ignoredAt = null;
  }
  if (Object.keys(patch).length) await db.update(agents).set(patch).where(eq(agents.id, agent.id));
  // Phone/email are unique across agents: only fill them when nobody else has them.
  for (const key of ["phone", "email"] as const) {
    if (!agent[key] && c[key]) {
      await db
        .update(agents)
        .set({ [key]: c[key] })
        .where(eq(agents.id, agent.id))
        .catch(() => {});
    }
  }
  return agent.id;
}

// ---------------------------------------------------------------- Conversions API

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

interface CrmEvent {
  eventName: string;
  eventId: string;
  eventTime: Date;
  leadgenId: string;
  email?: string | null;
  phone?: string | null;
  value?: number;
}

/** One CRM stage event to the dataset. Never throws. */
async function sendCrmEvent(e: CrmEvent): Promise<{ ok: boolean; error?: string; skipped?: boolean }> {
  const dataset = process.env.META_DATASET_ID;
  const token = process.env.META_CAPI_ACCESS_TOKEN ?? process.env.META_ACCESS_TOKEN;
  if (!dataset || !token) return { ok: false, skipped: true, error: "META_DATASET_ID / access token not set" };

  // Meta rejects event_time more than 7 days old.
  const oldest = Date.now() - 6.5 * 86400_000;
  const eventTime = Math.floor(Math.max(e.eventTime.getTime(), oldest) / 1000);
  const leadId = Number(e.leadgenId);
  const userData: Record<string, unknown> = { lead_id: Number.isSafeInteger(leadId) ? leadId : e.leadgenId };
  if (e.email) userData.em = [sha256(e.email.trim().toLowerCase())];
  const digits = e.phone?.replace(/\D/g, "");
  if (digits?.length === 10) userData.ph = [sha256(`1${digits}`)];

  const customData: Record<string, unknown> = { event_source: "crm", lead_event_source: LEAD_SOURCE };
  if (e.value && e.value > 0) {
    customData.value = e.value;
    customData.currency = "USD";
  }

  const body: Record<string, unknown> = {
    data: [
      {
        event_name: e.eventName,
        event_time: eventTime,
        event_id: e.eventId,
        action_source: "system_generated",
        user_data: userData,
        custom_data: customData,
      },
    ],
  };
  if (process.env.META_TEST_EVENT_CODE) body.test_event_code = process.env.META_TEST_EVENT_CODE;

  const params = new URLSearchParams({ access_token: token });
  const proof = appsecretProof(token);
  if (proof && !process.env.META_CAPI_ACCESS_TOKEN) params.set("appsecret_proof", proof);
  try {
    const res = await fetch(`${GRAPH}/${encodeURIComponent(dataset)}/events?${params}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    if (res.ok) return { ok: true };
    const text = await res.text();
    console.error("meta capi failed", e.eventName, res.status, text.slice(0, 500));
    return { ok: false, error: `${res.status}: ${text.slice(0, 300)}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Sends "Booked" for every Meta lead of this agent's that has a booking made
 * after the form fill and hasn't been reported. Called after a booking is
 * created and by the meta cron (which catches bookings whose agent was set
 * later, and Meta outages). Never throws.
 */
export async function reportBookedForAgent(agentId: string | null | undefined): Promise<void> {
  if (!agentId) return;
  try {
    const leads = await db
      .select()
      .from(metaLeads)
      .where(and(eq(metaLeads.agentId, agentId), isNull(metaLeads.bookedEventSentAt), isNotNull(metaLeads.processedAt)));
    for (const lead of leads) await reportBooked(lead);
  } catch (err) {
    console.error("meta booked report failed", agentId, err);
  }
}

async function reportBooked(lead: MetaLead): Promise<void> {
  if (!lead.agentId) return;
  const since = lead.leadCreatedAt ?? lead.receivedAt;
  const [booking] = await db
    .select({ id: bookings.id, createdAt: bookings.createdAt })
    .from(bookings)
    .where(and(eq(bookings.contactAgentId, lead.agentId), gte(bookings.createdAt, since)))
    .orderBy(asc(bookings.createdAt))
    .limit(1);
  if (!booking) return;

  const [{ total } = { total: 0 }] = await db
    .select({ total: sql<number>`coalesce(sum(${bookingLineItems.amount}), 0)::int` })
    .from(bookingLineItems)
    .where(eq(bookingLineItems.bookingId, booking.id));

  const result = await sendCrmEvent({
    eventName: "Booked",
    eventId: `booked:${lead.leadgenId}`,
    eventTime: booking.createdAt,
    leadgenId: lead.leadgenId,
    email: lead.email,
    phone: lead.phone,
    value: total,
  });
  if (result.skipped) return;
  await db
    .update(metaLeads)
    .set(
      result.ok
        ? { bookingId: booking.id, bookedEventSentAt: new Date(), bookedEventError: null }
        : { bookingId: booking.id, bookedEventError: result.error ?? "failed" },
    )
    .where(eq(metaLeads.id, lead.id));
}

/** The meta cron: retry unfetched leads, then report any unreported bookings. */
export async function syncMetaLeads(): Promise<{ retried: number; agentsChecked: number }> {
  const pending = await db
    .select({ id: metaLeads.id })
    .from(metaLeads)
    .where(and(isNull(metaLeads.processedAt), lt(metaLeads.fetchAttempts, MAX_FETCH_ATTEMPTS)));
  for (const p of pending) await processMetaLead(p.id);

  const open = await db
    .selectDistinct({ agentId: metaLeads.agentId })
    .from(metaLeads)
    .where(
      and(
        isNull(metaLeads.bookedEventSentAt),
        isNotNull(metaLeads.agentId),
        isNotNull(metaLeads.processedAt),
        // Past 90 days a booking is no longer this ad's doing.
        gte(metaLeads.receivedAt, new Date(Date.now() - 90 * 86400_000)),
      ),
    );
  for (const o of open) await reportBookedForAgent(o.agentId);
  return { retried: pending.length, agentsChecked: open.length };
}
