/**
 * Meta's link-preview crawler (Instagram / Facebook / Messenger DMs), which
 * fetches a link seconds after it's sent and is not the agent opening it.
 *
 * Unlike iMessage's fetcher it doesn't say "facebookexternalhit": it's a
 * headless Chrome with an ordinary Chrome user agent ("Linux; Android 10; K …
 * Chrome/159 Mobile", screen 412x915; earlier "Windows NT 10.0 … Chrome/139",
 * screen 2000x2000), it runs the page's JS, so the tracker fires too, and it
 * scrolls ~31 % and fires the reviews row's scroll event. Seen 2026-12-05 to
 * 2026-12-27 on jvu, jwu, nbp, dxv, oya: often two fetches at once from
 * different datacenters (Prineville OR, Forest City NC, Altoona IA, Clonee IE
 * on Meta's own IPs; Boardman OR on AWS).
 *
 * The rule — ALL THREE must hold, so a real tap is never dropped:
 *   1. The URL carries `fbclid` (Meta appends it to links in its apps).
 *      Never enough alone: an agent tapping the link in Instagram can carry it.
 *   2. The user agent has none of Meta's in-app browser tokens (Instagram,
 *      FBAN/FBAV/FB_IAB…, Messenger, Threads' "Barcelona"). A real tap inside
 *      Instagram/Facebook opens their in-app browser, which adds them; the
 *      crawler never does. Every real Instagram visit on record had one.
 *   3. It comes from a datacenter: a Meta (AS32934) IP, or Vercel geolocates
 *      it to one of the datacenter towns below, or (tracker only) the
 *      headless 2000x2000 screen. Plain "Android 10; K" Chrome or 412x915 is
 *      NOT a signal — that's what every real Android phone sends.
 * The leftover risk is someone who picks "Open in Chrome" from Instagram's
 * browser (fbclid, no in-app token) while geolocated to one of these towns.
 */

/** Meta's announced IPv4 ranges (AS32934). */
const META_IPV4_CIDRS = [
  "31.13.24.0/21",
  "31.13.64.0/18",
  "45.64.40.0/22",
  "66.220.144.0/20",
  "69.63.176.0/20",
  "69.171.224.0/19",
  "74.119.76.0/22",
  "102.132.96.0/20",
  "103.4.96.0/22",
  "129.134.0.0/16",
  "147.75.208.0/20",
  "157.240.0.0/16",
  "163.70.128.0/17",
  "163.77.128.0/17",
  "173.252.64.0/18",
  "179.60.192.0/22",
  "185.60.216.0/22",
  "185.89.216.0/22",
  "199.201.64.0/22",
  "204.15.20.0/22",
];
const META_IPV6_PREFIXES = ["2a03:2880:", "2620:0:1c00:", "2620:10d:c"];

/**
 * Towns Vercel geolocates the crawler's fetches to: Meta's datacenters, plus
 * Boardman OR (AWS us-west-2), where some of its fetches come from. Small
 * towns only — a real agent there still needs signals 1 and 2 to be dropped.
 */
const DATACENTER_CITIES = new Set([
  "prineville",
  "forest city",
  "altoona",
  "clonee",
  "lulea",
  "luleå",
  "odense",
  "los lunas",
  "papillion",
  "eagle mountain",
  "boardman",
]);

/** Headless Chrome's screen in the crawler's older (Windows) fetches. */
const HEADLESS_SCREENS = new Set(["2000x2000"]);

const META_IN_APP_RE = /Instagram|FBAN|FBAV|FB_IAB|FBIOS|FB4A|FBSV|FBDV|\bFBMD\b|Messenger|MessengerLite|Barcelona/i;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

const META_IPV4 = META_IPV4_CIDRS.map((cidr) => {
  const [base, bits] = cidr.split("/");
  const size = 2 ** (32 - Number(bits));
  const start = ipv4ToInt(base)!;
  return { start, end: start + size - 1 };
});

export function isMetaIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  const v = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  const n = ipv4ToInt(v);
  if (n !== null) return META_IPV4.some((r) => n >= r.start && n <= r.end);
  return META_IPV6_PREFIXES.some((p) => v.startsWith(p));
}

/** True when the URL (a page URL or a referer) has an fbclid query param. */
export function hasFbclid(url: string | null | undefined): boolean {
  if (!url) return false;
  return /[?&]fbclid=/i.test(url);
}

export interface MetaPreviewSignals {
  /** The URL had ?fbclid= (page: its search params; tracker: the referer, which is the page URL). */
  fbclid: boolean;
  userAgent: string | null;
  ip: string | null;
  /** Vercel's x-vercel-ip-city, already URL-decoded. */
  city: string | null;
  /** The tracker's "WxH" screen, when known. */
  screen?: string | null;
}

/** See the rule at the top of this file. */
export function isMetaLinkPreview(s: MetaPreviewSignals): boolean {
  if (!s.fbclid) return false;
  if (s.userAgent && META_IN_APP_RE.test(s.userAgent)) return false;
  const city = s.city?.trim().toLowerCase() ?? "";
  return isMetaIp(s.ip) || DATACENTER_CITIES.has(city) || (!!s.screen && HEADLESS_SCREENS.has(s.screen));
}

/** Vercel URL-encodes the city header ("San%20Francisco"). */
export function decodeCityHeader(v: string | null): string | null {
  if (!v) return null;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export function clientIp(h: Headers): string | null {
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip");
}

/** The same check from a request's headers; `fbclid` comes from wherever the URL is. */
export function isMetaLinkPreviewRequest(h: Headers, fbclid: boolean, screen?: string | null): boolean {
  return isMetaLinkPreview({
    fbclid,
    userAgent: h.get("user-agent"),
    ip: clientIp(h),
    city: decodeCityHeader(h.get("x-vercel-ip-city")),
    screen,
  });
}
