import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { put } from "@vercel/blob";
import { db } from "@/db";
import { agentDashboards } from "@/db/schema";

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
const RANDOM_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomSuffix(length: number): string {
  return Array.from(randomBytes(length), (byte) => RANDOM_CHARS[byte % RANDOM_CHARS.length]).join("");
}

/**
 * Uploads a dashboard headshot/logo image to Vercel Blob and returns its URL.
 * Does not save the details — the UI saves the returned URL through
 * src/app/api/a/[token]/details.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [dashboard] = await db
    .select({ agentId: agentDashboards.agentId })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "Upload the image as multipart/form-data." }, { status: 400 });
  }

  const kind = form.get("kind");
  if (kind !== "headshot" && kind !== "logo") {
    return NextResponse.json({ error: "kind must be headshot or logo." }, { status: 400 });
  }

  const file = form.get("file");
  if (!file || typeof file === "string") {
    return NextResponse.json({ error: "Choose an image to upload." }, { status: 400 });
  }

  const contentType = typeof file.type === "string" ? file.type.toLowerCase() : "";
  const ext = IMAGE_TYPES[contentType];
  if (!ext) {
    return NextResponse.json({ error: "Upload a JPG, PNG or WebP image." }, { status: 400 });
  }
  if (file.size === 0) {
    return NextResponse.json({ error: "That image is empty." }, { status: 400 });
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: "That image is larger than 4 MB." }, { status: 400 });
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(await file.arrayBuffer());
  } catch {
    return NextResponse.json({ error: "Couldn't read that image. Try again." }, { status: 400 });
  }
  if (bytes.length > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: "That image is larger than 4 MB." }, { status: 400 });
  }

  const pathname = `dashboards/${dashboard.agentId}/${kind}-${randomSuffix(10)}.${ext}`;
  try {
    const blob = await put(pathname, bytes, {
      access: "public",
      contentType,
      addRandomSuffix: false,
    });
    return NextResponse.json({ url: blob.url });
  } catch (err) {
    console.error("agent dashboard upload: Blob put failed", err);
    return NextResponse.json({ error: "Couldn't store that image. Try again." }, { status: 500 });
  }
}
