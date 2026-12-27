// Opener topics: weather descriptions/summaries, friendly Roseburg news with
// real article context, no-repeat rotation and opener history helpers.

export const TOPIC_KINDS = ["weather", "news", "fact"];
export const OPENERS_HISTORY_LIMIT = 60;
export const FACTS_HISTORY_LIMIT = 15;
export const THREAD_CONTEXT_LIMIT = 5;
export const THREAD_CONTEXT_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

export const OPEN_METEO_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=43.2165&longitude=-123.3417&current=temperature_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=America%2FLos_Angeles&forecast_days=1";

export const GOOGLE_NEWS_RSS_URL =
  "https://news.google.com/rss/search?q=Roseburg+Oregon+when:14d&hl=en-US&gl=US&ceid=US:en";
/** Only fresh news: older stories read oddly as "saw this today". */
export const NEWS_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
export const NEWS_SUMMARY_MAX_CHARS = 900;
export const NEWS_ARTICLE_TIMEOUT_MS = 12_000;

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

// ---------- RSS / article text helpers ----------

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
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&rsquo;/gi, "'")
    .replace(/&lsquo;/gi, "'")
    .replace(/&ldquo;/gi, '"')
    .replace(/&rdquo;/gi, '"')
    .replace(/&hellip;/gi, "…")
    .replace(/&amp;/gi, "&");
}

