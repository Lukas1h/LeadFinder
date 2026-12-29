// Renders the static launch-kit link preview (1200x630 JPG) that launch-kit
// portfolio links fall back to when they have no kit listing with photos
// (LAUNCH_KIT_OG_IMAGE in src/lib/launchKitOg.ts). Same renderer and layout
// as the per-link card, drawn with our real hahn__media McMillan renders.
// Run: npx tsx scripts/make-launch-kit-og.mts [out.jpg]
import { writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { renderLaunchKitOgCard } from "../src/lib/launchKitOgImage";

const SOCIAL = "https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/social/mcmillan/";
const out = process.argv[2] ?? path.join(process.cwd(), "public/agent-page/og/launch-kit-v2.jpg");

const res = await renderLaunchKitOgCard({
  handle: "hahn__media",
  place: "Eugene, OR",
  avatarUrl: null,
  avatarText: "HM",
  cover: `${SOCIAL}1-listed-1-cover.jpg`,
  coverText: null,
  caption: "Launch kit for 3460 McMillan St. Photos, reel and every post, free with the shoot.",
  likes: "214 likes",
  slides: 5,
  stories: [
    { photo: `${SOCIAL}1-listed-story.jpg`, title: null, foot: "" },
    { photo: `${SOCIAL}5-open-house-story.jpg`, title: null, foot: "" },
  ],
});
const jpg = await sharp(Buffer.from(await res.arrayBuffer())).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
await writeFile(out, jpg);
console.log(`${out} ${jpg.length} bytes`);
