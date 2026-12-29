import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards, type DashboardAgentDetails } from "@/db/schema";

const MAX_LENGTH = 120;

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Saves the agent's own details (name, phone, brokerage, license, headshot,
 * logo) that override the agents row on their social posts.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const [dashboard] = await db
    .select({ id: agentDashboards.id })
    .from(agentDashboards)
    .where(eq(agentDashboards.token, token))
    .limit(1);
  if (!dashboard) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  const raw = body as Record<string, unknown>;

  const textFields = ["name", "phone", "brokerage", "license"] as const;
  const urlFields = ["headshot", "logo"] as const;
  const details: DashboardAgentDetails = {};

  for (const field of textFields) {
    const value = raw[field];
    if (value == null) {
      details[field] = null;
      continue;
    }
    if (typeof value !== "string") {
      return NextResponse.json({ error: `${field} must be a string or null` }, { status: 400 });
    }
    const trimmed = value.trim();
    if (trimmed.length > MAX_LENGTH) {
      return NextResponse.json(
        { error: `${field} is longer than ${MAX_LENGTH} characters` },
        { status: 400 },
      );
    }
    details[field] = trimmed || null;
  }

  for (const field of urlFields) {
    const value = raw[field];
    if (value == null) {
      details[field] = null;
      continue;
    }
    if (typeof value !== "string") {
      return NextResponse.json({ error: `${field} must be an https URL or null` }, { status: 400 });
    }
    const trimmed = value.trim();
    if (!trimmed) {
      details[field] = null;
      continue;
    }
    if (trimmed.length > MAX_LENGTH) {
      return NextResponse.json(
        { error: `${field} is longer than ${MAX_LENGTH} characters` },
        { status: 400 },
      );
    }
    if (!isHttpsUrl(trimmed)) {
      return NextResponse.json({ error: `${field} must be an https URL or null` }, { status: 400 });
    }
    details[field] = trimmed;
  }

  await db.update(agentDashboards).set({ details }).where(eq(agentDashboards.id, dashboard.id));
  return NextResponse.json({ ok: true });
}