/** Strip HTML tags/entities into one clean line. */
export function stripHtml(raw) {
  return decodeXmlEntities(String(raw ?? ""))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanHeadline(raw, { trimSource = true } = {}) {
  let title = stripHtml(raw);
  if (trimSource) {
    // Drop Google News' trailing " - Source".
    const idx = title.lastIndexOf(" - ");
    if (idx > 0) title = title.slice(0, idx).trim();
  }
  return title;
}

function normalizeWords(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function cleanDescription(raw, title, source) {
  let text = stripHtml(raw);
  if (!text) return "";
  // Strip the leading title/HTML link Google News puts in every description.
  if (title) {
    const t = String(title).trim();
    if (t && text.toLowerCase().startsWith(t.toLowerCase())) {
      text = text.slice(t.length).trim();
    } else if (t) {
      const titleTokens = t.split(/\s+/).filter(Boolean).length;
      const words = text.split(/\s+/);
      if (normalizeWords(words.slice(0, titleTokens).join(" ")) === normalizeWords(t)) {
        text = words.slice(titleTokens).join(" ");
      }
    }
  }
  // Strip a trailing copy of the source name (also in Google News descriptions).
  if (source) {
    const s = String(source).trim();
    if (s && text.toLowerCase().endsWith(s.toLowerCase())) {
      text = text.slice(0, text.length - s.length).trim();
    } else if (s) {
      const sourceTokens = s.split(/\s+/).filter(Boolean).length;
      const words = text.split(/\s+/);
      if (normalizeWords(words.slice(-sourceTokens).join(" ")) === normalizeWords(s)) {
        text = words.slice(0, words.length - sourceTokens).join(" ");
      }
    }
  }
  text = text.replace(/^[\s|–—-]+/, "").replace(/[\s|–—-]+$/, "").trim();
  if (!text || normalizeWords(text) === normalizeWords(source)) return "";
  return text;
}

/** Parse RSS <item> entries: title, link, description (cleaned), source, pubDate, ts. */
export function parseRssItems(xml) {
  const text = String(xml ?? "");
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const items = [];
  let m;
  const tagValue = (block, tag) => {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
    const match = re.exec(block);
    return match ? decodeXmlEntities(match[1]).trim() : null;
  };
  while ((m = itemRe.exec(text)) !== null) {
    const block = m[1];
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    if (!titleMatch) continue;
    const title = cleanHeadline(titleMatch[1]);
    if (!title) continue;

    const linkRaw = tagValue(block, "link");
    const link = linkRaw ? cleanHeadline(linkRaw, { trimSource: false }) : null;

    const sourceMatch = /<source\b[^>]*>([\s\S]*?)<\/source>/i.exec(block);
    const source = sourceMatch ? stripHtml(sourceMatch[1]) || null : null;

    const descriptionRaw =
      tagValue(block, "description") ?? tagValue(block, "content:encoded") ?? "";
    const description = cleanDescription(descriptionRaw, title, source);

    const pubDate = tagValue(block, "pubDate");
    const ts = pubDate ? Date.parse(pubDate) : NaN;
    items.push({
      title,
      link,
      description,
      source,
      pubDate,
      ts: Number.isNaN(ts) ? null : ts,
    });
  }
  return items;
}

export function parseRssHeadlines(xml) {
  return parseRssItems(xml).map((i) => i.title);
}

// ---------- friendly-news filtering ----------

/**
 * Things a friend would never text about (obituaries, crime/blotter, jobs,
 * real-estate ads) plus auto-generated scoreboards/schedules/video/photo pages
 * and national politics.
 */
const UNFIT_NEWS = new RegExp(
  [
    // obituaries / deaths
    "obituar", "\\bobits?\\b", "funeral home", "celebration of life", "passed away",
    "\\bdie[ds]?\\b", "\\bdeaths?\\b", "\\bdead\\b", "killed", "fatal", "murder", "homicide",
    "manslaughter", "suicide", "overdose",
    // crime / blotter / courts
    "police", "sheriff", "deput", "trooper", "state patrol", "\\bcrime\\b", "criminal",
    "blotter", "arrest", "accused", "charged", "indict", "sentenc", "convict", "\\bguilty\\b",
    "prison", "jail", "inmate", "suspect", "manhunt", "standoff", "\\bswat\\b", "shots fired",
    "shooting", "\\bshot\\b", "stabb", "assault", "beat(?:ing|en)?\\b",
    "robbery", "burglar", "theft", "stolen", "fraud", "scam", "\\bdrugs?\\b", "meth", "fentanyl",
    "\\bduii?\\b", "hit-and-run", "crash", "collision", "wreck", "arson", "investigation",
    "\\bprobe\\b", "\\braid\\b", "seized", "lawsuit", "\\bsues?\\b", "\\bsued\\b", "\\bcourt\\b",
    "\\bjudge\\b", "\\bjury\\b", "\\btrial\\b", "verdict", "\\bplea\\b", "probation", "warrant",
    "abuse", "neglect", "\\bmissing\\b", "sex offender", "domestic violence", "injured", "injur", "hospital",
    "house fire", "structure fire", "apartment fire", "firefighters?", "fire department", "displac",
    // jobs / employment
    "hiring", "job fair", "job openings?", "job postings?", "\\bjobs?\\b", "careers?", "employment",
    "unemployment", "help wanted", "looking for workers", "recruit", "staffing", "apply now",
    "wages?", "salar(?:y|ies)", "layoffs?", "workforce", "apprenticeship",
    // real-estate ads / listings / legal notices
    "for sale", "real estate", "\\blistings?\\b", "\\bmls\\b", "open house", "rentals?", "auction",
    "public notice", "legal notice", "\\blegals\\b",
    // auto-generated pages / scoreboards / schedule / media pages
    "maxpreps", "flowrestling", "scorebooklive", "hudl", "sports illustrated", "newsbreak",
    "\\bschedules?\\b", "^preview\\b", "\\bvs\\.?\\b", "\\s@\\s",
    "\\bvideos?\\b", "\\bphotos?\\b", "\\(\\d{2}-\\d{2}\\)", "\\(or\\)", "\\.(jpe?g|png|gif|mp4)\\b",
    "\\bscoreboard\\b", "\\bstandings\\b", "\\broster\\b", "how to watch", "live updates?",
    "weather forecast\\s*[-–—]",
    // national politics / generic encyclopedic hits
    "election", "ballot", "candidate", "senate", "congress", "legislature", "federal court",
    "supreme court", "white house", "immigration", "tariff", "mass shooting",
    "definition, statistics",
  ].join("|"),
  "i"
);

/**
 * Categories a friend plausibly texts about: local events, sports (actual
 * stories, not schedules/videos), weather-adjacent news, openings/businesses,
 * outdoors and human-interest/local items.
 */
const FRIENDLY_NEWS = new RegExp(
  [
    // local place names
    "roseburg", "douglas county", "umpqua", "sutherlin", "winston", "myrtle creek", "riddle",
    "canyonville", "glide", "oakland", "yoncalla", "\\bdrain\\b", "elkton", "tiller", "days creek",
    "camas valley", "azalea", "toketee", "winchester", "melrose", "dillard", "brockway", "clemans",
    "glendale", "galesville", "\\bpeel\\b", "scottsburg", "reedsport", "gardiner", "tenmile",
    "coquille", "coos bay", "medford", "grants pass", "eugene", "springfield", "roseburg high", "\\bucc\\b",
    // local events / community / openings / food / outdoors
    "festival", "\\bfest\\b", "\\bfair\\b", "parade", "concert", "showcase", "celebration", "anniversary",
    "festivities", "\\bevents?\\b", "farmers? market", "art show", "exhibit", "museum", "library",
    "theater", "theatre", "musical", "holiday", "christmas", "halloween", "thanksgiving", "new year",
    "easter", "fireworks", "tree lighting", "light show", "car show", "\\b5k\\b", "fun run", "fundraiser",
    "benefit", "food drive", "toy drive", "volunteer", "community", "grand opening", "ribbon cutting",
    "dedication", "unveiling", "block party", "movie night", "trunk or treat", "oktoberfest", "seafood",
    "\\bwine\\b", "brewery", "\\bbeer\\b", "tasting", "dinner", "brunch", "coffee", "cafe", "café",
    "bakery", "restaurant", "diner", "food truck", "grocery", "markets?", "store", "shop", "boutique",
    "bookstore", "gallery", "\\bpark\\b", "trail", "bridge", "splash pad", "skate park", "\\bpool\\b",
    "zoo", "aquarium", "whale", "hike", "hiking", "fishing", "\\briver\\b", "\\blake\\b", "waterfall",
    "birding", "wildlife", "salmon", "hatchery", "opens?", "opening", "opened", "now open", "reopens?",
    "reopened", "debut", "arrives?", "coming soon", "relocat", "expands?", "expansion", "remodel",
    "renovation", "construction begins", "breaks ground", "business", "downtown", "acquires?", "merger",
    "sells",
    // sports (real stories; auto-generated schedules/videos are blocked above)
    "football", "basketball", "baseball", "softball", "volleyball", "soccer", "wrestl", "swim",
    "track", "\\bgolf\\b", "tennis", "cross country", "cheer", "gymnast", "bowling", "hockey",
    "playoffs?", "championship", "state title", "state final", "semifinal", "quarterfinal",
    "tournament", "\\bgame\\b", "\\bmatch\\b", "\\bmeet\\b", "\\bdual\\b", "wins?", "\\bbeat\\b", "beats",
    "defeats?", "\\btops?\\b", "routs?", "shutout", "no-hitter", "home run", "touchdown", "scores?",
    "highlights", "athlete", "player", "\\bteam\\b", "coach", "\\bsigns?\\b", "commits?", "\\bmvp\\b",
    "all-league", "all-state", "raiders", "tribe", "monarchs", "pirates", "indians", "falcons",
    "eagles", "tigers", "lions", "ducks?", "beavers?",
    // weather-adjacent
    "weather", "forecast", "storm", "rain", "showers?", "snow", "snowfall", "freez", "frost",
    "\\bwind\\b", "gust", "\\bheat\\b", "heatwave", "temperature", "degrees", "flood", "river levels?",
    "smoke", "wildfire", "brush fire", "forest fire", "fire danger", "burn ban", "air quality",
    "\\bfog\\b", "thunder", "lightning", "hail", "waves?", "surf", "\\btide\\b", "tsunami", "avalanche",
    "drought", "rainfall", "precip",
    // human interest / school / animals
    "returns?", "reunion", "milestone", "birthday", "\\brecord\\b", "rescued", "rescue", "adopt",
    "animal", "\\bdog\\b", "\\bcat\\b", "\\bbear\\b", "cougar", "deer", "\\belk\\b", "eagle",
    "students?", "school", "teacher", "graduat", "scholarship", "award", "honor", "recognized",
    "raises?", "collects?", "donat", "charity", "surprise", "gift", "kindness", "hero",
  ].join("|"),
  "i"
);

/** A headline worth texting a friend about: friendly category, not grim/junk. */
export function isFitHeadline(title, extra = "") {
  const cleanTitle = cleanHeadline(title);
  const extraText = typeof extra === "string" ? stripHtml(extra) : "";
  const text = [cleanTitle, extraText].filter(Boolean).join(" ");
  if (!text) return false;
  if (cleanTitle.split(/\s+/).filter(Boolean).length < 4) return false;
  if (UNFIT_NEWS.test(text)) return false;
  if (!FRIENDLY_NEWS.test(text)) return false;
  return true;
}

/** Full-item check: also rejects auto-generated sports/schedule sources. */
export function isFriendlyNews(item, extra = "") {
  if (!item || typeof item !== "object") return isFitHeadline(item, extra);
  const source = String(item.source ?? "");
  if (/^(maxpreps|flowrestling|scorebooklive|hudl)$/i.test(source.trim())) return false;
  const extraText = typeof extra === "string" ? extra : "";
  return isFitHeadline(
    item.title,
    [item.description ?? "", source, extraText].filter(Boolean).join(" ")
  );
}

function usedSetOf(used) {
  const set = new Set();
  for (const entry of Array.isArray(used) ? used : []) {
    if (typeof entry === "string") set.add(entry);
    else if (entry && typeof entry === "object") {
      if (typeof entry.title === "string") set.add(entry.title);
      if (typeof entry.url === "string") set.add(entry.url);
    }
  }
  return set;
}

function freshFriendlyItems(xml, used, nowMs) {
  const usedSet = usedSetOf(used);
  const items = parseRssItems(xml).filter(
    (it) =>
      !usedSet.has(it.title) &&
      (!it.link || !usedSet.has(it.link)) &&
      isFriendlyNews(it) &&
      it.ts != null &&
      nowMs - it.ts <= NEWS_MAX_AGE_MS
  );
  if (items.length > 0 && items.every((it) => it.ts != null)) {
    // Stable newest-first sort; ties keep document order.
    items
      .map((it, index) => ({ it, index }))
      .sort((a, b) => b.it.ts - a.it.ts || a.index - b.index)
      .forEach((x, i) => {
        items[i] = x.it;
      });
  }
  return items;
}

/** Newest fit headline that is not in `used`; returns null if none. */
export function pickNewsHeadline(xml, used = [], nowMs = Date.now()) {
  const items = freshFriendlyItems(xml, used, nowMs);
  return items[0]?.title ?? null;
}

function truncateAtWord(raw, maxLength = NEWS_SUMMARY_MAX_CHARS) {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  const max = Math.max(20, Number(maxLength) || NEWS_SUMMARY_MAX_CHARS);
  if (s.length <= max) return s;
  let cut = s.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > max * 0.6) cut = cut.slice(0, lastSpace);
  return `${cut.trimEnd()}…`;
}

function parseHtmlAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function collectJsonLdDescriptions(value, descriptions, bodies) {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const v of value) collectJsonLdDescriptions(v, descriptions, bodies);
    return;
  }
  if (typeof value !== "object") return;
  if (typeof value.description === "string" && value.description.trim()) {
    descriptions.push(stripHtml(value.description));
  }
  if (typeof value.articleBody === "string" && value.articleBody.trim().length > 40) {
    bodies.push(stripHtml(value.articleBody));
  }
  if (value["@graph"]) collectJsonLdDescriptions(value["@graph"], descriptions, bodies);
  if (Array.isArray(value.mainEntity)) collectJsonLdDescriptions(value.mainEntity, descriptions, bodies);
  else if (value.mainEntity && typeof value.mainEntity === "object") {
    collectJsonLdDescriptions(value.mainEntity, descriptions, bodies);
  }
}

