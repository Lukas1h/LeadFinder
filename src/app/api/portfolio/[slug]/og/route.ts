import { NextResponse } from "next/server";
import { loadLaunchKitOg, getLaunchKitOgLink, LAUNCH_KIT_OG_IMAGE } from "@/lib/launchKitOg";
import { renderLaunchKitOgImage } from "@/lib/launchKitOgImage";


/**
 * The dynamic launch-kit og:image for one portfolio link: the agent's own kit
 * listing in the phone (see lib/launchKitOgImage.tsx). Links with no kit
 * listing/photo fall back to the static launch-kit card; metadata points at
 * the static file directly in that case.
 */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const link = await getLaunchKitOgLink(slug).catch((err) => {
    console.error("launch kit og link failed", slug, err);
    return null;
  });
  if (!link) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const data = await loadLaunchKitOg(link.content, link.agentId, slug).catch((err) => {
    console.error("launch kit og data failed", slug, err);
    return null;
  });
  if (!data) return NextResponse.redirect(new URL(LAUNCH_KIT_OG_IMAGE, req.url), 307);
  try {
    return await renderLaunchKitOgImage(data);
  } catch (err) {
    console.error("launch kit og render failed", slug, err);
    return NextResponse.redirect(new URL(LAUNCH_KIT_OG_IMAGE, req.url), 307);
  }
}
