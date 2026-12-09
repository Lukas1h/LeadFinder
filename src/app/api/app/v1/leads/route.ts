import { NextResponse } from "next/server";
import { requireAppAuth } from "@/lib/appApiAuth";
import { FAR_SECTION_LABEL, getLeadsBoard } from "@/app/leads-data";
import { LEAD_SECTION_LABELS, LEAD_SECTION_ORDER } from "@/lib/leadSections";
import { agentJson, leadGroupJson } from "../serialize";
import { milesLabel } from "@/lib/nearShoots";
import { shortDate } from "@/app/follow-up/feeds/shared";
import { getMarkets } from "@/lib/marketsData";
import { getNewAgentLeads } from "@/lib/newAgents";
import { UNASSIGNED, type Market } from "@/lib/markets";

/**
 * The Leads board, in the page's display order. Sections and groups that are
 * empty are left out entirely, so the app can render straight down the list
 * without re-checking for emptiness.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  // ?market=portland picks a tab. Left out (older app builds), the board is
  // every market at once, exactly as before the tabs existed.
  const mk = await getMarkets();
  const market = mk.parse(new URL(req.url).searchParams.get("market"));

  // "Newly licensed" cards have no listing, so they're not part of the board;
  // ask for them alongside it, narrowed to the same tab. Older app builds
  // ignore the key.
  const [board, newAgentLeads] = await Promise.all([
    getLeadsBoard({ cardPhotosOnly: true, market }),
    getNewAgentLeads(market),
  ]);

  // One tab per live market, with "Other" appended only when some lead is out
  // of state and in none of them.
  const tabs: Market[] = [...mk.order, ...(board.marketCounts[UNASSIGNED] > 0 ? [UNASSIGNED] : [])];

  // Leads is cold agents only (Lukas, 2026-12-07): warm agents' new listings
  // live in the Follow Up feeds, so "Agents you know" is always empty. Kept in
  // the payload as [] so older app builds still decode it.
  const known: ReturnType<typeof leadGroupJson>[] = [];
  // "Near your shoots" (leads-data.ts LeadsBoard.near): cold leads near a
  // recent shoot, pulled out of their sections into their own, right below
  // Agents you know, most recently shot first, each with the shoot as a badge.
  const nearGroups = LEAD_SECTION_ORDER.flatMap((key) => board.sections[key])
    .filter((g) => board.near.has(g.key))
    .sort((a, b) => {
      const x = board.near.get(a.key)!.near;
      const y = board.near.get(b.key)!.near;
      return y.shoot.shotAt.getTime() - x.shoot.shotAt.getTime() || x.miles - y.miles;
    })
    .map((g) => {
      const { near } = board.near.get(g.key)!;
      const json = leadGroupJson(g, board.addressById, mk);
      const label = `Shot ${near.shoot.address} nearby · ${milesLabel(near.miles)} · ${shortDate(near.shoot.shotAt)}`;
      return { ...json, badges: [...json.badges, { kind: "nearShoot", label }] };
    });
  // "Farther than 2 hours" (leads-data.ts LeadsBoard.far): cold cards over
  // two hours from Winston, pulled out of Photo/Video/Backup into their own
  // section just above Texted before. Older app builds render any section the
  // server sends, so they get it too.
  const farKeys = new Set(board.far.map((g) => g.key));
  const farSection = {
    key: "far" as const,
    label: FAR_SECTION_LABEL,
    collapsed: false,
    groups: board.far.map((g) => leadGroupJson(g, board.addressById, mk)),
  };
  const sections = LEAD_SECTION_ORDER.flatMap((key) => [
    ...(key === "texted" ? [farSection] : []),
    {
      key,
      label: LEAD_SECTION_LABELS[key],
      // Unlikely is the one the web page renders collapsed — it's the do-nothing
      // pile, and opening the app shouldn't dump hundreds of cards into it.
      collapsed: key === "unlikely",
      groups: board.sections[key]
        .filter((g) => !board.near.has(g.key) && !farKeys.has(g.key))
        .map((g) => leadGroupJson(g, board.addressById, mk)),
    },
  ]);

  return NextResponse.json({
    market,
    // Newly licensed agents: one card each, no listing (src/lib/newAgents.ts).
    // The template's texts are rendered server-side for the agent's market,
    // and presetId/variantId are what POST agents/:id/texts sends back.
    newAgents: newAgentLeads.map((n) => ({
      agent: agentJson(n.agent),
      licensedOn: n.licensedOn,
      place: n.place,
      market: n.market,
      presetId: n.presetId,
      variantId: n.variantId,
      text1: n.text1,
      text2: n.text2,
      // Every text to send, first included, each link its own message. Older
      // builds read text1/text2 only.
      messages: n.messages,
      // Generic for any listing-less lead source: the card draws these the
      // way a listing card draws its badges and facts line.
      badges: [{ kind: "newLicense", label: "New license" }],
      facts: [
        n.licensedOn ? `Licensed ${shortDate(new Date(`${n.licensedOn}T12:00:00`))}` : null,
        n.place,
      ].filter((f): f is string => !!f),
    })),
    // Always all three markets, so the app's tab bar can show what waits in
    // the others while the board itself is one market's.
    marketCounts: board.marketCounts,
    // newAgents: brand-new agents today in that market (the tab's "+N new").
    // The shape here is what the iPhone app reads: key, label, count, newAgents.
    markets: tabs.map((key) => ({
      key,
      label: mk.label(key),
      count: board.marketCounts[key],
      newAgents: board.newAgentCounts[key],
    })),
    counts: {
      agents: board.agentCount,
      listings: board.openLeadCount,
      queued: board.queuedCount,
    },
    sections: [
      ...(known.length > 0 ? [{ key: "known" as const, label: "Agents you know", collapsed: false, groups: known }] : []),
      ...(nearGroups.length > 0 ? [{ key: "near" as const, label: "Near your shoots", collapsed: false, groups: nearGroups }] : []),
      ...sections.filter((s) => s.groups.length > 0),
    ],
  });
}
