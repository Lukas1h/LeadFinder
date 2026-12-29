import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agentDashboards } from "@/db/schema";
import { currentAgentId } from "@/lib/agentSession";

/**
 * Where a signed-in agent goes: their existing dashboard link, if they already
 * have one. Never creates a dashboard row (signing in by code does that on
 * verify); null means not signed in or no dashboard yet.
 */
export async function signedInDashboardUrl(): Promise<string | null> {
  const agentId = await currentAgentId();
  if (!agentId) return null;
  const [dashboard] = await db
    .select({ token: agentDashboards.token })
    .from(agentDashboards)
    .where(eq(agentDashboards.agentId, agentId))
    .limit(1);
  return dashboard ? `/a/${dashboard.token}` : null;
}
