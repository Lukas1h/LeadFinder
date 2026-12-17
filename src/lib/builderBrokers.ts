import { cache } from "react";
import { asc } from "drizzle-orm";
import { db } from "@/db";
import { builderBrokers, type BuilderBroker } from "@/db/schema";

/**
 * The builder/corporate brokerage lists behind the Unlikely rules
 * (src/lib/leadSections.ts), and the name matching itself.
 *
 * The specific names live in the `builder_brokers` table (one row per name,
 * editable in Settings) so a new builder can be added or disabled without a
 * deploy. The defaults below are the seed (drizzle/0011_builder_brokers.sql,
 * scripts/seed-builder-brokers.mts) and the fallback while the table is
 * empty or unreadable — same pattern as Portland's assigned-media brokers
 * (markets.outreach.assignedMediaBrokers). On top of the names, a short
 * fingerprint regex in code catches builder sales arms generically
 * ("... Homes, Inc.", "... Construction", "... Communities"); that's a rule
 * shape, not a name list, so it stays in code — see BUILDER_FINGERPRINT.
 *
 * Server-only for the DB loader (getBuilderBrokerConfig); the matching
 * helpers are pure and shared with tests/scripts.
 */

/** Specific builder names, display spelling. Seed + fallback (see header). */
export const DEFAULT_BUILDER_BROKERS: string[] = [
  "Lennar",
  "Sekisui House",
  "D.R. Horton",
  "Pulte",
  "Del Webb",
  "Toll Brothers",
  "KB Home",
  "Weekley",
  "Taylor Morrison",
  "Richmond American",
  "Meritage",
  "Century Communities",
  "Tri Pointe",
  "K. Hovnanian",
  "Beazer",
  "Hayden Homes",
  "Pahlisch",
  "Risewell",
  "Pacific Lifestyle Homes",
  "KDA Homes",
  "Legend Homes",
  "Adair Homes",
  "Woodbridge Homes",
  "Stonebridge Homes",
  "Dream Finders Homes",
  "LGI Homes",
  "Woodside Homes",
  "Brookfield Residential",
  "Holt Homes",
  "Ichijo",
  "Fowler Homes",
  "Elliott Homes",
  "Hearthstone Homes",
  "Songbird Homes",
  "JMC Homes",
  "New Tradition",
  "Legacy Homes",
  "Forrest Ridge Homes",
  "Sage Built",
  "Noyes Development",
  "Cresleigh Homes",
  "Discovery Homes",
  "Anthem Properties",
  "Trumark",
];

/** Corporate sellers with no individual agent to win: not builders, same answer. */
export const DEFAULT_CORPORATE_BROKERS: string[] = ["Opendoor", "Redfin"];

/**
 * Generic builder fingerprints in a brokerage name: a sales arm called
 * "… Homes, Inc.", a "… Construction" or "… Communities" outfit. These were
 * hard excludes on their own before the name table existed and still are —
 * every match found in the data (Trumark Construction Services, Tim Lewis
 * Communities, Aho Construction…) is a builder selling its own product.
 * Deliberately no bare "homes" or "mountain west": Coldwell Banker Mountain
 * West is a normal brokerage and must never trip this.
 */
export const BUILDER_FINGERPRINT =
  /\b(custom homes|new home (co|company|star)|homes\s*,?\s*(inc|llc)|sales corp\.?|home\s?builders?|builders?|construction|communities)\b/i;

/** Lowercased, punctuation-free, "Home Services" collapsed, for matching a stored broker name. */
export function normalizeBrokerName(name: string): string {
  return name
    .toLowerCase()
    .replace(/home\s?services?/g, "homeservices")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function spaceless(s: string): string {
  return s.replace(/ /g, "");
}

/**
 * The normalized list entry a brokerage name matches, or null. Matches when
 * the normalized broker contains the normalized entry, or the same with
 * spaces removed on both sides ("Stonebridge Homes" against a broker spelled
 * "Stone Bridge Homes"). Entries shorter than 3 normalized chars never match
 * the spaceless form, so a stray short entry can't fire inside other words.
 */
export function matchedBrokerEntry(
  brokerName: string | null | undefined,
  entries: readonly string[] | null | undefined
): string | null {
  if (!brokerName?.trim() || !entries?.length) return null;
  const broker = normalizeBrokerName(brokerName);
  if (!broker) return null;
  const brokerFlat = spaceless(broker);
  for (const entry of entries) {
    const normalized = normalizeBrokerName(entry);
    if (!normalized) continue;
    if (broker.includes(normalized)) return normalized;
    if (normalized.length >= 3 && brokerFlat.includes(spaceless(normalized))) return normalized;
  }
  return null;
}

/** A named builder (table entry) or a generic builder fingerprint in the brokerage. */
export function isBuilderBrokerName(
  brokerName: string | null | undefined,
  builderNames?: readonly string[] | null
): boolean {
  if (!brokerName?.trim()) return false;
  if (matchedBrokerEntry(brokerName, builderNames ?? DEFAULT_BUILDER_BROKERS)) return true;
  return BUILDER_FINGERPRINT.test(brokerName);
}

/** Opendoor / Redfin: the brokerage books its own media, so there's nothing to pitch the agent. */
export function isCorporateBrokerName(
  brokerName: string | null | undefined,
  corporateNames?: readonly string[] | null
): boolean {
  return matchedBrokerEntry(brokerName, corporateNames ?? DEFAULT_CORPORATE_BROKERS) != null;
}

export interface BuilderBrokerConfig {
  builders: string[];
  corporates: string[];
}

/**
 * The active builder/corporate names from the table, read once per request.
 * Falls back to the code defaults while the table is empty or unreadable —
 * an unseeded table must never un-exclude every builder at once.
 */
export const getBuilderBrokerConfig = cache(async (): Promise<BuilderBrokerConfig> => {
  try {
    const rows = await db
      .select({ name: builderBrokers.name, kind: builderBrokers.kind, active: builderBrokers.active })
      .from(builderBrokers);
    const active = rows.filter((r) => r.active);
    if (active.length === 0) return { builders: [...DEFAULT_BUILDER_BROKERS], corporates: [...DEFAULT_CORPORATE_BROKERS] };
    return {
      builders: active.filter((r) => r.kind !== "corporate").map((r) => r.name),
      corporates: active.filter((r) => r.kind === "corporate").map((r) => r.name),
    };
  } catch {
    return { builders: [...DEFAULT_BUILDER_BROKERS], corporates: [...DEFAULT_CORPORATE_BROKERS] };
  }
});

/** Every row (including inactive), for the Settings editor. */
export async function listBuilderBrokerRows(): Promise<BuilderBroker[]> {
  return db.select().from(builderBrokers).orderBy(asc(builderBrokers.kind), asc(builderBrokers.name));
}