/** Pull an article's summary from meta tags, JSON-LD, or early paragraphs. */
export function extractArticleSummary(html, maxLength = NEWS_SUMMARY_MAX_CHARS) {
  const source = String(html ?? "");
  const meta = {};
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(source)) !== null) {
    const attrs = parseHtmlAttrs(m[0]);
    const key = String(attrs.property || attrs.name || attrs.itemprop || "").toLowerCase();
    if (!key || attrs.content == null) continue;
    if (!["og:description", "description", "twitter:description"].includes(key)) continue;
    const text = stripHtml(attrs.content);
    if (text && !meta[key]) meta[key] = text;
  }
  const metaCandidates = ["og:description", "description", "twitter:description"]
    .map((k) => meta[k])
    .filter(Boolean);

  const ldDescriptions = [];
  const ldBodies = [];
  const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  while ((m = ldRe.exec(source)) !== null) {
    let raw = m[1].trim();
    raw = raw.replace(/^<!--/, "").replace(/-->$/, "").trim();
    try {
      collectJsonLdDescriptions(JSON.parse(raw), ldDescriptions, ldBodies);
    } catch {
      // Malformed JSON-LD is common; fall through to meta/paragraphs.
    }
  }

  const body = source
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");
  const paragraphs = [];
  const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  while ((m = pRe.exec(body)) !== null && paragraphs.length < 6) {
    const text = stripHtml(m[1]);
    if (text.length < 40) continue;
    if (/cookie|subscribe|newsletter|sign up|all rights reserved|advertisement|terms of service|privacy policy|follow us|share this|related articles/i.test(text)) continue;
    paragraphs.push(text);
  }

  const pick = (list) =>
    list.find((c) => c.length >= 60) || list.find((c) => c.length >= 20) || "";
  let summary =
    pick(metaCandidates) ||
    pick(ldDescriptions) ||
    pick(paragraphs) ||
    pick(ldBodies) ||
    "";
  if (summary && summary.length < 200 && paragraphs.length > 0) {
    const first = paragraphs[0];
    if (!normalizeWords(first).startsWith(normalizeWords(summary).slice(0, 60))) {
      summary = `${summary} ${first}`;
    }
  }
  if (!summary) summary = paragraphs.join(" ");
  return truncateAtWord(stripHtml(summary), maxLength);
}

