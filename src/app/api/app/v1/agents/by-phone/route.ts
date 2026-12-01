import { db } from "@/db";
import { agents } from "@/db/schema";
import { sql } from "drizzle-orm";
import { requireAppAuth } from "@/lib/appApiAuth";
import { agentMarkets } from "@/lib/agentMarket";
import { getMarkets } from "@/lib/marketsData";
import { badRequest } from "../../helpers";

/**
 * GET /agents/by-phone?phone=: whose number this is, and which market they're in.
 *
 * The iPhone uses it before opening the composer: each phone is set up for some
 * markets (ios/LeadFinder/Store/TextingLine.swift), and a text to an agent in
 * another market asks first. So it answers the one question the composer has —
 * "who is this number, and where are they?" — rather than returning an agent.
 *
 * The number is matched on its last ten digits, ignoring formatting and a
 * leading country code, because `agents.phone` is stored as typed. When no
 * agent matches (a number Lukas typed by hand, or one not tracked yet), the
 * area code decides: the same fallback lib/agentMarket.ts makes for an agent
 * with no listing and no home city. Unknown to both → null market, which the
 * app treats as unknown and lets the text through.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const raw = new URL(req.url).searchParams.get("phone") ?? "";
  const digits = raw.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
  if (digits.length !== 10) return badRequest("phone must have 10 digits");

  const [match] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      sql`right(regexp_replace(coalesce(${agents.phone}, ''), '\\D', '', 'g'), 10) = ${digits}`,
    )
    .limit(5);

  const mk = await getMarkets();

  let market: string | null = null;
  if (match) {
    market = (await agentMarkets([match.id])).get(match.id) ?? null;
  } else {
    // No agent row: the area code is the only clue, as for an agent with no
    // listing (503/971/360 is Portland). Never local — that would be a guess.
    market = mk.shooterMarkets.find((m) => m.areaCodes.includes(digits.slice(0, 3)))?.key ?? null;
  }

  return Response.json({
    agentId: match?.id ?? null,
    name: match?.name ?? null,
    market,
    marketLabel: market ? mk.labels[market] ?? market : null,
  });
}
