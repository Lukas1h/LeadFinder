// Newly licensed agents on the Leads page (2026-11-30).
//
// Brand-new licensees from the state rosters (California DRE, Oregon OREA),
// skip-traced for a cell number with Tracerfy and imported as cold agents by
// src/lib/newLicensees/ (agents.newAgentAddedAt set). They have no listing,
// so they get their own "Newly licensed" section on the Leads page, one card
// per agent, texted from the "Newly licensed" template (a message preset whose
// lead_section is NEW_AGENT_SECTION; text 1 plus its second message).
//
// A card stays until he texts them (any outbound contact) or passes on it.
// Once texted they're ordinary cold agents: any later listing of theirs goes
// to "Texted before" like everyone else's (hard rule 5).
//
// Server-only (queries the DB).

import { pickNextVariant, rotationSendCounts, type RotationEntry } from "@/lib/variantRotation";
import { and, count, eq, inArray, isNotNull, isNull, notExists, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  listings,
  messagePresetVariants,
  messagePresets,
  messageSends,
  type Agent,
} from "@/db/schema";
import { getMarkets } from "@/lib/marketsData";
import { variantsForMarket, type Market, type MarketIndex } from "@/lib/markets";
import { isNotCellLine } from "@/lib/leadSections";
import { tryRenderMessageBody, checkRenderedText } from "@/lib/messageTemplate";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import {
  expandPartsForSeed,
  partPicksForMessageSend,
  partPicksOrNull,
  partSeed,
} from "@/lib/template/parts";
import { normalizeName } from "@/lib/normalize";
import { presetSections } from "@/lib/presetSections";
import { clientOffices, officeKey, type OfficeClient } from "@/lib/clientOffices";

/** message_presets.lead_section value that targets this section. Never offered for a listing. */
export const NEW_AGENT_SECTION = "new_agent";
export const NEW_AGENT_SECTION_LABEL = "Newly licensed";
/**
 * The section's two templates (Lukas, 2026-11-30), picked automatically:
 * the office one when a client of his works at the new agent's brokerage
 * (officeClientFor, the same rule as the listing "same office" templates),
 * the generic one otherwise. Seeded by ensureNewAgentPreset only when
 * missing (by system_key), so his edits stick. {{office}} is the agent's
 * brokerage, {{area}} the market's wording ("in the Bend area").
 */
export const NEW_AGENT_PRESET_KEY = "New agent";
export const NEW_AGENT_OFFICE_PRESET_KEY = "New agent: office client";

const NEW_AGENT_SECOND_MESSAGE = "I was wondering if I could send a few samples and pricing?";
const NEW_AGENT_PRESETS = [
  {
    name: "New agent",
    systemKey: NEW_AGENT_PRESET_KEY,
    sameOffice: false,
    body:
      "Hey {{firstName}}! I'm Lukas, I run a real estate media business {{area}} and thought I'd reach out and say hi!\n\n" +
      "My business does photo, drone, video, floor plans, and print media.",
  },
  {
    name: "New agent: office client",
    systemKey: NEW_AGENT_OFFICE_PRESET_KEY,
    sameOffice: true,
    body:
      "Hey {{firstName}}! I'm Lukas, I work with some {{office}} agents handling real estate media for their listings, so I thought I'd reach out and say hi.\n\n" +
      "My business does photo, drone, video, floor plans, and print media.",
  },
];

/**
 * A client of his at the same brokerage brand as the new agent, for the office
 * template. Unlike a listing's same-office intro (officeClientFor: that exact
 * office, nearby), the text only claims "I work with some {{office}} agents",
 * which is true at the brand level: Troy at "Keller Williams" in Roseburg
 * makes it true for a new agent at "Keller Williams Realty Portland Premiere"
 * (Lukas, 2026-11-30). One office name has to be the other's leading words.
 * `office` is the shorter of the two names — the one both are part of, so
 * the text never names a specific office he hasn't worked with.
 */
function brandClientFor(
  offices: Map<string, OfficeClient[]>,
  brokerage: string | null
): { client: OfficeClient; office: string } | null {
  const mine = officeKey(brokerage);
  if (!mine || !brokerage) return null;
  for (const [key, clients] of offices) {
    const client = clients[0];
    if (!client) continue;
    if (mine === key || mine.startsWith(`${key} `)) return { client, office: client.brokerage };
    if (key.startsWith(`${mine} `)) return { client, office: brokerage };
  }
  return null;
}

