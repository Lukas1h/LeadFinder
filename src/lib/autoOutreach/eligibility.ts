/**
 * Can this agent still receive a cold first text? Lukas's rule: never text
 * someone he has already texted or contacted, from ANY number. The automated
 * lines make that rule load-bearing (a bot can't remember the conversation it
 * had from the 541, the 971 and the 916), so every possible trace of prior
 * contact is checked before a cold text is claimed.
 *
 * Email is the exception: nearly every agent got the cold-email run, and it
 * doesn't count against a text (the Leads page keeps emailed agents in its
 * cold sections, and `leadSection()` only sends texted/called agents to
 * "Texted before"). An outbound email — or a `last_contacted_at` stamped by
 * one — is therefore not a rejection here; any outbound text, call, in-person
 * or other interaction is.
 *
 * A rejection is not an error — it's the common case for most of the queue —
 * so the result is a discarded lead, not a thrown one.
 */

import { and, eq, inArray, lt, ne, not, or } from "drizzle-orm";
import { db } from "@/db";
import {
  agentInteractions,
  agents,
  imessageMessages,
  listings,
  imessageOutbox,
  messageSends,
  queuedMessages,
} from "@/db/schema";
import { isNotCellLine } from "@/lib/leadSections";
import { isLukasPhone } from "@/lib/lukasPhones";
import { normalizePhone } from "@/lib/normalize";
import { toE164 } from "@/lib/phoneLineType";
import { RETRYABLE_COLD_FAILURES, retryCutoff } from "./retry";

export type ColdEligibility = { ok: true } | { ok: false; reason: string };

interface AgentFacts {
  id: string;
  phone: string | null;
  relationshipStatus: string;
  phoneLineType: string | null;
}

/** Every formatting the same number can have on file: as given, canonical, E.164. */
function phoneForms(...phones: (string | null | undefined)[]): string[] {
  const forms = new Set<string>();
  for (const raw of phones) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    forms.add(trimmed);
    const normalized = normalizePhone(trimmed);
    if (normalized) forms.add(normalized);
    const e164 = toE164(trimmed);
    if (e164) forms.add(e164);
  }
  return [...forms];
}

/**
 * Everything that disqualifies one agent row, ignoring other rows on the same
 * phone (the caller walks those too). Returns the first reason, or null.
 */
async function agentProblems(facts: AgentFacts, forms: string[]): Promise<string | null> {
  if (facts.relationshipStatus !== "cold") {
    return `agent is ${facts.relationshipStatus}`;
  }
  if (isNotCellLine(facts.phoneLineType)) {
    return "phone is not a cell line";
  }
  if (forms.some((form) => isLukasPhone(form))) {
    return "phone is one of Lukas's own numbers";
  }

  const [outbound] = await db
    .select({ id: agentInteractions.id })
    .from(agentInteractions)
    .where(
      and(
        eq(agentInteractions.agentId, facts.id),
        eq(agentInteractions.direction, "outbound"),
        ne(agentInteractions.channel, "email")
      )
    )
    .limit(1);
  if (outbound) return "agent has an outbound interaction that isn't an email";

  const [send] = await db
    .select({ id: messageSends.id })
    .from(messageSends)
    .where(and(eq(messageSends.agentId, facts.id), ne(messageSends.channel, "email")))
    .limit(1);
  if (send) return "agent already has a recorded text send";

  // Older sends (before message_sends.agent_id existed) only reach the agent
  // through their listing's phone.
  const [listingSend] = await db
    .select({ id: messageSends.id })
    .from(messageSends)
    .innerJoin(listings, eq(listings.id, messageSends.listingId))
    .where(and(inArray(listings.agentPhone, forms), ne(messageSends.channel, "email")))
    .limit(1);
  if (listingSend) return "a past text went to this phone via a listing";

  const [outbox] = await db
    .select({ id: imessageOutbox.id })
    .from(imessageOutbox)
    .where(
      and(
        or(eq(imessageOutbox.agentId, facts.id), inArray(imessageOutbox.recipientPhone, forms)),
        // A transport failure that never reached them isn't contact; it comes
        // back once the line can send (see lib/autoOutreach/retry.ts).
        not(
          and(
            eq(imessageOutbox.status, "failed"),
            inArray(imessageOutbox.error, [...RETRYABLE_COLD_FAILURES]),
            lt(imessageOutbox.createdAt, retryCutoff())
          )!
        )
      )
    )
    .limit(1);
  if (outbox) return "agent or phone already has an outreach outbox row";

  const [message] = await db
    .select({ id: imessageMessages.id })
    .from(imessageMessages)
    .where(
      and(
        inArray(imessageMessages.handle, forms),
        // Undelivered outbound attempts are our own failed sends, not a
        // conversation; inbound and delivered rows still block.
        or(eq(imessageMessages.direction, "in"), eq(imessageMessages.error, 0))
      )
    )
    .limit(1);
  if (message) return "phone already appears in the iMessage history";

  const [queued] = await db
    .select({ id: queuedMessages.id })
    .from(queuedMessages)
    .where(and(eq(queuedMessages.agentId, facts.id), eq(queuedMessages.status, "queued")))
    .limit(1);
  if (queued) return "agent has a queued message";

  return null;
}

/**
 * True when this agent may get an automated cold text on `phoneE164`.
 *
 * Rejects: no agent / no phone, not cold, any outbound text/call/in-person/
 * other interaction, any SMS send, any imessage_outbox row by agent or phone
 * (any kind or status), any imessage_messages row by handle, any still-queued
 * queued_messages row, a non-cell line type, one of Lukas's own numbers, and
 * any OTHER agent row on the same normalized phone that fails the same checks
 * (team lines). A cold email, or `last_contacted_at` set by one, does not
 * disqualify: email doesn't count against a text.
 */
export async function coldEligibility(agentId: string, phoneE164: string): Promise<ColdEligibility> {
  const [agent] = await db
    .select({
      id: agents.id,
      phone: agents.phone,
      relationshipStatus: agents.relationshipStatus,
      phoneLineType: agents.phoneLineType,
    })
    .from(agents)
    .where(eq(agents.id, agentId));

  if (!agent) return { ok: false, reason: "agent not found" };
  if (!agent.phone) return { ok: false, reason: "agent has no phone" };

  const forms = phoneForms(phoneE164, agent.phone);

  const ownProblem = await agentProblems(agent, forms);
  if (ownProblem) return { ok: false, reason: ownProblem };

  // A team line is one number shared by more than one agent row. If anyone on
  // it has already been reached, a text to the number reaches them.
  const team = await db
    .select({
      id: agents.id,
      phone: agents.phone,
      relationshipStatus: agents.relationshipStatus,
      phoneLineType: agents.phoneLineType,
    })
    .from(agents)
    .where(and(inArray(agents.phone, forms), ne(agents.id, agent.id)));

  for (const other of team) {
    const problem = await agentProblems(other, forms);
    if (problem) return { ok: false, reason: `team line: ${problem}` };
  }

  return { ok: true };
}
