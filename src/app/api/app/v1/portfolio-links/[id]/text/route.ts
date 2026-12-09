import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { portfolioLinks } from "@/db/schema";
import { requireAppAuth } from "@/lib/appApiAuth";
import { portfolioLinkTexts, recordPortfolioLinkText } from "@/app/messaging/replyActions";
import { badRequest, isUuid, notFound, withErrors } from "../../../helpers";

/**
 * Texting a portfolio link to its agent, from the builder's "Text it":
 *
 * - GET → `{ first, second, messages, phone }`: the texts to send, in order
 *   (the "Portfolio link" template's first message, then the rest with the
 *   link). `messages` is the full list, first included, links split out;
 *   `second` is everything after the first, joined, for older app builds.
 *   Always the agent's newest existing link — an older duplicate's id texts
 *   the newest page, whose URL it redirects to anyway. No side effects.
 * - POST, once Messages reports both sent → records them: one send in the
 *   agent's message history and their last message marked replied.
 *
 * This sends nothing itself.
 */
async function load(req: Request, params: Promise<{ id: string }>): Promise<{ response: Response } | { agentId: string }> {
  const denied = requireAppAuth(req);
  if (denied) return { response: denied };
  const { id } = await params;
  if (!isUuid(id)) return { response: notFound() };
  const [link] = await db.select({ agentId: portfolioLinks.agentId }).from(portfolioLinks).where(eq(portfolioLinks.id, id));
  if (!link) return { response: notFound() };
  if (!link.agentId) return { response: badRequest("This link has no agent attached") };
  return { agentId: link.agentId };
}

export const GET = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const l = await load(req, params);
  if ("response" in l) return l.response;
  const texts = await portfolioLinkTexts(l.agentId);
  if (texts.error) return badRequest(texts.error);
  return NextResponse.json({ first: texts.first, second: texts.second || null, messages: texts.messages ?? [], phone: texts.phone });
});

export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const l = await load(req, params);
  if ("response" in l) return l.response;
  const result = await recordPortfolioLinkText(l.agentId, undefined, true);
  if (result.error) return badRequest(result.error);
  return NextResponse.json({ ok: true });
});