/** {{office}} is filled by the template context (lib/template/context.ts), which strips the legal suffix. */

export interface NewAgentLead {
  agent: Agent;
  /** The tab the card lives under: mk.marketFor({ city: homeCity, state: licenseState }). */
  market: Market;
  /** First-license date, "YYYY-MM-DD". */
  licensedOn: string | null;
  /** "Roseville, CA" — homeCity and licenseState. */
  place: string | null;
  /** The template and variant the card's Text button sends; null when the preset has no enabled variant. */
  presetId: string | null;
  variantId: string | null;
  /** Rendered first text and second text ({{firstName}}, {{area}}, prices… filled in for this agent's market). */
  text1: string | null;
  text2: string | null;
  /** Every rendered message in order, first included, links split into their own texts. */
  messages: string[];
}

/**
 * The card's conditions, as one WHERE: imported as a new-agent lead, not yet
 * passed, still cold, has a phone, never contacted outbound (a text or call —
 * the card is gone once he has), no outbound interaction on file, and no open
 * listing of theirs (that would already show as a listing card on Leads).
 * `phoneLineType` is checked in JS with isNotCellLine, the same rule the
 * listing sections use.
 */
function cardConditions() {
  return and(
    isNotNull(agents.newAgentAddedAt),
    isNull(agents.newAgentPassedAt),
    eq(agents.relationshipStatus, "cold"),
    isNotNull(agents.phone),
    isNull(agents.lastContactedAt),
    notExists(
      db
        .select({ one: sql`1` })
        .from(agentInteractions)
        .where(and(eq(agentInteractions.agentId, agents.id), eq(agentInteractions.direction, "outbound")))
    ),
    notExists(
      db
        .select({ one: sql`1` })
        .from(listings)
        .where(and(eq(listings.agentId, agents.id), eq(listings.status, "new")))
    )
  );
}

/** Every agent who could still have a card (all markets), or just one agent's row. */
async function loadCardRows(agentId?: string): Promise<Agent[]> {
  return db
    .select()
    .from(agents)
    .where(and(cardConditions(), agentId ? eq(agents.id, agentId) : undefined));
}

interface NewAgentVariant {
  id: string;
  label: string;
  body: string;
  moreMessages: string[];
  market: string | null;
}

interface NewAgentTemplate {
  presetId: string;
  variants: NewAgentVariant[];
  /** Sends and weight per variant, for the rotation (same as getMessageOptions). */
  rotation: Map<string, RotationEntry>;
}

/** The "Newly licensed" preset, its enabled variants and their send counts; null when it isn't on file. */
async function loadTemplate(): Promise<NewAgentTemplate | null> {
  const [preset] = await db
    .select({ id: messagePresets.id })
    .from(messagePresets)
    .where(
      and(
        eq(messagePresets.systemKey, NEW_AGENT_PRESET_KEY),
        eq(messagePresets.channel, "sms"),
        isNull(messagePresets.archivedAt)
      )
    )
    .limit(1);
  if (!preset) return null;

  const [variants, rotation] = await Promise.all([
    db
      .select({
        id: messagePresetVariants.id,
        label: messagePresetVariants.label,
        body: messagePresetVariants.body,
        moreMessages: messagePresetVariants.moreMessages,
        market: messagePresetVariants.market,
      })
      .from(messagePresetVariants)
      .where(
        and(
          eq(messagePresetVariants.presetId, preset.id),
          eq(messagePresetVariants.enabled, true),
          isNull(messagePresetVariants.archivedAt)
        )
      ),
    rotationSendCounts(),
  ]);

  return {
    presetId: preset.id,
    variants,
    rotation,
  };
}

/**
 * The variant a card in `market` sends: the market's own enabled variants when
 * it has any, else the regular ones, then the next in the weighted rotation
 * (pickNextVariant) — the same rotation getMessageOptions uses so A/B stats stay honest.
 */
function pickVariant(template: NewAgentTemplate, market: Market): NewAgentVariant | null {
  const group = variantsForMarket(template.variants, market);
  return pickNextVariant(group, template.rotation, (v) => v.id);
}

