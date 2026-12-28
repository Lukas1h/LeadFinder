import { callGemini, fetchImagePart, type GeminiImagePart } from "@/lib/gemini";
import type { KitPhotoPicks } from "@/db/schema";

const MODEL = "gemini-3.5-flash-lite";

// One call reads up to 36 photos (24 from the main listing, 12 from the
// optional second listing). Capping keeps the request's download/encode time
// and Gemini's image-token cost bounded on listings with 60+ photos.
const MAX_A_PHOTOS = 24;
const MAX_B_PHOTOS = 12;

const PROMPT = `
You are picking 5 photos from a real estate listing's photo gallery to build an agent's sample Instagram posts.

Each image is labeled just before it: "Photo A1", "A2"… are from the main listing, and "B1", "B2"… are from a second listing when present.

Pick exactly one photo for each of the 5 slots, using 5 DIFFERENT photos:
- "cover": the "Listed" cover post. A front exterior of the home with clear sky / open room above the roof so a big word can sit over the sky. If one exists, pick the front exterior with the most room above the roof; otherwise the best exterior; otherwise the best photo overall.
- "page": the "Just listed in…" post. The best wide interior shot (living room / main living space).
- "figure": the collage's main photo. A kitchen or the standout room (the most impressive interior).
- "inset": the collage's smaller inset photo. A detail or a second interior in a DIFFERENT room from "figure".
- "pending": the "Pending" post. A different exterior / backyard / aerial. When B photos exist, pick this from the B photos. Otherwise pick a different exterior / backyard / aerial than "cover" (not the same photo).

Avoid floor plans, maps, text graphics, screenshots, blurry, dark, or cluttered shots.

Respond with ONLY a JSON object using labels, like:
{"cover":"A3","page":"A7","figure":"A5","inset":"A9","pending":"B1"}`;

type Candidate = { label: string; url: string; group: "A" | "B" };

function cleanPhotos(photos: string[] | null | undefined): string[] {
  return (photos ?? []).map((p) => (typeof p === "string" ? p.trim() : "")).filter(Boolean);
}

/**
 * Zillow CDN URLs end in a size variant like "-uncropped_scaled_within_1536_1152.jpg"
 * or "-cc_ft_1536.jpg". Swap to a 576px-wide variant for the Gemini request
 * only — smaller download, same photo. Non-Zillow/unknown URLs go through as-is,
 * and the caller always returns the original URL, not this one.
 */
function requestUrl(original: string): string {
  try {
    const u = new URL(original);
    if (u.hostname !== "photos.zillowstatic.com" && u.hostname !== "zillowstatic.com") return original;
    const swapped = u.pathname.replace(
      /-(?:cc_ft_\d+|uncropped_scaled_within_\d+_\d+|sc_\d+_\d+)\.(jpe?g)$/i,
      "-cc_ft_576.$1"
    );
    if (swapped === u.pathname) return original;
    u.pathname = swapped;
    return u.toString();
  } catch {
    return original;
  }
}

/** Fetch the small variant first; if that fails, fall back to the original URL. */
async function fetchPart(original: string): Promise<GeminiImagePart | null> {
  const small = requestUrl(original);
  const part = await fetchImagePart(small);
  if (part || small === original) return part;
  return fetchImagePart(original);
}

function normalizeLabel(value: unknown, valid: Set<string>): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().toUpperCase().match(/^(?:PHOTO\s+)?([AB]\d+)$/);
  const label = match?.[1] ?? null;
  return label && valid.has(label) ? label : null;
}

/**
 * Picks the 5 launch-kit photos from a listing's Zillow photos (and optionally a
 * second listing's for the "Pending" post). Returns the original photo URLs, or
 * null when there are no photos to pick from or the Gemini call fails entirely
 * (callers fall back to the listing's own photo order).
 */
