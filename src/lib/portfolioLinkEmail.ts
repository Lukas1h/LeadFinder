import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { newestPortfolioLinkForAgent, noPortfolioLinkMessage } from "@/lib/portfolioLink";
import { PORTFOLIO_LINK_MARKER } from "@/lib/messageTemplate";

/**
 * {{portfolioLink}} in an email (Lukas, 2026-12-07: "Samples + portfolio
 * link", the reply to a text). Filled at send time with the agent's newest
 * existing portfolio page — never made here (Lukas, 2026-12-08: one link per
 * agent). An agent with none is a hard error: the caller returns it and sends
 * nothing, and the quick-action preview shows the same sentence.
 */

/** The agent's portfolio page URL (their newest link), or the sentence the send fails with. */
export async function portfolioLinkForAgent(agentId: string): Promise<{ url: string } | { error: string }> {
  const existing = await newestPortfolioLinkForAgent(agentId);
  if (existing) return { url: existing.url };
  const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId));
  return { error: noPortfolioLinkMessage(agent?.name) };
}

/**
 * Fills {{portfolioLink}} in an email body, or returns the error to show
 * instead. A body without the marker passes through with no lookup.
 */
export async function fillPortfolioLink(
  text: string,
  agentId: string | null,
  agentName?: string | null
): Promise<{ text: string } | { error: string }> {
  if (!text.includes(PORTFOLIO_LINK_MARKER)) return { text };
  if (!agentId) return { error: noPortfolioLinkMessage(agentName) };
  const link = await portfolioLinkForAgent(agentId);
  if ("error" in link) return link;
  return { text: text.replaceAll(PORTFOLIO_LINK_MARKER, link.url) };
}