/** All the variant's texts, rendered for this agent's own market ({{area}}, prices, {{firstName}}). */
async function renderTexts(
  variant: NewAgentVariant,
  agent: Agent,
  market: Market,
  mk: MarketIndex,
  presetId: string
): Promise<{
  text1: string;
  text2: string | null;
  messages: string[];
  error?: string;
  partPicks: Record<string, string> | null;
}> {
  // Rosters often shout the town ("ROSEVILLE"); a text shouldn't. Mixed-case
  // names (McKinleyville) are left alone, as in placeOf and normalizeName.
  const homeCity = agent.homeCity?.trim();
  const city = homeCity ? normalizeName(homeCity) : null;
  const extras = {
    markets: mk,
    marketKey: market,
    listingState: agent.licenseState,
    variant: variant.label,
    channel: "sms" as const,
    leadSection: NEW_AGENT_SECTION,
    office: agent.brokerage,
  };
  const expanded = await expandPartsForSeed(
    variantMessages(variant),
    partSeed({ agentId: agent.id, phone: agent.phone ?? agent.email, presetId })
  );
  if (!expanded.ok) {
    const error = expanded.errors.join("; ");
    return { text1: error, text2: null, messages: [], error, partPicks: null };
  }
  const rendered: string[] = [];
  for (const templateText of expanded.texts) {
    const message = tryRenderMessageBody(templateText, agent.name, null, city, null, null, extras);
    if ("error" in message) {
      return { text1: message.error, text2: null, messages: [], error: message.error, partPicks: null };
    }
    rendered.push(message.text);
  }
  const messages = splitLinkMessages(rendered);
  if (messages.length === 0) {
    const error = "The Newly licensed template has an empty variant";
    return { text1: error, text2: null, messages: [], error, partPicks: null };
  }
  return {
    text1: messages[0],
    text2: messages.slice(1).join("\n\n") || null,
    messages,
    partPicks: partPicksOrNull(expanded.picks),
  };
}

/** "Roseville, CA" — the city title-cased, the issuing state as stored. */
function placeOf(agent: Agent): string | null {
  const city = agent.homeCity?.trim();
  if (!city) return null;
  const state = (agent.licenseState ?? "").trim().toUpperCase();
  const name = normalizeName(city);
  return state ? `${name}, ${state}` : name;
}

/** Cards for one market's tab (null = every market), newest license first. */
export async function getNewAgentLeads(
  market: Market | null,
  options?: { readOnly?: boolean }
): Promise<NewAgentLead[]> {
  const mk = await getMarkets();
  // Idempotent: the seeded template has to exist before its variants can be read.
  if (!options?.readOnly) await ensureNewAgentPreset();
  const [rows, template] = await Promise.all([loadCardRows(), loadTemplate()]);

  const leads: NewAgentLead[] = [];
  for (const agent of rows) {
    if (isNotCellLine(agent.phoneLineType)) continue;
    const agentMarket = mk.marketFor({ city: agent.homeCity, state: agent.licenseState });
    if (market && agentMarket !== market) continue;

    const variant = template ? pickVariant(template, agentMarket) : null;
    const texts = variant && template ? await renderTexts(variant, agent, agentMarket, mk, template.presetId) : null;
    leads.push({
      agent,
      market: agentMarket,
      licensedOn: agent.licensedOn,
      place: placeOf(agent),
      presetId: variant && template ? template.presetId : null,
      variantId: variant?.id ?? null,
      text1: texts?.text1 ?? null,
      text2: texts?.text2 ?? null,
      messages: texts?.messages ?? [],
    });
  }

  // Newest license first; an agent with no date on file sorts last.
  leads.sort(
    (a, b) => (b.licensedOn ?? "").localeCompare(a.licensedOn ?? "") || (a.agent.name ?? "").localeCompare(b.agent.name ?? "")
  );
  return leads;
}

/** Creates the section's templates (generic + office client) when they're missing, by system_key. */
export async function ensureNewAgentPreset(): Promise<void> {
  const existing = await db
    .select({ systemKey: messagePresets.systemKey })
    .from(messagePresets)
    .where(inArray(messagePresets.systemKey, NEW_AGENT_PRESETS.map((p) => p.systemKey)));
  const have = new Set(existing.map((r) => r.systemKey));
  for (const p of NEW_AGENT_PRESETS) {
    if (have.has(p.systemKey)) continue;
    const [preset] = await db
      .insert(messagePresets)
      .values({
        name: p.name,
        systemKey: p.systemKey,
        type: "initial_outreach",
        channel: "sms",
        enabled: true,
        leadSection: NEW_AGENT_SECTION,
        sameOffice: p.sameOffice,
        // The text is about him, not a property — there's no listing to pitch.
        pitchesListing: false,
      })
      .returning({ id: messagePresets.id });
    await db.insert(messagePresetVariants).values({
      presetId: preset.id,
      label: "A",
      body: p.body,
      moreMessages: [NEW_AGENT_SECOND_MESSAGE],
    });
  }
}

