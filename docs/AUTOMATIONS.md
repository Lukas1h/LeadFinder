# Automations (graph engine) — design, 2026-12-16

One system for everything that texts agents on its own. Each **automation** is a
small graph: a **source** finds agents, **filter** nodes branch on facts,
**send** nodes send Lukas's templates, **wait** nodes pause. Graphs are JSON
specs (shown as YAML on the dashboard) stored per version in the DB; the nodes
themselves are TypeScript. Auto replies (`lib/autoReply`) and cold auto-send
(`lib/autoOutreach`) keep running as they are; they are ported into this
engine later (phase 2), with the same parity-in-shadow approach.

## Lukas's rules (non-negotiable)

1. **Templates only, deterministic.** A send node names `message_presets` by
   `system_key` (fallback: name). No AI writes or picks text in v1, and a spec
   has no way to carry free text or run code.
2. **Automated conversations only.** An automation only ever texts an agent
   whose first cold text was an automated one (`imessage_outbox.kind =
   'auto_cold'`, status `sent`), from that same line, to that same handle.
   Never the 541/971 manual cohorts.
3. **Any reply ends it.** An inbound text from the agent ends every active run
   for them (`replied`) and cancels their pending outbox rows. The
   conversation is Lukas's from then on (a still-cold agent's first reply can
   still be answered by the existing auto-reply flow, as before).
4. **Modes per automation:** `off | shadow | approve | live`. New automations
   start in `approve` (one tap per send). Only Lukas changes a mode — never an
   API, script or agent. The agent API can validate, simulate and save
   versions, nothing else.
5. **No contact without permission still holds for us builders:** never run
   anything that enrolls/sends against production while building. Simulate is
   read-only. Seeds are created with mode `off`.

## Data (src/db/schema.ts, pushed 2026-12-16)

- `automations` — key (slug), name, description, mode, current_version_id, last_enrolled_at.
- `automation_versions` — immutable spec per save (version n, note, created_by `lukas|agent|seed`).
- `automation_runs` — one agent's trip through one version: line_id + handle
  (the automated thread), dedupe_key (unique per automation; shadow runs store
  `shadow:` + key so turning a shadow automation on re-enrolls them), status,
  cursor (node parked on), scheduled_for, context (RunContext), pending
  (PendingSend), trace (TraceEntry[]), outbox_ids, reason, finished_at.
  Partial unique index: **one active run per agent** across all automations
  (`awaiting_approval | scheduled | waiting`). Insert conflicts = skip.
- `imessage_outbox.automation_run_id` — set on rows an automation queued.

## Spec format — `src/lib/automations/spec.ts` (the contract; read it)

```yaml
trigger: { source: cold_follow_up, everyMinutes: 60 }
limits: { maxEnrollPerDay: 15, quietDays: 21, once: agent, markets: [] }
start: is_showcase
nodes:
  is_showcase: { type: filter, when: { fact: showcase, op: truthy }, yes: send_showcase, no: send_soft }
  send_showcase: { type: send, messages: [{ template: "Cold follow-up: shot one near you" }, { template: "Cold pitch: showcase" }], feed: cold_showcase, next: done }
  send_soft: { type: send, messages: [{ template: "Cold follow-up: shot one near you" }, { template: "Cold pitch: soft" }], feed: cold_soft, next: done }
  done: { type: end }
```

Node types: `filter` (when → yes/no), `send` (1–3 templates sent as one job,
recorded on the last; `feed` = Follow Up feed key credited), `wait`
(days/hours), `set_status`, `handoff` (ends + flags Lukas), `end`.
Conditions: `{fact, op, value}` with ops eq/neq/in/nin/gt/gte/lt/lte/exists/
missing/truthy/falsy, combined with `all`/`any`/`not`. Graph must be a DAG,
everything reachable, ≥1 send (`parseSpec`).

## Modules — `src/lib/automations/`