function isGoogleNewsArticleUrl(url) {
  try {
    const u = new URL(String(url));
    return /(^|\.)news\.google\.com$/i.test(u.hostname) && /\/articles\//.test(u.pathname);
  } catch {
    return false;
  }
}

function parseBatchexecuteUrl(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("[")) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        entry[0] === "wrb.fr" &&
        entry[1] === "Fbv4je" &&
        typeof entry[2] === "string"
      ) {
        try {
          const inner = JSON.parse(entry[2]);
          if (Array.isArray(inner) && inner[0] === "garturlres" && typeof inner[1] === "string") {
            return inner[1];
          }
        } catch {
          // Try the next response line.
        }
      }
    }
  }
  return null;
}

function makeSignal(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

/** Resolve a Google News RSS article link to the publisher's URL. */
export async function resolveGoogleNewsUrl(
  itemOrUrl,
  { fetchImpl = globalThis.fetch, timeoutMs = NEWS_ARTICLE_TIMEOUT_MS } = {}
) {
  const link = typeof itemOrUrl === "string" ? itemOrUrl : itemOrUrl?.link;
  if (!link || !isGoogleNewsArticleUrl(link)) return link || null;
  if (typeof fetchImpl !== "function") return null;
  const match = /\/articles\/([^/?#]+)/.exec(link);
  const id = match ? match[1] : null;
  if (!id) return null;
  try {
    const pageRes = await fetchImpl(link, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: makeSignal(timeoutMs),
    });
    if (!pageRes?.ok) return null;
    const html = await pageRes.text();
    const signature = /data-n-a-sg="([^"]+)"/.exec(html)?.[1];
    const timestamp = /data-n-a-ts="([^"]+)"/.exec(html)?.[1];
    if (!signature || !timestamp) return null;
    const inner = JSON.stringify([
      "garturlreq",
      [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
      id,
      timestamp,
      signature,
    ]);
    const body = `f.req=${encodeURIComponent(JSON.stringify([[["Fbv4je", inner]]]))}`;
    const res = await fetchImpl("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "User-Agent": "Mozilla/5.0",
      },
      body,
      signal: makeSignal(timeoutMs),
    });
    if (!res?.ok) return null;
    return parseBatchexecuteUrl(await res.text());
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return "article";
  }
}