/**
 * Records the send behind a card's Text tap: one message_sends row (agentId,
 * no listing, the preset and this variant, type initial_outreach, body =
 * both texts re-rendered on the server for this agent). Returns its id, or
 * null when the agent no longer has a card or the variant isn't the preset's.
 */
export async function recordNewAgentSend(agentId: string, variantId: string): Promise<string | null> {
  const mk = await getMarkets();
  // Recomputed, not passed in: the card may have gone (another tab's tap, a
  // pass, a reply) since the page rendered it.
  const [agent] = await loadCardRows(agentId);
  if (!agent || isNotCellLine(agent.phoneLineType)) return null;

  const agentMarket = mk.marketFor({ city: agent.homeCity, state: agent.licenseState });
  const template = await loadTemplate();
  if (!template) return null;
  // Only a variant this card could have offered: its own market's enabled ones.
  const variant = variantsForMarket(template.variants, agentMarket).find((v) => v.id === variantId);
  if (!variant) return null;

  const { text1, text2, error, partPicks } = await renderTexts(variant, agent, agentMarket, mk, template.presetId);
  if (error) return null;
  const [send] = await db
    .insert(messageSends)
    .values({
      agentId,
      listingId: null,
      presetId: template.presetId,
      variantId: variant.id,
      type: "initial_outreach",
      channel: "sms",
      sentAt: new Date(),
      // Both texts, the way one tap sends them (see coldFollowUp/record.ts).
      body: text2 ? `${text1}\n\n${text2}` : text1,
      recipientName: agent.name,
      partPicks,
    })
    .returning({ id: messageSends.id });
  return send?.id ?? null;
}

/** Takes the agent's card off the section (agents.newAgentPassedAt = now). */
export async function passNewAgent(agentId: string): Promise<void> {
  await db.update(agents).set({ newAgentPassedAt: new Date() }).where(eq(agents.id, agentId));
}

/**
 * One template choice for a listing-less agent lead, the same shape as the
 * listing send dialog's options (messageActions.ts PresetOption) so the web
 * dialog and the iPhone contact sheet show them the same way.
 */
export interface AgentLeadOption {
  presetId: string;
  presetName: string;
  /** Stable template id for automations (message_presets.system_key), when the preset has one. */
  systemKey?: string | null;
  variantId: string;
  variantLabel: string;
  text: string;
  recommended: boolean;
  blank?: boolean;
  /** Every message to send, first included, each link its own text (rendered). */
  messages?: string[];
  /** Everything after the first message, joined — what a web Text tap copies. */
  secondMessage?: string | null;
  /** Set when the template failed to render; text holds the error and the option can't be sent. */
  error?: string;
}

async function loadAgentLeadRows() {
  return db
    .select({
      presetId: messagePresets.id,
      presetName: messagePresets.name,
      systemKey: messagePresets.systemKey,
      protected: messagePresets.protected,
      leadSection: messagePresets.leadSection,
      sameOffice: messagePresets.sameOffice,
      variantId: messagePresetVariants.id,
      label: messagePresetVariants.label,
      body: messagePresetVariants.body,
      moreMessages: messagePresetVariants.moreMessages,
      market: messagePresetVariants.market,
    })
    .from(messagePresetVariants)
    .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
    .where(
      and(
        eq(messagePresets.type, "initial_outreach"),
        eq(messagePresets.channel, "sms"),
        eq(messagePresets.enabled, true),
        eq(messagePresets.aiGenerated, false),
        eq(messagePresets.quickActionOnly, false),
        isNull(messagePresets.archivedAt),
        eq(messagePresetVariants.enabled, true),
        isNull(messagePresetVariants.archivedAt)
      )
    )
    .orderBy(messagePresets.createdAt);
}

type AgentLeadRow = Awaited<ReturnType<typeof loadAgentLeadRows>>[number];

