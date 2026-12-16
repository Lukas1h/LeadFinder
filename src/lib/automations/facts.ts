import type { FactDef } from "./spec";

/**
 * The relationship status values, copied literally from src/db/schema.ts
 * (AGENT_RELATIONSHIP_STATUSES). Kept as a literal instead of an import so
 * this registry stays pure and testable without drizzle/schema.
 */
const AGENT_RELATIONSHIP_STATUS_VALUES = [
  "cold",
  "warm",
  "interested",
  "worked_once",
  "regular",
  "declined",
  "ignored",
];

/**
 * Facts every automation can read on every candidate agent. The runtime
 * loader (baseFacts.ts) fills these in; sources add their own on top.
 */
export const BASE_FACTS: FactDef[] = [
  {
    name: "relationshipStatus",
    type: "string",
    description: "The agent's relationship status.",
    values: AGENT_RELATIONSHIP_STATUS_VALUES,
  },
  {
    name: "market",
    type: "string",
    description: "The automated thread's market key.",
  },
  {
    name: "daysSinceLastOutbound",
    type: "number",
    description: "Days since any outbound text, call or email on any line (null if never).",
  },
  {
    name: "daysSinceLastInbound",
    type: "number",
    description: "Days since the agent last texted in (null if never).",
  },
  {
    name: "everReplied",
    type: "boolean",
    description: "Whether the agent has ever replied.",
  },
  {
    name: "automatedSendsBefore",
    type: "number",
    description: "How many sends previous automation runs made to this agent.",
  },
  {
    name: "hasActiveListing",
    type: "boolean",
    description: "Whether the agent has an active listing.",
  },
  {
    name: "bigBrokerage",
    type: "boolean",
    description: "Whether the agent works at a big brokerage.",
  },
  {
    name: "newAgent",
    type: "boolean",
    description: "Whether the agent is new to the business.",
  },
  {
    name: "weekday",
    type: "number",
    description: "Day of the week (0–6, Sunday = 0) in the line's time zone.",
  },
];

/**
 * Merges the base facts with a source's facts into a lookup for validation
 * and the dashboard. Throws when a source tries to shadow a base fact name,
 * because conditions would silently read the wrong value otherwise.
 */
export function factDefsFor(sourceFacts: FactDef[]): Map<string, FactDef> {
  const out = new Map<string, FactDef>();
  for (const fact of BASE_FACTS) out.set(fact.name, fact);
  for (const fact of sourceFacts) {
    if (out.has(fact.name)) {
      throw new Error(`source fact "${fact.name}" reuses a base fact name`);
    }
    out.set(fact.name, fact);
  }
  return out;
}
