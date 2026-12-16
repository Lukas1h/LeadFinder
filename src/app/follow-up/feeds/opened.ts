import { db } from "@/db";
import { agents, messagePresets, messageSends, portfolioLinks, portfolioSessions } from "@/db/schema";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { agentMarkets } from "@/lib/agentMarket";
import {
  FEED_TEMPLATE_NAMES,
  feedTemplateError,
  loadAllFeedPresets,
  renderFeedPresetByName,
} from "@/lib/feedTemplates";
import { getMarkets } from "@/lib/marketsData";
import { byPriority, loadContactHistory, shortDate, volumeLine, type LinkSentCandidate } from "./shared";
import type { FeedGroup, FeedItem } from "./types";

/**
 * "Opened, no reply": agents who got the "Portfolio link" text 3–21 days ago,
 * opened their page (a real portfolio_sessions visit), and haven't said
 * anything since. The other half of unopened.ts, with the same exclusions:
 * gone once they reply or hear from him again after the link, and never for
 * declined or snoozed agents. Agents who opened it but barely looked
 * (portfolioEngagement = "bounced") belong in the "Opened, bounced" feed
 * instead, so they're skipped here.
 */

const DAY = 24 * 60 * 60 * 1000;
const MIN_DAYS = 3;
const MAX_DAYS = 21;
const PRESET_KEY = "Portfolio link";

/**
 * The agents who belong in "Opened, no reply" right now, before template
 * rendering. Exported so the link_nudge automation source finds the same
 * people the feed does.
 */
export async function openedNoReplyCandidates(now = Date.now()): Promise<LinkSentCandidate[]> {
  const sends = await db
    .select({ id: messageSends.id, agentId: messageSends.agentId, sentAt: messageSends.sentAt })
    .from(messageSends)
    .innerJoin(messagePresets, eq(messageSends.presetId, messagePresets.id))
    .where(
      and(
        inArray(messagePresets.systemKey, [PRESET_KEY, "Portfolio link: featured shoot"]),
        gte(messageSends.sentAt, new Date(now - MAX_DAYS * DAY)),
        lte(messageSends.sentAt, new Date(now - MIN_DAYS * DAY))
      )
    )
    .orderBy(desc(messageSends.sentAt));
  const latest = new Map<string, { id: string; sentAt: Date }>();
  for (const s of sends) if (s.agentId && !latest.has(s.agentId)) latest.set(s.agentId, { id: s.id, sentAt: s.sentAt });
  if (latest.size === 0) return [];
  const ids = [...latest.keys()];

  const [people, links, opened] = await Promise.all([
    db.select().from(agents).where(inArray(agents.id, ids)),
    db
      .select({ agentId: portfolioLinks.agentId, slug: portfolioLinks.slug })
      .from(portfolioLinks)
      .where(inArray(portfolioLinks.agentId, ids))
      .orderBy(desc(portfolioLinks.createdAt)),
    db
      .selectDistinct({ agentId: portfolioLinks.agentId })
      .from(portfolioSessions)
      .innerJoin(portfolioLinks, eq(portfolioSessions.linkId, portfolioLinks.id))
      .where(inArray(portfolioLinks.agentId, ids)),
  ]);
  const seen = new Set(opened.map((o) => o.agentId));
  const newestLink = new Map<string, string>();
  for (const l of links) if (l.agentId && !newestLink.has(l.agentId)) newestLink.set(l.agentId, l.slug);
  const history = await loadContactHistory(people);

  const candidates: LinkSentCandidate[] = [];
  for (const agent of people) {
    const send = latest.get(agent.id)!;
    const at = send.sentAt.getTime();
    const slug = newestLink.get(agent.id);
    if (!slug || !seen.has(agent.id)) continue;
    // A bounce has its own feed with its own nudge.
    if (agent.portfolioEngagement === "bounced") continue;
    if (
      agent.declinedAt ||
      agent.ignoredAt ||
      agent.relationshipStatus === "declined" ||
      agent.relationshipStatus === "ignored"
    )
      continue;
    if (agent.followUpSnoozedUntil && agent.followUpSnoozedUntil.getTime() > now) continue;
    // Anything from either side after the link (a minute's slack for the send's own record) means it's moved on.
    if ((history.lastTouch.get(agent.id) ?? 0) > at + 60_000) continue;

    const lastIn = history.lastIn.get(agent.id) ?? 0;
    candidates.push({
      agent,
      messageSendId: send.id,
      sentAt: send.sentAt,
      lastReplyAt: lastIn ? new Date(lastIn) : null,
    });
  }
  return candidates;
}

export async function getOpenedNoReplyGroup(): Promise<FeedGroup> {
  const group: FeedGroup = { title: "Opened, no reply", items: [], heldBack: 0 };
  const now = Date.now();
  const candidates = await openedNoReplyCandidates(now);
  if (candidates.length === 0) return group;
  const ids = candidates.map((c) => c.agent.id);
  const [presets, mk, markets] = await Promise.all([loadAllFeedPresets(), getMarkets(), agentMarkets(ids)]);

  const items: FeedItem[] = [];
  for (const candidate of candidates) {
    const { agent, sentAt, lastReplyAt } = candidate;
    const rendered = renderFeedPresetByName(presets, FEED_TEMPLATE_NAMES.openedNoReply, {
      agent,
      market: markets.get(agent.id) ?? null,
      markets: mk,
    });
    items.push({
      agent,
      lastReplyAt,
      label: [`Link sent ${shortDate(sentAt)}, opened, no reply`, volumeLine(agent)].filter(Boolean).join(" · "),
      suggestion: "error" in rendered ? feedTemplateError(rendered.error) : rendered.text,
      messages: "error" in rendered ? undefined : rendered.messages,
      listing: null,
      editorHref: null,
    });
  }
  group.items = byPriority(items);
  return group;
}