/** Shared read-only inputs for batch callers (cold equivalence script / coldQueueFacts). */
export interface AgentLeadPrefetch {
  mk?: MarketIndex;
  offices?: Map<string, OfficeClient[]>;
  rotation?: Map<string, RotationEntry>;
  rows?: AgentLeadRow[];
}

interface AgentOfferData {
  market: Market;
  brand: ReturnType<typeof brandClientFor>;
  officeClient: OfficeClient | null;
  /** Offered preset groups in creation order, already narrowed to the agent's market variants. */
  groups: AgentLeadRow[][];
  /** The exact same-office template pick.ts would choose (if offered and non-blank). */
  officeTemplate: string | null;
}

function agentOfferData(
  agent: Agent,
  mk: MarketIndex,
  offices: Map<string, OfficeClient[]>,
  rows: AgentLeadRow[]
): AgentOfferData {
  const market = mk.marketFor({ city: agent.homeCity, state: agent.licenseState });
  // A client of his at the agent's brokerage brand: then the office template
  // is true, offered and recommended; otherwise it's hidden.
  const brand = brandClientFor(offices, agent.brokerage);
  const officeClient = brand?.client ?? null;
  const offered = rows.filter(
    (r) =>
      r.protected ||
      (presetSections(r.leadSection).includes(NEW_AGENT_SECTION) && (!r.sameOffice || officeClient != null))
  );
  const byPreset = new Map<string, AgentLeadRow[]>();
  for (const r of offered) byPreset.set(r.presetId, [...(byPreset.get(r.presetId) ?? []), r]);
  const groups: AgentLeadRow[][] = [];
  for (const group of byPreset.values()) {
    const forMarket = variantsForMarket(group, market);
    if (forMarket.length > 0) groups.push(forMarket);
  }
  const officeGroup = groups.find((group) => group[0].sameOffice && !group[0].protected);
  return { market, brand, officeClient, groups, officeTemplate: officeGroup?.[0].presetName ?? null };
}

interface AgentLeadContext extends AgentOfferData {
  agent: Agent;
  mk: MarketIndex;
  rotation: Map<string, RotationEntry>;
}

async function loadAgentLeadContext(agentId: string, prefetch?: AgentLeadPrefetch): Promise<AgentLeadContext | null> {
  const mk = prefetch?.mk ?? (await getMarkets());
  const [agent] = await loadCardRows(agentId);
  if (!agent) return null;
  const [rows, offices, rotation] = await Promise.all([
    prefetch?.rows ? Promise.resolve(prefetch.rows) : loadAgentLeadRows(),
    prefetch?.offices ? Promise.resolve(prefetch.offices) : clientOffices(),
    prefetch?.rotation ? Promise.resolve(prefetch.rotation) : rotationSendCounts(),
  ]);
  const offer = agentOfferData(agent, mk, offices, rows);
  return { agent, mk, rotation, ...offer };
}

async function buildAgentLeadOptionsFromContext(context: AgentLeadContext): Promise<AgentLeadOption[]> {
  const { agent, mk, market, brand, officeClient, groups, rotation } = context;
  const options: AgentLeadOption[] = [];
  for (const group of groups) {
    const picked = pickNextVariant(group, rotation, (r) => r.variantId) ?? group[0];
    const extras = {
      markets: mk,
      marketKey: market,
      listingState: agent.licenseState,
      variant: picked.label,
      channel: "sms" as const,
      leadSection: NEW_AGENT_SECTION,
      office: brand?.office ?? agent.brokerage,
    };
    const renderedMessages: string[] = [];
    let renderError: string | undefined;
    const expanded = await expandPartsForSeed(
      variantMessages(picked),
      partSeed({ agentId: agent.id, phone: agent.phone ?? agent.email, presetId: picked.presetId })
    );
    if (!expanded.ok) renderError = expanded.errors.join("; ");
    for (const messageText of expanded.ok ? expanded.texts : []) {
      if (renderError) break;
      const message = tryRenderMessageBody(
        messageText,
        agent.name,
        null,
        agent.homeCity,
        officeClient?.name ?? null,
        null,
        extras
      );
      if ("error" in message) {
        renderError = message.error;
        break;
      }
      renderedMessages.push(message.text);
    }
    const messages = renderError ? [] : splitLinkMessages(renderedMessages);
    if (!renderError && messages.length === 0) renderError = `Template "${picked.presetName}" rendered empty`;
    options.push({
      presetId: picked.presetId,
      presetName: picked.presetName,
      systemKey: picked.systemKey ?? null,
      variantId: picked.variantId,
      variantLabel: picked.label,
      text: messages[0] ?? renderError ?? "",
      messages,
      error: renderError,
      recommended: picked.sameOffice,
      blank: picked.protected,
      secondMessage: messages.slice(1).join("\n\n") || null,
    });
  }
  // Recommended first (the office template when it applies, else the
  // generic one), then the rest, Blank last.
  if (!options.some((o) => o.recommended)) {
    const first = options.find((o) => !o.blank);
    if (first) first.recommended = true;
  }
  options.sort(
    (a, b) => Number(b.recommended) - Number(a.recommended) || Number(a.blank ?? false) - Number(b.blank ?? false)
  );
  return options;
}