export async function pickKitPhotos(photos: string[], photos2?: string[] | null): Promise<KitPhotoPicks | null> {
  const aPhotos = cleanPhotos(photos).slice(0, MAX_A_PHOTOS);
  const bPhotos = cleanPhotos(photos2).slice(0, MAX_B_PHOTOS);
  if (aPhotos.length === 0 && bPhotos.length === 0) return null;

  const candidates: Candidate[] = [
    ...aPhotos.map((url, i) => ({ label: `A${i + 1}`, url, group: "A" as const })),
    ...bPhotos.map((url, i) => ({ label: `B${i + 1}`, url, group: "B" as const })),
  ];

  // Fetched in parallel; broken/missing photos are skipped rather than failing the pick.
  const parts = await Promise.all(candidates.map((c) => fetchPart(c.url)));
  const shown: { label: string; url: string; group: "A" | "B"; part: GeminiImagePart }[] = [];
  candidates.forEach((c, i) => {
    const part = parts[i];
    if (part) shown.push({ ...c, part });
  });
  if (shown.length === 0) return null;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("pickKitPhotos: GEMINI_API_KEY is not set");
    return null;
  }

  const requestParts: (GeminiImagePart | { text: string })[] = [{ text: PROMPT }];
  for (const s of shown) {
    requestParts.push({ text: `Photo ${s.label}` });
    requestParts.push(s.part);
  }

  let content: string | null = null;
  try {
    content = await callGemini({
      model: MODEL,
      apiKey,
      parts: requestParts,
      generationConfig: { temperature: 0, responseMimeType: "application/json" },
      logLabel: "pickKitPhotos",
    });
  } catch (err) {
    console.error("pickKitPhotos: Gemini call failed", err);
    return null;
  }
  if (!content) return null;

  let parsed: Partial<Record<keyof KitPhotoPicks, unknown>> = {};
  try {
    const raw = JSON.parse(content) as unknown;
    if (raw && typeof raw === "object") parsed = raw as Partial<Record<keyof KitPhotoPicks, unknown>>;
  } catch {
    parsed = {};
  }

  const byLabel = new Map(shown.map((s) => [s.label, s.url] as const));
  const labels = shown.map((s) => s.label);
  const valid = new Set(labels);
  const hasA = shown.some((s) => s.group === "A");
  const hasB = shown.some((s) => s.group === "B");

  const groupFor = (key: keyof KitPhotoPicks): "A" | "B" => {
    if (key === "pending") return hasB ? "B" : "A";
    return hasA ? "A" : "B";
  };

  const slotOrder: { key: keyof KitPhotoPicks; preferred: string[] }[] = [
    { key: "cover", preferred: ["A1"] },
    { key: "page", preferred: ["A2"] },
    { key: "figure", preferred: ["A3"] },
    { key: "inset", preferred: ["A4"] },
    { key: "pending", preferred: [hasB ? "B1" : "A5"] },
  ];

  const used = new Set<string>();
  const picks = {} as KitPhotoPicks;

  for (const slot of slotOrder) {
    const group = groupFor(slot.key);
    const chosenFromAi = normalizeLabel(parsed[slot.key], valid);
    let chosen: string | null =
      chosenFromAi && chosenFromAi.startsWith(group) && !used.has(chosenFromAi) ? chosenFromAi : null;

    if (!chosen) {
      const inGroup = labels.filter((l) => l.startsWith(group));
      const order = [
        ...slot.preferred,
        ...inGroup,
        ...labels.filter((l) => l.startsWith(group)),
        ...labels,
      ];
      chosen = order.find((l) => valid.has(l) && !used.has(l)) ?? null;
    }
    // Fewer than 5 usable photos means repeats are unavoidable; prefer repeating
    // within the slot's own listing (and pending from B when B exists).
    if (!chosen) {
      const inGroup = labels.filter((l) => l.startsWith(group));
      chosen = slot.preferred.find((l) => valid.has(l)) ?? inGroup[0] ?? labels[0];
    }

    used.add(chosen);
    picks[slot.key] = byLabel.get(chosen)!;
  }

  return picks;
}
