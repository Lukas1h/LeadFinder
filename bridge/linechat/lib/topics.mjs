// Opener topics: weather descriptions/summaries, Google News RSS parsing,
// no-repeat rotation and opener history helpers.

export const TOPIC_KINDS = ["weather", "news", "fact"];
export const OPENERS_HISTORY_LIMIT = 60;
export const FACTS_HISTORY_LIMIT = 15;

export const OPEN_METEO_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=43.2165&longitude=-123.3417&current=temperature_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=America%2FLos_Angeles&forecast_days=1";

export const GOOGLE_NEWS_RSS_URL =
  "https://news.google.com/rss/search?q=Roseburg+Oregon+when:14d&hl=en-US&gl=US&ceid=US:en";

export const WEATHER_CODES = {
  0: "clear",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "foggy",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "freezing drizzle",
  57: "heavy freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "freezing rain",
  67: "heavy freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light rain showers",
  81: "rain showers",
  82: "heavy rain showers",
  85: "light snow showers",
  86: "heavy snow showers",
  95: "thunderstorm",
  96: "thunderstorm with hail",
  99: "thunderstorm with heavy hail",
};

export function weatherCodeToText(code) {
  const n = Number(code);
  if (Number.isFinite(n) && Object.prototype.hasOwnProperty.call(WEATHER_CODES, n)) {
    return WEATHER_CODES[n];
  }
  return "unclear";
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Turn Open-Meteo current+daily JSON into one short Roseburg summary. */
export function summarizeWeather(data) {
  if (!data || typeof data !== "object") throw new Error("invalid weather data");
  const current = data.current && typeof data.current === "object" ? data.current : {};
  const daily = data.daily && typeof data.daily === "object" ? data.daily : {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  const dailyCode = arr(daily.weather_code)[0];
  const nowDesc = weatherCodeToText(current.weather_code ?? dailyCode);
  const dayDesc = weatherCodeToText(dailyCode ?? current.weather_code);
  const temp = numOrNull(current.temperature_2m);
  const high = numOrNull(arr(daily.temperature_2m_max)[0]);
  const low = numOrNull(arr(daily.temperature_2m_min)[0]);
  const precip = numOrNull(arr(daily.precipitation_probability_max)[0]);
  const wind = numOrNull(current.wind_speed_10m);
  if (temp == null && high == null && low == null && precip == null && wind == null) {
    throw new Error("weather data has no readings");
  }
  const now = [nowDesc];
  if (temp != null) now.push(`${Math.round(temp)}°F`);
  if (wind != null) now.push(`wind ${Math.round(wind)} mph`);
  const today = [dayDesc];
  if (high != null && low != null) today.push(`high ${Math.round(high)}°F, low ${Math.round(low)}°F`);
  if (precip != null) today.push(`${Math.round(precip)}% chance of rain`);
  return `Roseburg right now: ${now.join(", ")}. Forecast for the day: ${today.join(", ")}`;
}

export function decodeXmlEntities(s) {
  return String(s ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function cleanHeadline(raw) {
  let title = decodeXmlEntities(String(raw ?? "").trim());
  title = title.replace(/\s+/g, " ").trim();
  // Drop Google News' trailing " - Source".
  const idx = title.lastIndexOf(" - ");
  if (idx > 0) title = title.slice(0, idx).trim();
  return title;
}

/** Parse RSS <item><title>...</title><pubDate>...</pubDate></item> entries. */
export function parseRssItems(xml) {
  const text = String(xml ?? "");
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const items = [];
  let m;
  while ((m = itemRe.exec(text)) !== null) {
    const block = m[1];
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    if (!titleMatch) continue;
    const title = cleanHeadline(titleMatch[1]);
    if (!title) continue;
    const dateMatch = /<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i.exec(block);
    const pubDate = dateMatch ? decodeXmlEntities(dateMatch[1]).trim() : null;
    const ts = pubDate ? Date.parse(pubDate) : NaN;
    items.push({ title, pubDate, ts: Number.isNaN(ts) ? null : ts });
  }
  return items;
}

export function parseRssHeadlines(xml) {
  return parseRssItems(xml).map((i) => i.title);
}

/**
 * Headlines a friendly text should never be about (deaths, crime, accidents),
 * or that aren't really news (game schedules "X @ Roseburg", job boards,
 * listings, video pages).
 */
const UNFIT_HEADLINE =
  /obituar|\bdie[ds]?\b|\bdeath|\bdead\b|killed|murder|homicide|shoot|stabb|arrest|charged|sentenc|prison|jail|suspect|police|sheriff|crash|fatal|overdose|abuse|assault|missing|\bfire\b|varsity|\s@\s|\bvs\.?\b|jobs?\b|hiring|careers?|for sale|real estate|listing|videos?\b|photos?\b|weather|forecast|drown|injur|hospital|election|candidate|mayor|council|ballot|homeless|camping|judge|court|lawsuit|sues?\b|flock cameras|closes|layoff|cancer|tribe|accus|beat(en|ing)?\b|schedule|\(OR\)|basketball|baseball|football|softball|volleyball|wrestl/i;
/** Only fresh news: older headlines read oddly as "saw this today". */
export const NEWS_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** A headline worth texting a friend about: not grim, not a listing, a real sentence. */
export function isFitHeadline(title) {
  const t = String(title ?? "").trim();
  return t.split(/\s+/).length >= 5 && !UNFIT_HEADLINE.test(t);
}

/** Newest fit headline that is not in `used`; returns null if none. */
export function pickNewsHeadline(xml, used = [], nowMs = Date.now()) {
  const usedSet = used instanceof Set ? used : new Set(Array.isArray(used) ? used : []);
  const items = parseRssItems(xml).filter(
    (it) => !usedSet.has(it.title) && isFitHeadline(it.title) && it.ts != null && nowMs - it.ts <= NEWS_MAX_AGE_MS,
  );
  if (items.length === 0) return null;
  const withDates = items.filter((it) => it.ts != null);
  if (withDates.length === items.length) {
    // Stable newest-first sort; ties keep document order.
    items
      .map((it, index) => ({ it, index }))
      .sort((a, b) => (b.it.ts - a.it.ts) || (a.index - b.index))
      .forEach((x, i) => {
        items[i] = x.it;
      });
  }
  return items[0].title;
}

/**
 * Rotate topic kinds so the same kind is never used twice in a row.
 * Cycles weather -> news -> fact -> weather, skipping unavailable kinds.
 */
export function pickTopicKind({ lastKind = null, allowedKinds = TOPIC_KINDS } = {}) {
  const allowed = new Set(
    (Array.isArray(allowedKinds) ? allowedKinds : []).filter((k) => TOPIC_KINDS.includes(k))
  );
  if (allowed.size === 0) return null;
  const start = lastKind && TOPIC_KINDS.includes(lastKind) ? TOPIC_KINDS.indexOf(lastKind) : -1;
  for (let step = 1; step <= TOPIC_KINDS.length; step++) {
    const kind = TOPIC_KINDS[(start + step + TOPIC_KINDS.length) % TOPIC_KINDS.length];
    if (kind !== lastKind && allowed.has(kind)) return kind;
  }
  // Only lastKind (or no viable other kind) is available; still return it if it's the only one.
  for (const kind of TOPIC_KINDS) if (allowed.has(kind)) return kind;
  return null;
}

/** Choose a topic kind respecting rotation, weather once/day, and news availability. */
export function chooseTopicKind({
  lastKind = null,
  targetKey = null,
  day = null,
  weatherUsed = {},
  newsAvailable = true,
} = {}) {
  const allowed = TOPIC_KINDS.filter((kind) => {
    if (kind === "weather") {
      return !(targetKey != null && day != null && weatherUsed && weatherUsed[targetKey] === day);
    }
    if (kind === "news") return newsAvailable !== false;
    return true;
  });
  return pickTopicKind({ lastKind, allowedKinds: allowed });
}

export function weatherUsedToday(weatherUsed, targetKey, day) {
  return !!(weatherUsed && targetKey != null && day != null && weatherUsed[targetKey] === day);
}

export function markWeatherUsed(weatherUsed, targetKey, day) {
  if (!weatherUsed || typeof weatherUsed !== "object") return weatherUsed;
  if (targetKey != null && day != null) weatherUsed[targetKey] = day;
  return weatherUsed;
}

/** Append an opener {at, kind, about} and keep the last 60. */
export function rememberOpener(openers, entry, limit = OPENERS_HISTORY_LIMIT) {
  const list = Array.isArray(openers) ? openers.slice() : [];
  const clean = {
    at: entry && entry.at != null ? String(entry.at) : new Date().toISOString(),
    kind: entry && entry.kind != null ? String(entry.kind) : "",
    about: entry && entry.about != null ? String(entry.about) : "",
  };
  list.push(clean);
  return list.slice(-Math.max(1, limit));
}

export function factAbout(text, max = 80) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Last 15 fact `about` strings (for prompting the model to pick something new). */
export function usedFactAbouts(openers, limit = FACTS_HISTORY_LIMIT) {
  return (Array.isArray(openers) ? openers : [])
    .filter((o) => o && o.kind === "fact" && typeof o.about === "string" && o.about)
    .map((o) => o.about)
    .slice(-Math.max(1, limit));
}
