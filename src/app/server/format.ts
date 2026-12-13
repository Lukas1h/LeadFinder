/** Formatting shared by the Server page components. */

/** "just now" / "12m ago" / "in 4m" / "3h ago" / "2d ago"; "never" for null. */
export function fmtRelative(iso: string | null, now: number): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  const diff = t - now; // positive = in the future
  const s = Math.abs(diff) / 1000;
  const wrap = (v: string) => (diff >= 0 ? `in ${v}` : `${v} ago`);

  if (s < 45) return diff >= 0 ? "in a moment" : "just now";
  const m = Math.round(s / 60);
  if (m < 60) return wrap(`${m}m`);
  const h = Math.floor(s / 3600);
  if (h < 24) {
    const rem = Math.round((s % 3600) / 60);
    return wrap(rem > 0 ? `${h}h ${rem}m` : `${h}h`);
  }
  return wrap(`${Math.floor(s / 86_400)}d`);
}


/** "Thu, Dec 10, 6:22 PM" — absolute, for tooltips and the tailnet table. */
export function fmtAbsolute(iso: string | null): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  return new Date(t).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}


/** "+19168204640" → "+1 916-820-4640"; anything else is returned as-is. */
export function fmtPhone(phone: string): string {
  const d = phone.replace(/\D/g, "");
  const ten = d.length === 11 && d.startsWith("1") ? d.slice(1) : d.length === 10 ? d : null;
  if (!ten) return phone;
  return `+1 ${ten.slice(0, 3)}-${ten.slice(3, 6)}-${ten.slice(6)}`;
}
