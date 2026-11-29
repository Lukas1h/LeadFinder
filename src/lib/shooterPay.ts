import type { ShooterRates } from "@/db/schema";

/**
 * What a job's line items say a shooter should be paid off their rate card,
 * in whole dollars; null when the card can't answer it.
 *
 * Shooter-market jobs are priced per kind of work, so the booking's line items
 * pick the rate: a video job pays `video` (plus `photo` when there are photo
 * items too, since that's extra work), photos + drone/aerial pays the
 * `photoDrone` bundle (or `photo` + `drone` when both are set separately),
 * photos alone pay `photo`, and a drone-only job pays `drone`. Photo work
 * mostly isn't labeled "photos" on real bookings — the line says
 * "Interior + Exterior" — so that wording counts too. Anything the
 * card has no number for is skipped; if that leaves nothing, the pay stays
 * empty for Lukas to fill in, exactly as it did before rate cards existed.
 * Descriptions are matched case-insensitively.
 *
 * Pure and free of server-only imports, so the booking dialog's shooter form
 * (src/app/booked/ShooterSection.tsx) can prefill a picked shooter's pay the
 * same way lib/shooters.ts does when a save carries no amount.
 */
export function defaultShooterPay(
  rates: ShooterRates | null | undefined,
  lineItemDescriptions: readonly string[]
): number | null {
  const descriptions = lineItemDescriptions.map((d) => d.toLowerCase());
  const has = (pattern: RegExp) => descriptions.some((d) => pattern.test(d));
  // Photo work mostly isn't labeled "photos" on real bookings — the line
  // says "Interior + Exterior" — so that wording counts too.
  const photo = has(/photo|interior|exterior/);
  const video = has(/video/);
  const drone = has(/drone|aerial/);
  if (!photo && !video && !drone) return null;

  if (video) {
    if (rates?.video == null) return null;
    // Photos alongside the video are extra work on the same visit.
    return rates.video + (photo ? (rates.photo ?? 0) : 0);
  }
  if (photo && drone) {
    if (rates?.photoDrone != null) return rates.photoDrone;
    return rates?.photo != null && rates.drone != null ? rates.photo + rates.drone : null;
  }
  if (photo) return rates?.photo ?? null;
  return rates?.drone ?? null;
}