| File | Owner | What |
|---|---|---|
| `spec.ts` | Claude | Types, zod, `parseSpec`, shared interfaces. Don't change shapes without asking. |
| `conditions.ts` | W-A | `evalCondition(c, facts): boolean`. Missing fact: every op false except `missing`/`neq`/`nin`/`falsy` (true). Numbers compare numerically; `in`/`nin` need an array value. |
| `facts.ts` | W-A | `BASE_FACTS: FactDef[]` (registry only, pure) — see Base facts. |
| `interpreter.ts` | W-A | `walk(spec, fromNode, facts, now): WalkResult` — evaluates `fromNode` itself and keeps going through filters and set_status until it reaches a send / wait / handoff / end. Wait `ms` = days*86400000 + hours*3600000. Max 100 steps (throw). Pure. |
| `scripts/automation-engine.test.mts` | W-A | Node `--test` style tests for conditions, walk, parseSpec (cycles, missing nodes, unreachable). |
| `sources/types.ts` → use `AutomationSource` from spec.ts | — | |
| `sources/index.ts` | W-B | `SOURCES: Record<string, AutomationSource>`, `getSource(key)`. |
| `sources/coldFollowUp.ts` | W-B | key `cold_follow_up`. Wraps `getColdFollowUpCandidates` (lib/coldFollowUp/triggers.ts). Facts: `trigger` (near_shoot/in_area/new_listing), `showcase` (bool), `shootMiles` (number), `hasPhotographer` (bool), `highEnd` (bool). renderExtras: whatever `renderColdTexts` feeds the renderer (distance, town, visitWhen, …) so the cold presets render identically. dedupeKey `agent:<id>`. |
| `sources/linkNudge.ts` | W-B | key `link_nudge`. The opened-no-reply / opened-bounced / unopened feeds' candidate logic (app/follow-up/feeds/opened.ts, unopened.ts, bounced.ts): refactor each feed to export its candidate query and keep the feed using it (no behaviour change). Facts: `opened` (bool), `engagement` ("bounced"/"engaged"/null), `daysSinceLink` (number). dedupeKey `link:<message_send id>`. |
| `sources/listingNews.ts` | W-B | key `listing_news`, params `kinds` (string[], default ["sold"]) and `withinDays` (default 14). The board's "news" reason (feeds/index.ts congrats tab): an agent's listing went under contract/pending/sold. Facts: `newsKind`, `newsShot` (he shot it), `daysSinceNews`. renderExtras: `newsKind`, `newsShot`, `isClient`, … exactly what the congrats card renders with. dedupeKey `listing:<id>:<kind>`. |
| `threads.ts` | W-B | `automatedThreadsFor(agentIds): Promise<Map<agentId, AutomatedThread>>` — earliest `auto_cold` outbox row with status `sent` per agent → line_id, recipient_phone, line's market_key. One query. |
| feeds exclusion | W-B | Manual Follow Up feeds (all of `app/follow-up/feeds/*` and the cold tabs) skip agents with an active automation run: one shared helper `agentsInActiveAutomation(): Promise<Set<string>>` in `lib/automations/active.ts`, applied where feeds already drop snoozed/passed agents. |
| `baseFacts.ts` | W-C | `loadBaseFacts(agentIds, threads): Promise<Map<agentId, Facts>>` — batched queries, see Base facts. |
| `render.ts` | W-C | `renderSend(node, run ctx, agent row, listing row): Promise<PendingSend | {error}>` via `loadAllFeedPresets` (falls back to lookup by name) + `renderFeedPreset` with `{ agent, listing, markets: await getMarkets(), ...renderExtras, market }`. Parts = every template's `messages` concatenated. presetId/variantId = last template's. |
| `guards.ts` | W-C | Send-time checks (below). `checkSend(run): Promise<{ok:true}|{ok:false, reason, retryAt?}>`. |
| `send.ts` | W-C | Queue the pending send: `sendThreadQuickAction(lineId, handle, presetId, { variantId, parts, automationRunId, followUpFeed })` — extend `lib/inboxActions.ts` with those two opts (stored on the outbox row; follow_up_feed must make ingest log exactly ONE outbound `agent_interactions` row with `follow_up_feed` = feed, and `message_sends` must be recorded once with preset/variant — verify by reading the code paths, write it down in your report). |
| `runtime.ts` | W-C | `enrollDue(now)`, `enrollAutomation(automation, now)`, `dispatchDueRuns(now, limit)`, `endRunsOnInbound(lineId, handle)`, `approveRun(id)`, `dismissRun(id)`, `expireStaleApprovals(now)` (72 h). |
| `simulate.ts` | W-C | `simulate(spec, opts: { now?, limit? }): Promise<SimulateResult>` — enrollment without writes: source → thread → dedupe/active/quiet checks (reported as skips) → facts → walk → render first send. Read-only, no Gemini, no pushes. |
| hooks | W-C | `/api/cron/imessage-lines` calls `enrollDue` + `expireStaleApprovals` + `dispatchDueRuns`; the bridge `next` poll calls `dispatchDueRuns` (like autoReply's dispatcher); inbox ingest (`lib/imessageInbox.ts`, where `cancelInterruptedReplyFlow` runs on inbound) calls `endRunsOnInbound`. Push kind `automation` ("3 follow-ups to approve", deep link `/automations?tab=approve`), added to the allowed kinds in `lib/push.ts`. |
| `validate.ts` | W-D | `validateSpecFull(input): Promise<{ok, spec?, issues: SpecIssue[]}>` — `parseSpec` + source exists + every fact is a BASE_FACT or the source's + every template exists, enabled, not archived, channel sms + trigger params match the source's ParamDefs. |
| `store.ts` | W-D | `listAutomations()`, `getAutomationByKey(key)`, `saveVersion(key, specInput, { note, createdBy })` (validates; bumps version; sets current), `setMode(key, mode)` (server action only), `createAutomation({key,name,description,spec,mode:"off"})`. |
| `yaml` | W-D | add the `yaml` npm package; `specToYaml(spec)`, `parseSpecText(text)` (YAML or JSON) in `lib/automations/text.ts`. |
| `app/automations/data.ts`, `actions.ts` | W-D | Data contract below; zod-validated server actions: `saveSpecAction(key, text, note)`, `setModeAction(key, mode)`, `simulateAction(key, text?)`, `approveRunAction(id)`, `dismissRunAction(id)`. |
| `app/api/automations/**` | W-D | For agents, `appApiAuth`-protected: `GET /api/automations`, `GET /api/automations/[key]` (spec + yaml), `POST /api/automations/[key]/validate`, `POST …/simulate`, `POST …/versions` (save). **No mode endpoint.** |
| scripts | W-D | `scripts/automation-seed.mts` (creates the three seeds below with mode `off`, createdBy `seed`, idempotent), `scripts/automation-simulate.mts <key> [spec.yaml]` (prints SimulateResult). |
| `app/automations/**` UI | Opus | `/automations` list + `/automations/[key]` (graph, YAML, simulate, approvals, runs, versions). Nav link after Messaging. |

## Base facts (every item; `facts.ts` registry, `baseFacts.ts` loader)

`relationshipStatus` (string: the agent enum), `market` (thread's market key),
`daysSinceLastOutbound` (any channel/any line; null if never),
`daysSinceLastInbound` (null if never), `everReplied` (bool),
`automatedSendsBefore` (number of `automation_runs` sends to this agent),
`hasActiveListing` (bool), `bigBrokerage` (bool; lib/bigBrokerages +
agentBrokerage), `newAgent` (bool), `weekday` (0–6 in the line's time zone).
Source facts are merged on top (a source may not reuse a base name).

## Runtime behaviour

**Enrollment** (`enrollAutomation`, every `trigger.everyMinutes`, only when
mode ≠ off): load source items → keep agents with an automated thread →
market filter → dedupe (`once: agent` → `agent:<id>`, else item.dedupeKey;
shadow prefix) → skip agents with an active run → skip if
`daysSinceLastOutbound < max(quietDays, 3)` → base facts + source facts →
`walk(spec, start)`. A walk that ends without reaching a send/wait/handoff
creates no row. Otherwise insert the run (conflict = skip) and park it:

- send + `shadow` → render, store pending, status `shadow`, finished.
- send + `approve` → render, status `awaiting_approval`; one batched push per enrollment pass.
- send + `live` → render, status `scheduled`, scheduled_for = now + 1–4 min
  random, staggered by the line's min/max gap for a batch, clamped into the
  line's send window (`send_days`, `send_start_minute`/`send_end_minute`,
  `time_zone`; reuse lib/autoReply/modes.ts window helpers; the cold-text
  break does not apply).
- wait → `waiting`, scheduled_for = now + ms (clamped into the window).
- handoff → `handed_off` + push. Status changes passed on the way are applied
  (not in shadow) with `setAgentRelationshipStatus`.

Render error → `failed` with the error as reason. Stop enrolling once
`maxEnrollPerDay` runs (any status, this automation, since local midnight)
exist.

**Dispatch** (`dispatchDueRuns`): due `scheduled` runs → `checkSend` → send →
trace `sent` → `walk(spec, send.next)` → park on the next stop as above (a
second send in approve mode waits for approval again). Due `waiting` runs →
`walk(spec, wait.next)`.

**Guards** (`checkSend`, all in code, a spec can't skip them): automation mode
still approve/live (approve requires the run was approved) · agent not
`declined` and not marked do-not-contact · no inbound since the run was
created · no outbound to the agent since the run was created other than this
run's own outbox rows (Lukas texted by hand → `cancelled: contacted since`) ·
no outbound from anywhere in the last 3 days except this run's own · line
exists, not paused, and now inside its send window (else `retryAt` = next
window start) · handle isn't one of Lukas's phones (`isLukasPhone`).

**Approve/dismiss:** approve → `scheduled` (now + 1–4 min, window-clamped),
sends exactly the stored pending parts. Dismiss → `dismissed`. Approvals
older than 72 h → `expired`.

**Inbound:** `endRunsOnInbound(lineId, handle)` → agent's active runs →
`replied`, pending outbox rows with their `automation_run_id` → cancelled.

## Seeds (`scripts/automation-seed.mts`, mode `off`)

Template names are `message_presets.system_key` values (FEED_TEMPLATE_NAMES).

1. **cold-follow-up** — "Cold follow-up": source `cold_follow_up`, limits
   `{maxEnrollPerDay: 15, quietDays: 21, once: agent}`. Branch on `trigger`
   (near_shoot / in_area / new_listing) then, for the shoot triggers, on
   `showcase`. Text 1 = "Cold follow-up: shot one near you" / "…: in the
   area" / "…: new listing"; pitch = "Cold pitch: showcase" (feed
   cold_showcase) when showcase, else "Cold pitch: soft" (feed cold_soft).
   Samples/video/turnaround pitches are dropped (0–5% reply, 2026-12-16 data).
2. **link-nudge** — "Portfolio link nudge": source `link_nudge`, limits
   `{maxEnrollPerDay: 10, quietDays: 3, once: item}`. engagement = bounced →
   "Feed: Opened, bounced" (feed opened_bounced); opened → "Feed: Opened, no
   reply" (opened_no_reply); else "Feed: Link not opened" (unopened).
3. **congrats** — "Congrats on a sale": source `listing_news` params
   `{kinds: ["sold"], withinDays: 14}`, limits `{maxEnrollPerDay: 10,
   quietDays: 14, once: item}`. relationshipStatus in
   [warm, interested, worked_once, regular] → "Feed: Congrats" (feed congrats);
   else end.

## Data contract for the UI (`app/automations/data.ts`)

```ts
export interface AutomationListItem {
  key: string; name: string; description: string | null; mode: AutomationMode;
  source: string | null; version: number | null;
  counts: { awaitingApproval: number; scheduled: number; waiting: number; sent7d: number; replied7d: number };
}
export interface RunRow {
  id: string; automationKey: string; automationName: string;
  agentId: string; agentName: string; marketKey: string | null; handle: string;
  status: AutomationRunStatus; cursor: string | null; label: string;
  scheduledFor: string | null; createdAt: string; finishedAt: string | null; reason: string | null;
  parts: string[] | null; feed: string | null; trace: TraceEntry[];
  inboxHref: string | null; // /inbox?line=…&h=…
}
export interface AutomationDetail {
  key: string; name: string; description: string | null; mode: AutomationMode;
  current: { id: string; version: number; createdAt: string; createdBy: string; note: string | null; spec: AutomationSpec; yaml: string } | null;
  versions: { id: string; version: number; createdAt: string; createdBy: string; note: string | null }[];
  source: { key: string; label: string; description: string; facts: FactDef[]; params: ParamDef[] } | null;
  baseFacts: FactDef[];
  approvals: RunRow[];   // awaiting_approval, oldest first
  recentRuns: RunRow[];  // last 100, newest first
}
// SimulateItem / SimulateResult: import from lib/automations/spec.ts

getAutomationsOverview(): Promise<{ automations: AutomationListItem[]; approvals: RunRow[] }>
getAutomationDetail(key: string): Promise<AutomationDetail | null>
```

Server actions return `{ error?: string }` plus data: `saveSpecAction →
{ error?, issues?: SpecIssue[], version?: number }`, `simulateAction →
{ error?, issues?, result?: SimulateResult }`.

---

# Phase 2 (2026-12-16): cold outreach + auto replies move onto the graph

The graph takes over the **decisions**; the tested runtimes keep doing the
work. `automations.kind` says which:

| kind | Graph decides | Runtime that executes (unchanged) | On/off switch (unchanged) |
|---|---|---|---|
| `follow_up` | everything | this engine (`runtime.ts`) | `automations.mode` |
| `cold_outreach` | per cold-queue lead: which template, or skip | `claimNextCold` (queue order, `coldEligibility`, pacing, outbox, `recordColdSent`) | `imessage_lines.auto_send` |
| `first_reply` | per first reply: which candidate template chains (or handoff / nothing) | `lib/autoReply` trigger → read → render → pick → modes → dispatch, `reply_runs`, inbox card | `markets.auto_reply_mode` |

`automations.engine_active` (cold_outreach / first_reply): false = legacy
logic (`pickRecommendedPreset` / `reply_rules` `gatherCandidates`) still
decides; true = the graph does. Flipped only after the equivalence checks
below pass 100%; flipping back is the revert. Both are single automations
covering every market (branch on the `market` fact if a market should differ).
`enrollDue` must ignore every kind but `follow_up`; these two rows keep
`mode = 'off'`.

## Spec additions (spec.ts — done)

- `templateRef` can be `{ fromFact: "<fact>" }`: the template name a fact
  holds (`resolveTemplateRef`). Empty → no template (cold: skip the lead).
- `send.feed` optional (required only for kind follow_up — validate.ts).
- `wait.minutes`; `waitMs(node)` is the one place a wait's length is computed.
- `choose` node (first_reply only): `candidates: [{label, next}]`; each `next`
  starts a chain of send / wait / set_status ending in `end`
  (`candidateChain(spec, next)`). `walk` stops at it: `{ kind: "choose", node, candidates }`.

## Kind rules (validate.ts)

- follow_up: as phase 1; no `choose`; every send has `feed`.
- cold_outreach: source `cold_queue`; only filter / send / end; every send
  has exactly one template; no `feed` needed.
- first_reply: source `first_reply`; filter / choose / handoff / end on the
  routing part; send / wait / set_status only inside choose chains (a send
  reachable without passing a choose is an error); each send exactly one
  template, text or email channel (email presets allowed here only).

## Facts

- `cold_queue` (W-E, `lib/automations/coldQueue.ts`): everything
  `pickRecommendedPreset` / `getMessageOptions` decide on, per queue entry —
  `entryKind` ("listing" | "new_agent"), `badge` (Photo/Video/Backup/Near
  shoot/New agent), `leadSection`, `nearShoot`, `knownAgent`,
  `officeTemplate` (name of the same-office preset that would be chosen for
  this lead's office, else null), `isComingSoon`, `sitting`, `score`,
  `price`, `ageDays`, `photoCount`, `market`, `bigBrokerage`.
- `first_reply` (W-F, `lib/automations/firstReply.ts`): the existing
  `ReplyFacts` (intent, market, lineId, coldPresetId, coldVariantId,
  bigBrokerage, hasActiveListing, newAgent, hasPortfolioLink, hasEmail,
  messageHasEmail, weekday, localMinute, replyMinutes) + `confidence`. The
  stop / hostile / silent-decline / low-confidence checks stay in code before
  the graph — they are safety, not routing.

## Workers

- **W-E cold** — `lib/automations/coldQueue.ts` (`coldQueueSource`,
  `coldQueueFacts(entry, …)`, `decideColdTemplate(spec, facts)` →
  `{ template: string } | { skip: string }`), integration in
  `lib/autoOutreach/pick.ts` behind `engine_active`, the seed spec
  `scripts/automation-seed-cold.mts [--print|--create]` mirroring today's
  choice exactly, and `scripts/automation-equivalence-cold.mts` (read-only:
  every entry in every market's cold queue → legacy option vs graph option;
  prints mismatches).
- **W-F replies** — `lib/automations/firstReply.ts` (`firstReplySource`,
  `engineCandidates(spec, facts)` → same shape as `gatherCandidates`),
  integration in `lib/autoReply/trigger.ts` behind `engine_active`,
  `scripts/automation-import-reply-rules.mts [--print|--create]` (reply_rules
  → spec, rule order kept), and `scripts/automation-equivalence-reply.test.mts`
  (exhaustive: legacy `gatherCandidates(rules, facts)` vs `engineCandidates`
  over every intent × market × boolean combination + edge minutes).
- **W-G platform** — interpreter (`choose`, `waitMs`, fromFact in
  describeNode), render.ts (fromFact via run facts, feed optional),
  runtime.ts (`enrollDue` only kind follow_up; handoff/choose stop types),
  validate.ts (kind rules), sources/index.ts registers `cold_queue` and
  `first_reply` (their `load` returns []), store/data/actions (kind,
  engineActive, `setEngineActiveAction(key, on)` Lukas-only, per-market
  legacy switch states for the UI, recent runs for these kinds from
  `imessage_outbox` auto_cold rows / `reply_runs`), API: `POST …/versions`
  refuses (403) cold_outreach / first_reply automations whose engine is
  active.
- **Opus UI** — kind-aware detail page.
