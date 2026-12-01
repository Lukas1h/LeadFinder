import { requireAppAuth } from "@/lib/appApiAuth";
import { getRecentMessageSends } from "@/lib/messageStats";

/**
 * GET /messages/search?q=: the message history filtered to sends whose agent
 * matches `q` by name or phone digits, newest first, over all time rather than
 * the last 100 (lib/messageStats.ts sendSearch). Same row shape as `sends` in
 * GET /messages. An empty `q` returns nothing.
 */
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const q = new URL(req.url).searchParams.get("q")?.trim() ?? "";
  const sends = q.length >= 2 ? await getRecentMessageSends(100, q) : [];
  return Response.json({ sends });
}
