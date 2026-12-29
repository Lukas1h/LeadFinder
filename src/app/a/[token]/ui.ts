/** Shared helpers for the agent dashboard. */

export function parseDate(iso: string): Date {
  return new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
}

export function formatDate(iso: string | null): string {
  if (!iso) return "Date TBD";
  return parseDate(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** "Tuesday, Jan 6" */
export function formatShootDay(iso: string): string {
  return parseDate(iso).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
}
