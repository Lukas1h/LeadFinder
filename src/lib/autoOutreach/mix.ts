/**
 * The daily template mix for automated cold texts — pure, no database.
 *
 * Lukas 2026-12-17: a line's day should match its quota with a mix of
 * templates, best performers first, instead of whatever the board order
 * happens to hold (which was ~90% Backup Option). Each candidate already has
 * its template from the cold_outreach graph; this picks which candidates make
 * today's plan and in what order.
 *
 * Caps are shares of the whole day's quota (texts already sent today count):
 * same office up to 30%, Bad Photos 25%, Near your shoots 15%, New agent 10%
 * (it replies ~9% vs ~21% for Backup). Backup Option, and any other template,
 * fills the rest. If Backup runs short, the capped templates fill past their
 * caps rather than the day coming up short. Within a template, candidates keep
 * their rank (best first); across the day the templates are interleaved so the
 * same text never goes out in a block.
 *
 * Bad Photos is currently OFF for automated cold texts (Lukas 2026-12-17: it
 * earns replies, but ~42% of them are no's — per text sent Backup produces
 * about twice as many warm/interested agents). `automatedColdTemplate` remaps
 * a Bad Photos pick to Backup Option at plan time and at send time, so those
 * leads still get texted. Manual picks in the Send dialog are unaffected.
 * Re-enable by flipping BAD_PHOTOS_ENABLED.
 */

export type MixKey = "same_office" | "bad_photos" | "near_shoots" | "new_agent" | "backup";

export const MIX_ORDER: MixKey[] = ["same_office", "bad_photos", "near_shoots", "new_agent", "backup"];

/** Share of the day's quota each capped template may take. Backup has no cap. */
export const MIX_CAPS: Record<Exclude<MixKey, "backup">, number> = {
  same_office: 0.3,
  bad_photos: 0.25,
  near_shoots: 0.15,
  new_agent: 0.1,
};

export const MIX_LABELS: Record<MixKey, string> = {
  same_office: "Same office",
  bad_photos: "Bad Photos",
  near_shoots: "Near your shoots",
  new_agent: "New agent",
  backup: "Backup",
};

export const BAD_PHOTOS_TEMPLATE = "Bad Photos";
export const BACKUP_OPTION_TEMPLATE = "Backup Option";

/** Whether automated cold texts may use the Bad Photos template (see header). */
export const BAD_PHOTOS_ENABLED = false;

/**
 * The template an automated cold text actually uses: while Bad Photos is off,
 * a Bad Photos pick becomes Backup Option; anything else passes through.
 */
export function automatedColdTemplate(template: string): string {
  return !BAD_PHOTOS_ENABLED && template === BAD_PHOTOS_TEMPLATE ? BACKUP_OPTION_TEMPLATE : template;
}

/** Whether a rendered template option is the Bad Photos one (by name or system key). */
export function isBadPhotosOption(option: { presetName?: string; systemKey?: string | null }): boolean {
  return option.presetName === BAD_PHOTOS_TEMPLATE || option.systemKey === BAD_PHOTOS_TEMPLATE;
}

/** Whether a rendered template option is Backup Option (by name or system key). */
export function isBackupOption(option: { presetName?: string; systemKey?: string | null }): boolean {
  return option.presetName === BACKUP_OPTION_TEMPLATE || option.systemKey === BACKUP_OPTION_TEMPLATE;
}

/** Which mix bucket a graph decision belongs to. */
export function mixKeyFor(template: string, officeTemplate: string | null | undefined): MixKey {
  if (officeTemplate && template === officeTemplate) return "same_office";
  if (template === "Bad Photos") return "bad_photos";
  if (template === "Near your shoots") return "near_shoots";
  if (template === "New agent") return "new_agent";
  return "backup";
}

export interface MixCandidate {
  mix: MixKey;
}

/**
 * Picks today's plan from `candidates` (already in rank order, best first).
 * `slots` = texts still to send today; `sentByMix` = texts already sent today.
 * Returns the planned candidates in send order, then the rest as `reserve`
 * (rank order) for when a planned lead turns out ineligible at send time.
 */
export function planMix<T extends MixCandidate>(
  candidates: T[],
  slots: number,
  sentByMix: Partial<Record<MixKey, number>> = {}
): { planned: T[]; reserve: T[] } {
  const want = Math.max(0, Math.floor(slots));
  const sentTotal = MIX_ORDER.reduce((sum, key) => sum + (sentByMix[key] ?? 0), 0);
  const dayQuota = want + sentTotal;

  const byMix = new Map<MixKey, T[]>(MIX_ORDER.map((key) => [key, []]));
  for (const candidate of candidates) byMix.get(candidate.mix)!.push(candidate);

  const take = new Map<MixKey, number>(MIX_ORDER.map((key) => [key, 0]));
  let left = want;
  // Capped templates first, best performer first, each up to its share of the day.
  for (const key of MIX_ORDER) {
    if (key === "backup") continue;
    const allowed = Math.max(0, Math.floor(MIX_CAPS[key] * dayQuota) - (sentByMix[key] ?? 0));
    const n = Math.min(allowed, byMix.get(key)!.length, left);
    take.set(key, n);
    left -= n;
  }
  // Backup fills the rest.
  const backupN = Math.min(byMix.get("backup")!.length, left);
  take.set("backup", backupN);
  left -= backupN;
  // Still short (Backup ran out): let the capped templates go past their caps, in order.
  for (const key of MIX_ORDER) {
    if (left <= 0 || key === "backup") continue;
    const extra = Math.min(byMix.get(key)!.length - take.get(key)!, left);
    take.set(key, take.get(key)! + extra);
    left -= extra;
  }

  // Interleave: give each picked item an ideal spot spread evenly across the
  // day ((i + 0.5) / n), then merge by that spot (ties: MIX_ORDER).
  const placed: { item: T; at: number; order: number }[] = [];
  for (const [order, key] of MIX_ORDER.entries()) {
    const n = take.get(key)!;
    const list = byMix.get(key)!;
    for (let i = 0; i < n; i++) placed.push({ item: list[i], at: (i + 0.5) / n, order });
  }
  placed.sort((a, b) => a.at - b.at || a.order - b.order);
  const planned = placed.map((entry) => entry.item);

  const chosen = new Set<T>(planned);
  const reserve = candidates.filter((candidate) => !chosen.has(candidate));
  return { planned, reserve };
}
