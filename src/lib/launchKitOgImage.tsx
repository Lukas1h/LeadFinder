import { readFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";

/**
 * Instagram DMs (and some iMessage/WhatsApp layouts) show the middle 630x630
 * of a 1200x630 preview, so the whole pitch (headline + phone with the agent's
 * listing) sits inside that centre square; the flanks only add the brand,
 * the subline and two story tiles, each wholly outside the square so a crop
 * never cuts through a word. X trims ~15 px top and bottom (2:1).
 */
export const LAUNCH_KIT_OG_SIZE = { width: 1200, height: 630 } as const;
export const LAUNCH_KIT_OG_CONTENT_TYPE = "image/png";
const W = LAUNCH_KIT_OG_SIZE.width;
const H = LAUNCH_KIT_OG_SIZE.height;
/** The centre square's left edge (285). */
const SQ = (W - H) / 2;

export interface LaunchKitOgListing {
  /** Kit photo picks' cover when set, else the listing's first photo. */
  photo: string;
  /** The two story tiles' photos (kit page/figure picks, else the next listing photos). */
  storyPhotos: string[];
  address: string;
  city: string;
  state: string;
  zipcode: string;
  price: number | null;
  beds: number | null;
  baths: number | null;
  sqft: number | null;
}

export interface LaunchKitOgAgent {
  name: string;
  brokerage: string;
  headshotUrl: string | null;
}

export interface LaunchKitOgData {
  slug: string;
  area: string;
  agent: LaunchKitOgAgent;
  listing: LaunchKitOgListing;
  /** Changes whenever any rendered field changes; part of the URL so it can be cached forever. */
  version: string;
}

/** What the card draws; built from a link's data, or by hand for the static fallback. */
export interface LaunchKitOgCard {
  handle: string;
  place: string;
  /** Avatar image URL; null = generic person icon. */
  avatarUrl: string | null;
  /** Monogram instead of a photo (our own hahn__media avatar). */
  avatarText?: string;
  cover: string;
  /** Text drawn over the cover; null when the cover is already a finished render. */
  coverText: { address: string; city: string; price: string; agent: string } | null;
  caption: string;
  likes: string;
  slides: number;
  stories: { photo: string; title: [string, string] | null; foot: string }[];
}

const FONT_DIR = path.join(process.cwd(), "src/assets/fonts/og");
type FontWeight = 400 | 500 | 600 | 700;
const FONT_FILES: { name: string; file: string; weight: FontWeight }[] = [
  { name: "Noto Serif", file: "NotoSerif-700.ttf", weight: 700 },
  { name: "Outfit", file: "Outfit-400.ttf", weight: 400 },
  { name: "Outfit", file: "Outfit-500.ttf", weight: 500 },
  { name: "Outfit", file: "Outfit-600.ttf", weight: 600 },
  { name: "Bodoni Moda", file: "BodoniModa-400.ttf", weight: 400 },
  { name: "Bodoni Moda", file: "BodoniModa-500.ttf", weight: 500 },
  { name: "Instrument Sans", file: "InstrumentSans-500.ttf", weight: 500 },
];

type OgFont = { name: string; data: ArrayBuffer; weight: FontWeight; style: "normal" };
let fontsPromise: Promise<OgFont[]> | null = null;
function loadFonts(): Promise<OgFont[]> {
  fontsPromise ??= Promise.all(
    FONT_FILES.map(async (f) => {
      const buf = await readFile(path.join(FONT_DIR, f.file));
      const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      return { name: f.name, data, weight: f.weight, style: "normal" as const };
    })
  );
  return fontsPromise;
}

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

async function fetchDataUri(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": BROWSER_UA, Accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const type = (res.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!type.startsWith("image/")) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > 8 * 1024 * 1024) return null;
    return `data:${type};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function handleOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "") || "yourname";
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function cityLine(l: LaunchKitOgListing, area: string): string {
  if (!l.city) return area;
  const tail = [l.state, l.zipcode].filter(Boolean).join(" ");
  return tail ? `${l.city}, ${tail}` : l.city;
}

function summaryOf(l: LaunchKitOgListing): string {
  const facts = [
    l.beds != null && `${l.beds} bed`,
    l.baths != null && `${l.baths} bath`,
    l.sqft != null && `${l.sqft.toLocaleString("en-US")} sq ft`,
  ]
    .filter(Boolean)
    .join(" · ");
  const price = l.price ? `Offered at $${l.price.toLocaleString("en-US")}.` : "";
  return [facts && `${facts}.`, price].filter(Boolean).join(" ");
}

function money(n: number | null): string {
  return n ? `$${n.toLocaleString("en-US")}` : "";
}

function agentLine(a: LaunchKitOgAgent): string {
  return a.brokerage ? `${a.name}, ${a.brokerage}` : a.name;
}

const svgDataUri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
const stroke = 'fill="none" stroke="#000" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"';
const ICON_HEART = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ${stroke}><path d="M16.8 3.5c-2 0-3.6 1.1-4.8 2.9-1.2-1.8-2.8-2.9-4.8-2.9C4.4 3.5 2.3 5.8 2.3 8.8c0 5.5 7.7 10.6 9.7 11.8 2-1.2 9.7-6.3 9.7-11.8 0-3-2.1-5.3-4.9-5.3Z"/></svg>`
);
const ICON_COMMENT = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ${stroke}><path d="M20.7 16.7A9.5 9.5 0 1 0 17 20.3L21.5 21.5Z"/></svg>`
);
const ICON_SHARE = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ${stroke}><path d="M22 3 9.2 10.1M22 3l-6.8 18-6-10.9L2 6.6Z"/></svg>`
);
const ICON_BOOKMARK = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ${stroke}><path d="M19.5 21 12 14.3 4.5 21V3.5h15Z"/></svg>`
);
const ICON_PERSON = svgDataUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="9.3" r="4.3" fill="#fff"/><path d="M3.5 22.5c0-4.6 3.8-7.6 8.5-7.6s8.5 3 8.5 7.6Z" fill="#fff"/></svg>`
);

