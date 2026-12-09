import { randomInt } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { AGENT_PAGE_ORIGIN, PORTFOLIO_ORIGIN } from "@/lib/siteUrls";
import { isWordSlug } from "@/lib/portfolioWords";
import { portfolioLinks, type PortfolioContent } from "@/db/schema";

// Three lowercase letters ("bel", "tmr"), since 2026-12-01: short enough to
// read off a text, and less random-looking than a token. No q, x, y or z (rare
// letters look machine-made) and exactly one vowel, so it reads like a short
// name ("gaw", "fej") rather than a token ("snj"). 17 consonants and 5 vowels
// in any of 3 positions: 3·5·17² = 4,335 slugs. A handful that spell something rude are never used.
const CONSONANTS = "bcdfghjklmnprstvw";
const VOWELS = "aeiou";
const SHORT_SLUG = /^[a-z]{3}$/;
const BLOCKED = new Set([
  "ass", "cum", "fag", "fuk", "fck", "fcu", "kkk", "nig", "ngr", "tit", "wtf", "dck", "dik", "cok", "poo", "pee",
  "pis", "pms", "std", "jew", "gay", "kms", "fml", "omg", "stf", "sht", "sut", "slt", "cnt", "kun", "vag", "dmn",
]);

/** Every allowed 3-letter slug. */
function allShortSlugs(): string[] {
  const letters = CONSONANTS + VOWELS;
  const out: string[] = [];
  for (const a of letters)
    for (const b of letters)
      for (const c of letters) {
        const slug = a + b + c;
        if ([...slug].filter((ch) => VOWELS.includes(ch)).length === 1 && !BLOCKED.has(slug)) out.push(slug);
      }
  return out;
}

/**
 * A fresh slug: an unused three-letter one (see above). Before 2026-12-01
 * slugs were words from PORTFOLIO_WORDS ("cedar", "cedar-ridge"); before
 * 2026-10-28 random (6 chars as a bare path, then 4 chars as ?i=). All of
 * them keep working (proxy.ts looks a slug up as-is).
 */
async function uniqueSlug(): Promise<string> {
  const taken = new Set((await db.select({ slug: portfolioLinks.slug }).from(portfolioLinks)).map((r) => r.slug));
  const free = allShortSlugs().filter((s) => !taken.has(s));
  if (free.length === 0) throw new Error("Every three-letter portfolio slug is taken");
  return free[randomInt(free.length)];
}

/** The link everything uses for an agent: their newest (created_at, id both descending, a stable total order). */
export interface PortfolioLinkRef {
  id: string;
  slug: string;
  url: string;
  createdAt: Date;
}

/**
 * One portfolio link per agent (Lukas, 2026-12-08). Older duplicates keep
 * working but a public visitor is sent on to this one (proxy.ts and
 * src/app/portfolio/[slug]); new-link flows and {{portfolioLink}} use it too.
 * agent_id null links are untouched: they belong to nobody, so several can exist.
 */
export async function newestPortfolioLinkForAgent(agentId: string): Promise<PortfolioLinkRef | null> {
  const [row] = await db
    .select({ id: portfolioLinks.id, slug: portfolioLinks.slug, createdAt: portfolioLinks.createdAt })
    .from(portfolioLinks)
    .where(eq(portfolioLinks.agentId, agentId))
    .orderBy(desc(portfolioLinks.createdAt), desc(portfolioLinks.id))
    .limit(1);
  return row ? { ...row, url: portfolioUrl(row.slug) } : null;
}

/** The message every send path fails with when {{portfolioLink}} has nothing to point at. */
export function noPortfolioLinkMessage(agentName: string | null | undefined): string {
  return `No portfolio link for ${agentName?.trim() || "this agent"}, make one first`;
}

export async function createPortfolioLink(agentId: string | null, content: PortfolioContent): Promise<{ id: string; slug: string }> {
  // That agent already has a page: every "create" is really "open the one
  // they have", so the one-link rule lives here as well as in each caller.
  if (agentId) {
    const existing = await newestPortfolioLinkForAgent(agentId);
    if (existing) return { id: existing.id, slug: existing.slug };
  }
  const slug = await uniqueSlug();
  const [row] = await db.insert(portfolioLinks).values({ slug, agentId, content }).returning({ id: portfolioLinks.id });
  return { id: row.id, slug };
}

/**
 * lukashahn.media/portfolio/<slug> for three-letter and word slugs: on the main site's own domain (its
 * project forwards /portfolio/* here, see AGENT_PAGE_ORIGIN). Older random
 * slugs are shown as they were sent: 6 chars as r.lukashahn.media/<slug>,
 * 4 chars as r.lukashahn.media/portfolio?i=<slug>.
 */
export function portfolioUrl(slug: string): string {
  if (SHORT_SLUG.test(slug) || isWordSlug(slug)) return `${AGENT_PAGE_ORIGIN}/portfolio/${slug}`;
  return slug.length === 6 ? `${PORTFOLIO_ORIGIN}/${slug}` : `${PORTFOLIO_ORIGIN}/portfolio?i=${slug}`;
}
