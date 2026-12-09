"use server";

import { asc, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db";
import { AGENT_RELATIONSHIP_STATUSES, AUTO_REPLY_MODES, markets, messagePresets, replyRules, type ReplyCandidate, type ReplyRuleConditions } from "@/db/schema";
import { REPLY_INTENTS } from "@/lib/autoReply/intents";

/**
 * Writes for the Auto replies page (docs/AGENT-GUIDE.md "Auto replies"):
 * reply_rules CRUD/reorder and a market's auto_reply_mode. Only Lukas flips a
 * mode, from this page; nothing else here sends anything.
 */

type Result = { error?: string };

function firstError(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join(".") || "form"}: ${issue.message}` : "Check the form";
}

function revalidate() {
  revalidatePath("/auto-replies");
  revalidatePath("/inbox");
}

const stepSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), presetId: z.uuid(), variantId: z.uuid().nullable().optional() }),
  z.object({ type: z.literal("email"), presetId: z.uuid(), variantId: z.uuid().nullable().optional() }),
  z.object({ type: z.literal("set_status"), relationshipStatus: z.enum(AGENT_RELATIONSHIP_STATUSES) }),
  // A wait splits the candidate into timed segments; 1 minute to 7 days.
  z.object({ type: z.literal("wait"), minutes: z.number().int().min(1).max(10_080) }),
]);

const candidateSchema = z.object({
  label: z.string().trim().min(1, "Each candidate needs a label").max(120),
  steps: z.array(stepSchema).min(1, "Each candidate needs at least one step").max(10),
});

const minute = z.number().int().min(0).max(1439);
const conditionsSchema = z
  .object({
    intents: z.array(z.enum(REPLY_INTENTS)).optional(),
    markets: z.array(z.string().min(1)).optional(),
    lineIds: z.array(z.uuid()).optional(),
    coldPresetIds: z.array(z.uuid()).optional(),
    coldVariantIds: z.array(z.uuid()).optional(),
    bigBrokerage: z.boolean().optional(),
    hasActiveListing: z.boolean().optional(),
    newAgent: z.boolean().optional(),
    hasPortfolioLink: z.boolean().optional(),
    hasEmail: z.boolean().optional(),
    messageHasEmail: z.boolean().optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).optional(),
    localMinuteFrom: minute.optional(),
    localMinuteTo: minute.optional(),
    maxReplyMinutes: z.number().int().min(1).max(100_000).optional(),
  })
  // Empty lists mean "no constraint", so they're stored as absent.
  .transform((c) =>
    Object.fromEntries(
      Object.entries(c).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))
    ) as typeof c
  );

const ruleSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(200),
  enabled: z.boolean(),
  conditions: conditionsSchema,
  candidates: z.array(candidateSchema).max(20),
  handoff: z.boolean(),
  stopAfter: z.boolean(),
  notes: z
    .string()
    .nullable()
    .transform((s) => (s?.trim() ? s.trim() : null)),
});

/** What the dialog sends; the schema above checks it for real. */
export type RuleInput = {
  name: string;
  enabled: boolean;
  conditions: ReplyRuleConditions;
  candidates: ReplyCandidate[];
  handoff: boolean;
  stopAfter: boolean;
  notes: string | null;
};

/** Every step's template must exist, not be archived, and match the step's channel. */
async function checkPresets(candidates: z.output<typeof ruleSchema>["candidates"]): Promise<string | null> {
  const ids = [
    ...new Set(
      candidates.flatMap((c) => c.steps.flatMap((s) => (s.type === "text" || s.type === "email" ? [s.presetId] : [])))
    ),
  ];
  if (ids.length === 0) return null;
  const rows = await db
    .select({ id: messagePresets.id, channel: messagePresets.channel, archivedAt: messagePresets.archivedAt })
    .from(messagePresets)
    .where(inArray(messagePresets.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const c of candidates) {
    for (const s of c.steps) {
      if (s.type !== "text" && s.type !== "email") continue;
      const p = byId.get(s.presetId);
      if (!p || p.archivedAt) return `"${c.label}": a template is missing or archived`;
      if ((s.type === "text") !== (p.channel === "sms")) return `"${c.label}": a ${s.type} step uses a ${p.channel} template`;
    }
  }
  return null;
}

export async function createReplyRule(input: RuleInput): Promise<Result> {
  const parsed = ruleSchema.safeParse(input);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const bad = await checkPresets(parsed.data.candidates);
  if (bad) return { error: bad };
  const existing = await db.select({ position: replyRules.position }).from(replyRules);
  const position = existing.reduce((m, r) => Math.max(m, r.position), 0) + 10;
  await db.insert(replyRules).values({ ...parsed.data, flowStep: "first_reply", position });
  revalidate();
  return {};
}

export async function updateReplyRule(id: string, input: RuleInput): Promise<Result> {
  if (!z.uuid().safeParse(id).success) return { error: "Bad rule id" };
  const parsed = ruleSchema.safeParse(input);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const bad = await checkPresets(parsed.data.candidates);
  if (bad) return { error: bad };
  await db
    .update(replyRules)
    .set({ ...parsed.data, updatedAt: new Date() })
    .where(eq(replyRules.id, id));
  revalidate();
  return {};
}

export async function setReplyRuleEnabled(id: string, enabled: boolean): Promise<Result> {
  const parsed = z.object({ id: z.uuid(), enabled: z.boolean() }).safeParse({ id, enabled });
  if (!parsed.success) return { error: firstError(parsed.error) };
  await db.update(replyRules).set({ enabled, updatedAt: new Date() }).where(eq(replyRules.id, id));
  revalidate();
  return {};
}

export async function deleteReplyRule(id: string): Promise<Result> {
  if (!z.uuid().safeParse(id).success) return { error: "Bad rule id" };
  await db.delete(replyRules).where(eq(replyRules.id, id));
  revalidate();
  return {};
}

/** Saves the given order as positions 10, 20, 30… (ids not listed keep theirs, after these). */
export async function reorderReplyRules(ids: string[]): Promise<Result> {
  const parsed = z.array(z.uuid()).max(500).safeParse(ids);
  if (!parsed.success) return { error: firstError(parsed.error) };
  const all = await db.select({ id: replyRules.id }).from(replyRules).orderBy(asc(replyRules.position));
  const order = [...parsed.data, ...all.map((r) => r.id).filter((id) => !parsed.data.includes(id))];
  if (order.length === 0) return {};
  // neon-http has no interactive transactions; a batch runs as one.
  const [first, ...rest] = order.map((id, i) =>
    db.update(replyRules).set({ position: (i + 1) * 10 }).where(eq(replyRules.id, id))
  );
  await db.batch([first, ...rest]);
  revalidate();
  return {};
}

export async function setMarketAutoReplyMode(marketKey: string, mode: string): Promise<Result> {
  const parsed = z.object({ marketKey: z.string().min(1), mode: z.enum(AUTO_REPLY_MODES) }).safeParse({ marketKey, mode });
  if (!parsed.success) return { error: firstError(parsed.error) };
  const updated = await db
    .update(markets)
    .set({ autoReplyMode: parsed.data.mode })
    .where(eq(markets.key, parsed.data.marketKey))
    .returning({ key: markets.key });
  if (updated.length === 0) return { error: "That market is gone." };
  revalidate();
  revalidatePath("/markets");
  return {};
}
