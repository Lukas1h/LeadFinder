import { NextRequest, NextResponse, after } from "next/server";
import { leadgenChanges, processMetaLead, recordLeadgen, verifyMetaSignature } from "@/lib/meta";

export const maxDuration = 60;

/**
 * Meta's subscribe handshake: the app's Webhooks settings (Page → leadgen)
 * call this with the verify token typed there, which must equal
 * META_VERIFY_TOKEN.
 */
export function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const token = process.env.META_VERIFY_TOKEN;
  if (p.get("hub.mode") === "subscribe" && token && p.get("hub.verify_token") === token) {
    return new NextResponse(p.get("hub.challenge") ?? "", { status: 200 });
  }
  return NextResponse.json({ error: "forbidden" }, { status: 403 });
}

/**
 * A new instant-form lead (lib/meta.ts). Signed with the app secret
 * (X-Hub-Signature-256). The lead is recorded before answering so a retry is
 * a no-op; fetching its answers and linking the agent run after the 200, and
 * the meta cron retries any that failed.
 */
export async function POST(req: NextRequest) {
  const raw = await req.text();
  if (!verifyMetaSignature(raw, req.headers.get("x-hub-signature-256"))) {
    return NextResponse.json({ error: "bad signature" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }

  const ids: string[] = [];
  for (const change of leadgenChanges(body)) {
    const id = await recordLeadgen(change);
    if (id) ids.push(id);
  }
  after(async () => {
    for (const id of ids) await processMetaLead(id);
  });
  return NextResponse.json({ received: ids.length });
}