const sans = { fontFamily: "Outfit" };
const serif = { fontFamily: "Noto Serif" };

/**
 * The phone at its 364x655 design size, on a transparent canvas with room for
 * its shadow. Rendered on its own and placed in the card as a scaled image:
 * satori's transform: scale doesn't carry to absolutely positioned children.
 */
function Phone({ card, coverUri, avatarUri }: { card: LaunchKitOgCard; coverUri: string; avatarUri: string | null }) {
  const { handle, place, coverText: t } = card;
  const statusBarStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", height: 36, padding: "12px 22px 4px", fontSize: 12, fontWeight: 600, flexShrink: 0 } as const;

  return (
    <div style={{ display: "flex", width: PHONE_CANVAS_W, height: PHONE_CANVAS_H, padding: `${PHONE_PAD}px ${PHONE_PAD}px 0` }}>
      <div
        style={{
          display: "flex",
          width: 364,
          height: 655,
          borderRadius: 42,
          border: "1px solid rgba(24,26,28,0.15)",
          background: "#181A1C",
          padding: 7,
          boxShadow: "0 20px 50px rgba(0,0,0,0.18)",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            width: "100%",
            height: "100%",
            borderRadius: 36,
            background: "#fff",
            overflow: "hidden",
            color: "#000",
            fontFamily: "Outfit",
          }}
        >
          {/* Status bar */}
          <div style={statusBarStyle}>
            <div style={{ display: "flex" }}>9:41</div>
            <div style={{ display: "flex", width: 76, height: 22, borderRadius: 999, background: "#000" }} />
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <div style={{ display: "flex", alignItems: "flex-end", gap: 1, height: 12 }}>
                <div style={{ width: 3, height: 4, borderRadius: 1, background: "#000" }} />
                <div style={{ width: 3, height: 6, borderRadius: 1, background: "#000" }} />
                <div style={{ width: 3, height: 9, borderRadius: 1, background: "#000" }} />
                <div style={{ width: 3, height: 12, borderRadius: 1, background: "#000" }} />
              </div>
              <div style={{ display: "flex", width: 21, height: 10, borderRadius: 3, border: "1px solid rgba(0,0,0,0.4)", padding: 1, boxSizing: "border-box" }}>
                <div style={{ display: "flex", width: "100%", height: "100%", borderRadius: 1.5, background: "#000" }} />
              </div>
            </div>
          </div>

          {/* Feed header */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 12px 9px", flexShrink: 0 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 31,
                height: 31,
                borderRadius: 999,
                padding: 1.5,
                backgroundImage: "linear-gradient(135deg, #FEDA75 0%, #FA7E1E 25%, #D62976 50%, #962FBF 75%, #4F5BD5 100%)",
                boxSizing: "border-box",
                flexShrink: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "100%", height: "100%", borderRadius: 999, background: "#fff", padding: 1.5, boxSizing: "border-box" }}>
                {avatarUri ? (
                  <img src={avatarUri} width={25} height={25} style={{ width: 25, height: 25, borderRadius: 999, objectFit: "cover" }} />
                ) : card.avatarText ? (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 25, height: 25, borderRadius: 999, background: "#181A1C", color: "#fff", ...serif, fontWeight: 700, fontSize: 9.5 }}>
                    {card.avatarText}
                  </div>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 25, height: 25, borderRadius: 999, background: "#C7C7CC", overflow: "hidden" }}>
                    <img src={ICON_PERSON} width={25} height={25} style={{ width: 25, height: 25 }} />
                  </div>
                )}
              </div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", flex: 1, minWidth: 0, lineHeight: 1.2 }}>
              <div style={{ display: "flex", fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{handle}</div>
              <div style={{ display: "flex", fontSize: 10.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{place}</div>
            </div>
            <div style={{ display: "flex", fontSize: 15, fontWeight: 700, letterSpacing: 0.5, paddingRight: 2 }}>•••</div>
          </div>

          {/* Kit cover post (KitPostListedCover, 4:5) */}
          <div style={{ display: "flex", position: "relative", width: 348, height: 435, overflow: "hidden", background: "#16241A", flexShrink: 0 }}>
            <img src={coverUri} style={{ position: "absolute", top: 0, left: 0, width: 348, height: 435, objectFit: "cover" }} />
            {t && (
              <>
              <div
                style={{
                  display: "flex",
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: 348,
                  height: 435,
                  backgroundImage: "linear-gradient(to bottom, rgba(22,36,26,0.70) 0px, rgba(22,36,26,0.56) 83px, rgba(22,36,26,0.38) 139px, rgba(22,36,26,0) 187px)",
                }}
              />
              <div
                style={{
                  display: "flex",
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: 348,
                  height: 435,
                  backgroundImage: "linear-gradient(to top, rgba(10,13,16,0.85) 0%, rgba(10,13,16,0.80) 13%, rgba(10,13,16,0) 42%)",
                }}
              />
              <div
                style={{
                  display: "flex",
                  position: "absolute",
                  top: 27,
                  left: 0,
                  width: 348,
                  justifyContent: "center",
                  fontFamily: "Bodoni Moda",
                  fontWeight: 500,
                  fontSize: 126,
                  lineHeight: 1,
                  letterSpacing: "-0.045em",
                  color: "#fff",
                }}
              >
                Listed
              </div>
              <div
                style={{
                  display: "flex",
                  position: "absolute",
                  top: 18,
                  left: 23,
                  width: 278,
                  alignItems: "baseline",
                  justifyContent: "space-between",
                  gap: 8,
                  color: "#fff",
                  fontFamily: "Instrument Sans",
                  fontWeight: 500,
                  fontSize: 10.5,
                  lineHeight: 1.2,
                }}
              >
                <div style={{ display: "flex", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.address}</div>
                <div style={{ display: "flex", whiteSpace: "nowrap", flexShrink: 0 }}>{t.city}</div>
              </div>
              <div style={{ display: "flex", position: "absolute", left: 23, bottom: 19, width: 302, flexDirection: "column", color: "#fff" }}>
                <div style={{ display: "flex", fontFamily: "Bodoni Moda", fontWeight: 400, fontSize: 29.5, lineHeight: 1.02, letterSpacing: "-0.025em" }}>Now on the market.</div>
                <div style={{ display: "flex", marginTop: 8, alignItems: "flex-start", justifyContent: "space-between", gap: 10, fontFamily: "Instrument Sans", fontWeight: 500, fontSize: 10.5, lineHeight: 1.25 }}>
                  <div style={{ display: "flex", whiteSpace: "nowrap", flexShrink: 0 }}>{t.price}</div>
                  <div style={{ display: "flex", flex: 1, justifyContent: "flex-end", textAlign: "right" }}>{t.agent}</div>
                </div>
              </div>
              </>
            )}
            <div
              style={{
                display: "flex",
                position: "absolute",
                top: 8,
                right: 8,
                borderRadius: 999,
                padding: "2px 8px",
                background: "rgba(18,18,18,0.7)",
                color: "#fff",
                fontSize: 9.5,
                fontWeight: 500,
                lineHeight: 1.3,
              }}
            >
              1/{card.slides}
            </div>
          </div>

          {/* Actions */}
          <div style={{ display: "flex", position: "relative", alignItems: "center", height: 35, padding: "9px 12px 5px", boxSizing: "border-box", flexShrink: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 13 }}>
              <img src={ICON_HEART} width={21} height={21} />
              <img src={ICON_COMMENT} width={21} height={21} />
              <img src={ICON_SHARE} width={21} height={21} />
            </div>
            <div style={{ display: "flex", position: "absolute", top: 0, bottom: 0, left: 0, right: 0, alignItems: "center", justifyContent: "center", gap: 3 }}>
              {Array.from({ length: card.slides }, (_, i) => (
                <div key={i} style={{ display: "flex", width: 5, height: 5, borderRadius: 999, background: i === 0 ? "#0095F6" : "#A8A8A8" }} />
              ))}
            </div>
            <div style={{ display: "flex", marginLeft: "auto" }}>
              <img src={ICON_BOOKMARK} width={21} height={21} />
            </div>
          </div>

          {/* Likes + caption */}
          <div style={{ display: "flex", alignItems: "baseline", padding: "2px 12px 0", fontSize: 11.5, fontWeight: 600, lineHeight: 1.35, flexShrink: 0 }}>{card.likes}</div>
          <div style={{ display: "flex", padding: "3px 12px 0", fontSize: 11.5, lineHeight: 1.35, flexShrink: 0 }}>
            <div style={{ display: "flex", fontWeight: 600, flexShrink: 0 }}>{handle}</div>
            <div style={{ display: "flex", marginLeft: 4 }}>{card.caption}</div>
          </div>
          <div style={{ display: "flex", padding: "3px 12px 0", fontSize: 11.5, lineHeight: 1.35, color: "#737373", flexShrink: 0 }}>View all 6 comments</div>
        </div>
      </div>
    </div>
  );
}

/** One of the two story tiles in the right flank (9:16). */
function StoryTile({ story, uri, left, top }: { story: LaunchKitOgCard["stories"][number]; uri: string; left: number; top: number }) {
  return (
    <div
      style={{
        display: "flex",
        position: "absolute",
        left,
        top,
        width: STORY_W,
        height: STORY_H,
        borderRadius: 12,
        border: "3px solid #fff",
        background: "#16241A",
        overflow: "hidden",
        boxShadow: "0 12px 30px rgba(0,0,0,0.18)",
      }}
    >
      <img src={uri} style={{ position: "absolute", top: 0, left: 0, width: STORY_W - 6, height: STORY_H - 6, objectFit: "cover" }} />
      {story.title && (
        <>
          <div
            style={{
              display: "flex",
              position: "absolute",
              top: 0,
              left: 0,
              width: STORY_W - 6,
              height: STORY_H - 6,
              backgroundImage: "linear-gradient(to bottom, rgba(22,36,26,0.62) 0%, rgba(22,36,26,0) 45%, rgba(10,13,16,0) 72%, rgba(10,13,16,0.7) 100%)",
            }}
          />
          <div style={{ display: "flex", position: "absolute", top: 16, left: 0, width: STORY_W - 6, flexDirection: "column", alignItems: "center", color: "#fff", fontFamily: "Bodoni Moda", fontWeight: 500, fontSize: 30, lineHeight: 0.98, letterSpacing: "-0.03em" }}>
            <div style={{ display: "flex" }}>{story.title[0]}</div>
            <div style={{ display: "flex" }}>{story.title[1]}</div>
          </div>
          <div style={{ display: "flex", position: "absolute", bottom: 12, left: 0, width: STORY_W - 6, justifyContent: "center", color: "#fff", fontFamily: "Instrument Sans", fontWeight: 500, fontSize: 9, whiteSpace: "nowrap" }}>
            {story.foot}
          </div>
        </>
      )}
    </div>
  );
}

const PHONE_PAD = 36;
const PHONE_CANVAS_W = 364 + 2 * PHONE_PAD;
const PHONE_CANVAS_H = 655 + PHONE_PAD;
const STORY_W = 118;
const STORY_H = 210;
/** Phone width inside the square: big enough to read the listing, small enough that the post ends above the bottom edge. */
const PHONE_SCALE = 300 / 364;
const PHONE_TOP = 168;

/** The card for a link with its own kit listing. */
export function launchKitOgCard(data: LaunchKitOgData): LaunchKitOgCard {
  const { agent, listing, area } = data;
  const handle = handleOf(agent.name);
  const place = cityLine(listing, area);
  const summary = summaryOf(listing);
  const street = truncate(listing.address || place, 19);
  return {
    handle,
    place,
    avatarUrl: agent.headshotUrl,
    cover: listing.photo,
    coverText: {
      address: truncate(listing.address || place, 34),
      city: truncate(place, 28),
      price: money(listing.price),
      agent: agentLine(agent),
    },
    caption: `Just listed in ${listing.city || area}. ${summary} Message me for a private showing.`,
    likes: "Liked by hahn__media and 48 others",
    slides: 3,
    stories: [
      { photo: listing.storyPhotos[0] || listing.photo, title: ["Just", "listed"], foot: street },
      { photo: listing.storyPhotos[1] || listing.photo, title: ["Open", "house"], foot: street },
    ],
  };
}

/** The 1200x630 launch-kit card with this link's own kit listing in the phone. */
export async function renderLaunchKitOgImage(data: LaunchKitOgData): Promise<ImageResponse> {
  return renderLaunchKitOgCard(launchKitOgCard(data));
}

/**
 * Draws a card. Throws when the cover can't be fetched (callers fall back to
 * the static card); a story photo that fails shows the cover instead.
 */
export async function renderLaunchKitOgCard(card: LaunchKitOgCard): Promise<ImageResponse> {
  const [fonts, coverUri, avatarUri, ...storyUris] = await Promise.all([
    loadFonts(),
    fetchDataUri(card.cover),
    card.avatarUrl ? fetchDataUri(card.avatarUrl) : Promise.resolve(null),
    ...card.stories.map((st) => (st.photo === card.cover ? Promise.resolve(null) : fetchDataUri(st.photo))),
  ]);
  if (!coverUri) throw new Error("Could not load the listing cover photo");
  const phone = new ImageResponse(<Phone card={card} coverUri={coverUri} avatarUri={avatarUri} />, {
    width: PHONE_CANVAS_W,
    height: PHONE_CANVAS_H,
    fonts,
  });
  const phoneUri = `data:image/png;base64,${Buffer.from(await phone.arrayBuffer()).toString("base64")}`;
  const phoneW = PHONE_CANVAS_W * PHONE_SCALE;
  const phoneH = PHONE_CANVAS_H * PHONE_SCALE;

  return new ImageResponse(
    (
      <div
        style={{
          display: "flex",
          position: "relative",
          width: W,
          height: H,
          background: "#fff",
          overflow: "hidden",
          fontFamily: "Outfit",
          color: "#181A1C",
        }}
      >
        {/* Left flank (0–285): brand and subline, clear of the square. */}
        <div style={{ display: "flex", position: "absolute", left: 50, top: 54, width: SQ - 80, flexDirection: "column" }}>
          <div style={{ display: "flex", ...serif, fontWeight: 700, fontSize: 30, lineHeight: 1, letterSpacing: "-0.025em" }}>Hahn Media</div>
          <div style={{ display: "flex", marginTop: 8, fontWeight: 500, fontSize: 8.5, letterSpacing: "0.28em", color: "rgba(24,26,28,0.7)" }}>REAL ESTATE PHOTO &amp; VIDEO</div>
        </div>
        <div style={{ display: "flex", position: "absolute", left: 50, top: 250, width: SQ - 86, flexDirection: "column", fontSize: 19, lineHeight: 1.45, color: "rgba(24,26,28,0.72)" }}>
          <div style={{ display: "flex" }}>MLS-ready</div>
          <div style={{ display: "flex", fontWeight: 500, color: "#181A1C" }}>photos, video, flyers</div>
          <div style={{ display: "flex" }}>and a free social kit,</div>
          <div style={{ display: "flex" }}>captions written.</div>
        </div>
        <div style={{ display: "flex", position: "absolute", left: 50, bottom: 50, alignItems: "center", gap: 8, fontSize: 14, fontWeight: 500, color: "rgba(24,26,28,0.52)" }}>
          <div style={{ display: "flex", width: 5, height: 5, borderRadius: 999, background: "#D67F1F" }} />
          <div style={{ display: "flex" }}>@hahn__media</div>
        </div>

        {/* Centre square (285–915): the whole pitch on its own. */}
        <div style={{ display: "flex", position: "absolute", left: SQ, top: 30, width: H, flexDirection: "column", alignItems: "center" }}>
          <div
            style={{
              display: "flex",
              border: "1px solid rgba(214,127,31,0.6)",
              padding: "6px 12px 5px",
              fontWeight: 500,
              fontSize: 11,
              lineHeight: 1,
              letterSpacing: "0.3em",
              color: "#B8691A",
            }}
          >
            FREE WITH EVERY SHOOT
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", marginTop: 14, ...serif, fontWeight: 700, fontSize: 40, lineHeight: 1.1, letterSpacing: "-0.025em" }}>
            <div style={{ display: "flex" }}>One booking.</div>
            <div style={{ display: "flex" }}>Every post, already made.</div>
          </div>
        </div>
        <img src={phoneUri} width={phoneW} height={phoneH} style={{ position: "absolute", left: W / 2 - phoneW / 2, top: PHONE_TOP - PHONE_PAD * PHONE_SCALE, width: phoneW, height: phoneH }} />

        {/* Right flank (915–1200): two of the kit's stories. */}
        {card.stories[0] && <StoryTile story={card.stories[0]} uri={storyUris[0] ?? coverUri} left={SQ + H + 36} top={128} />}
        {card.stories[1] && <StoryTile story={card.stories[1]} uri={storyUris[1] ?? coverUri} left={W - 44 - STORY_W} top={236} />}
        <div style={{ display: "flex", position: "absolute", left: SQ + H + 36, top: 476, width: W - SQ - H - 80, fontSize: 15, fontWeight: 500, color: "rgba(24,26,28,0.6)" }}>
          7 posts · 3 stories
        </div>
      </div>
    ),
    {
      ...LAUNCH_KIT_OG_SIZE,
      fonts,
      headers: {
        "Content-Type": LAUNCH_KIT_OG_CONTENT_TYPE,
        "Cache-Control": "public, max-age=31536000, immutable",
        "CDN-Cache-Control": "public, max-age=31536000, immutable",
      },
    }
  );
}