/**
 * The contact sheet's templates for a card in this section: every enabled
 * text template aimed at it (lead_section includes NEW_AGENT_SECTION), each
 * on its least-sent variant for the agent's market, rendered for them; then
 * Blank. The first section template is the recommendation. Empty when the
 * agent no longer has a card.
 */
export async function getAgentLeadOptions(agentId: string): Promise<AgentLeadOption[]> {
  const mk = await getMarkets();
  await ensureNewAgentPreset();
  const context = await loadAgentLeadContext(agentId, { mk });
  return context ? await buildAgentLeadOptionsFromContext(context) : [];
}

/** Read-only getAgentLeadOptions (no ensureNewAgentPreset insert). */
export async function getAgentLeadOptionsReadOnly(
  agentId: string,
  prefetch?: AgentLeadPrefetch
): Promise<AgentLeadOption[]> {
  const context = await loadAgentLeadContext(agentId, prefetch);
  return context ? await buildAgentLeadOptionsFromContext(context) : [];
}

/**
 * Decision metadata for coldQueueFacts: the agent's market, brokerage info and
 * the exact same-office new-agent template pick.ts would choose (or null).
 * Works even when a stale queue entry is no longer a new-agent card.
 */
export async function getNewAgentColdOutreachMeta(
  agentId: string,
  prefetch?: AgentLeadPrefetch
): Promise<{ agent: Agent; market: Market; officeTemplate: string | null } | null> {
  const mk = prefetch?.mk ?? (await getMarkets());
  const [cardAgent] = await loadCardRows(agentId);
  let agent = cardAgent;
  if (!agent) {
    const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
    agent = row;
  }
  if (!agent) return null;
  const [rows, offices] = await Promise.all([
    prefetch?.rows ? Promise.resolve(prefetch.rows) : loadAgentLeadRows(),
    prefetch?.offices ? Promise.resolve(prefetch.offices) : clientOffices(),
  ]);
  const offer = agentOfferData(agent, mk, offices, rows);
  return { agent, market: offer.market, officeTemplate: offer.officeTemplate };
}

/**
 * Records a text sent from the contact sheet to a listing-less agent lead:
 * one message_sends row with the words actually sent (edited or not), for the
 * template picked. Only a template the sheet offers (a section template or
 * Blank) is accepted; returns null for anything else or a card that's gone.
 */
export async function recordAgentLeadSend(
  agentId: string,
  presetId: string,
  variantId: string,
  body: string
): Promise<string | null> {
  const [agent] = await loadCardRows(agentId);
  if (!agent) return null;
  if (checkRenderedText(body, "Text")) return null;
  const [row] = await db
    .select({ leadSection: messagePresets.leadSection, protected: messagePresets.protected })
    .from(messagePresetVariants)
    .innerJoin(messagePresets, eq(messagePresetVariants.presetId, messagePresets.id))
    .where(and(eq(messagePresetVariants.id, variantId), eq(messagePresets.id, presetId)));
  if (!row || !(row.protected || presetSections(row.leadSection).includes(NEW_AGENT_SECTION))) return null;

  const partPicks = await partPicksForMessageSend({
    presetId,
    variantId,
    agentId,
    phone: agent.phone ?? agent.email,
  });
  const [send] = await db
    .insert(messageSends)
    .values({
      agentId,
      listingId: null,
      presetId,
      variantId,
      type: "initial_outreach",
      channel: "sms",
      sentAt: new Date(),
      body,
      recipientName: agent.name,
      partPicks,
    })
    .returning({ id: messageSends.id });
  return send?.id ?? null;
}