/** Resolve and fetch an article page, returning { url, summary } or null. */
export async function fetchNewsArticle(
  item,
  { fetchImpl = globalThis.fetch, timeoutMs = NEWS_ARTICLE_TIMEOUT_MS, log = () => {} } = {}
) {
  if (typeof fetchImpl !== "function") return null;
  let articleUrl = null;
  try {
    articleUrl = await resolveGoogleNewsUrl(item, { fetchImpl, timeoutMs });
  } catch {
    articleUrl = null;
  }
  if (!articleUrl || !/^https?:\/\//i.test(articleUrl)) return null;
  try {
    const res = await fetchImpl(articleUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "text/html,application/xhtml+xml",
      },
      signal: makeSignal(timeoutMs),
    });
    if (!res?.ok) {
      log(`news article fetch failed (${hostOf(articleUrl)}): HTTP ${res?.status ?? "?"}`);
      return null;
    }
    const html = await res.text();
    return { url: articleUrl, summary: extractArticleSummary(html) };
  } catch (err) {
    log(`news article fetch failed (${hostOf(articleUrl)}): ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Pick the best unused friendly story with real context. Tries the freshest
 * candidates (newest first), resolving Google News links and fetching the
 * publisher article summary; falls back to a non-empty RSS description when
 * the article itself is unreachable. Never returns a headline-only story.
 */
export async function pickNewsStory(xml, used = [], options = {}) {
  const opts = typeof options === "number" ? { nowMs: options } : options || {};
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const maxCandidates = Number.isFinite(opts.maxCandidates) ? opts.maxCandidates : 5;
  const maxSummaryChars = Number.isFinite(opts.maxSummaryChars)
    ? opts.maxSummaryChars
    : NEWS_SUMMARY_MAX_CHARS;

  const items = freshFriendlyItems(xml, used, nowMs).slice(0, Math.max(1, maxCandidates));
  for (const item of items) {
    let article = null;
    if (typeof fetchImpl === "function") {
      try {
        article = await fetchNewsArticle(item, {
          fetchImpl,
          timeoutMs: opts.timeoutMs ?? NEWS_ARTICLE_TIMEOUT_MS,
          log,
        });
      } catch {
        article = null;
      }
    }
    const articleSummary = String(article?.summary ?? "").trim();
    if (articleSummary && !isFriendlyNews({ ...item, description: articleSummary }, articleSummary)) {
      continue;
    }
    const summary = truncateAtWord(
      stripHtml(articleSummary || item.description || ""),
      maxSummaryChars
    );
    if (!summary) continue;
    return {
      ...item,
      url: article?.url || item.link || null,
      summary,
    };
  }
  return null;
}

/** Model instruction material for a news story (includes real details). */
export function newsMaterial(story) {
  const source = story?.source ? ` (${story.source})` : "";
  const summary = story?.summary ? ` What happened: ${story.summary}` : "";
  return `this local news from Roseburg, Oregon: "${story?.title ?? ""}"${source}.${summary} Mention one concrete detail from it so they know what you're talking about.`;
}

/** Compact context saved with the opener so follow-up replies can answer. */
export function newsStoryContext(story) {
  const lines = [];
  if (story?.title) lines.push(`Headline: "${story.title}"`);
  if (story?.source) lines.push(`Source: ${story.source}`);
  if (story?.pubDate) lines.push(`Published: ${story.pubDate}`);
  if (story?.summary) lines.push(`Summary: ${story.summary}`);
  if (story?.url) lines.push(`Link: ${story.url}`);
  return lines.join("\n");
}

// ---------- rotation / history ----------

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

/**
 * Choose a topic kind respecting rotation, weather once/day, and news availability.
 * `forcedKind` bypasses all of that (test sends with --force --topic <kind>).
 */
export function chooseTopicKind({
  lastKind = null,
  targetKey = null,
  day = null,
  weatherUsed = {},
  newsAvailable = true,
  forcedKind = null,
} = {}) {
  if (forcedKind != null) return TOPIC_KINDS.includes(forcedKind) ? forcedKind : null;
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

/** Last 15 fact `about` strings (for prompting the model to pick something new). */
export function usedFactAbouts(openers, limit = FACTS_HISTORY_LIMIT) {
  return (Array.isArray(openers) ? openers : [])
    .filter((o) => o && o.kind === "fact" && typeof o.about === "string" && o.about)
    .map((o) => o.about)
    .slice(-Math.max(1, limit));
}

export function factAbout(text, max = 80) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Append per-thread opener context (keyed line|handle) and keep the last 5. */
export function rememberThreadContext(
  threadContexts,
  threadKey,
  entry,
  limit = THREAD_CONTEXT_LIMIT
) {
  const map =
    threadContexts && typeof threadContexts === "object" && !Array.isArray(threadContexts)
      ? { ...threadContexts }
      : {};
  if (threadKey == null) return map;
  const key = String(threadKey);
  const list = Array.isArray(map[key]) ? map[key].slice() : [];
  list.push({
    at: entry && entry.at != null ? String(entry.at) : new Date().toISOString(),
    kind: entry && entry.kind != null ? String(entry.kind) : "",
    text: entry && entry.text != null ? String(entry.text) : "",
    context: entry && entry.context != null ? String(entry.context) : "",
  });
  map[key] = list.slice(-Math.max(1, limit));
  return map;
}

/** Recent opener contexts for one thread, ignoring entries older than 14 days. */
export function recentThreadContext(
  threadContexts,
  threadKey,
  { nowMs = Date.now(), maxAgeMs = THREAD_CONTEXT_MAX_AGE_MS } = {}
) {
  if (!threadContexts || typeof threadContexts !== "object" || Array.isArray(threadContexts)) {
    return [];
  }
  if (threadKey == null) return [];
  const list = Array.isArray(threadContexts[String(threadKey)])
    ? threadContexts[String(threadKey)]
    : [];
  return list.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at)) return true;
    return nowMs - at <= maxAgeMs;
  });
}
