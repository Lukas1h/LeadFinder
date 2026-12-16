---
name: delegate-opencode
description: Hand bounded coding/research/scraping work to OpenCode Go subagents (DeepSeek V4.1 Flash, via Paseo) instead of doing it all yourself. Use whenever a task has parallelizable or mechanical parts — multi-file edits to a clear spec, writing a script, per-item lookups/scraping, running tests and summarizing, first drafts — so Claude usage is spent on planning and review, not grunt work.
---

# Delegating to OpenCode Go subagents (via Paseo)

Lukas pays for Claude usage; his OpenCode Go plan is already paid for. **You are the
orchestrator**: split the work, write precise task specs, launch cheap workers, then
verify their output yourself. Default to delegating anything bounded and checkable.

## What to delegate vs keep

Delegate: mechanical edits across files to a spec, new scripts/components from a clear
spec, per-item research or scraping, test/lint runs + summaries, codebase lookups,
boilerplate, first drafts you will review.

Keep for yourself: architecture and API design, DB schema/migrations (`db:push`),
anything that sends email/SMS or writes to the production DB, final review, commits,
pushes and deploys.

## How to launch

**Model (Lukas, 2026-11-30; 1214 since 2026-12-16):** DeepSeek V4.1 Flash 1214 on the paid **OpenCode Go**
provider via Paseo — `provider: "opencode/opencode-go/deepseek-v4.1-flash"`, thinking
`high` (or `max` for hard tasks). Not the `-free` model, not the `opencode/` Zen one, not
Big Pickle, not Space Bunny. **Always launch through Paseo's `create_agent`** when Paseo
tools exist; `scripts/delegate.sh` is only for cloud containers without them. **UI layout and
styling never goes to a free model** — give it to an Opus 5.5 subagent on low effort (Agent
tool, `model: "opus"`, `effort: "low"`); free models may only do UI wiring (props, data,
actions). The table below is the older 2026-09 benchmark, kept for reference.

| Model | Avg time | Notes |
|---|---|---|
| `opencode/big-pickle` | ~37s | **Don't use** (Lukas, 2026-10-16). Was the default; free since Oct 2025 (believed GLM-4.6), so least likely to vanish. 200K context. May log prompts. |
| `opencode/ling-3.0-flash-fin-free` | ~29s | Fastest and consistent. Use when speed matters. 262K context. |
| `opencode/space-bunny-free` | ~42s | **Default.** Strong, 1M context, multimodal (screenshots), zero data retention. **Free-week promo from 2026-09-23** — expect it to disappear. |
| `opencode/mimo-v2.6-flash-free` | ~50s | Fine but variable. |
| `opencode/longcat-2.5-preview-free` / `nemotron-3-ultra-free` | ~65s | Slower; 1M context for huge inputs. |
| `opencode/nemotron-3.5-lightning-free` | 44s–6 min | Stalls for minutes on some runs. Avoid. |
| `opencode/muse-spark-1.3-contributor-free` | ~20s | Once tried to read `/`, got blocked and quit with nothing done. Avoid. |

Use Space Bunny when the worker needs to look at images or hold a huge context, and
avoid sending contact data (names/emails/phones) to Big Pickle when a zero-retention
model will do. Re-check `opencode models` now and then — the free lineup rotates.

Any free model can occasionally hang with no output (Big Pickle once sat 7+ min on a
one-word reply, then answered in 7s on retry). `scripts/delegate.sh` times out after 20
min (`-t` to change); on a timeout or a stuck Paseo agent, retry on the next model in
the table rather than waiting.

**A. Paseo available** (tools named `mcp__paseo__*` exist — Lukas's machine / Paseo app):
`mcp__paseo__create_agent` with
`provider: "opencode/opencode-go/deepseek-v4.1-flash"`,
`settings: { modeId: "build", thinkingOptionId: "high", features: { auto_accept: true } }` (DeepSeek flash has only `low`/`high`/`max` — `medium` errors at once).
You get a notification when it finishes — don't poll.

**B. No Paseo** (Claude Code cloud/web, plain terminal): the CLI works anywhere and
installs OpenCode on first use, no login needed:
```bash
scripts/delegate.sh "task prompt"                          # blocking, prints the reply
scripts/delegate.sh -d ../wt-feature-x "task prompt" > /tmp/w1.log 2>&1 &   # parallel
```
Run parallel workers as background Bash commands and read their logs when they exit.

## Writing the task (weak models need this)

- One worker = one clearly bounded scope. **Give parallel workers disjoint files**, or
  a separate git worktree each (`git worktree add ../wt-<name> -b <branch>`); you merge.
- Say exactly which files to touch, what "done" means, and how to check it
  (`npm run lint`, `npx tsc --noEmit`, a script to run).
- Put shared rules in a file the workers read (e.g. `WORKER.md`) instead of repeating
  them, and put everything in the initial prompt. **Don't message a running OpenCode
  agent**: the message is received, but it cuts the current turn short and the worker
  stops partway (tested 2026-09-27: applied the new instruction, then quit after 1 of 9
  files). Wait for it to finish, then send the follow-up; the session keeps working.
- Free models often end a turn early ("Continuing with the next file." and stop). For
  multi-item work, list the items explicitly, have them write results to a file as they
  go, and re-prompt "continue" until the file is complete.
- Have workers write results to files incrementally, not only in the final reply.
- Always state the hard limits: no commits/pushes, no DB writes, no emails/SMS, and **no
  LeadFinder MCP tools** (the local OpenCode config has the LeadFinder MCP, which includes
  send-email tools).

## Verify everything

Cheap models are fast but sloppy. Review diffs yourself, run lint/typecheck/tests, and
re-check any data they return with a deterministic script (see `scripts/lux/verify.mjs`
for the pattern). Prefer turning a repeated worker task into a script once you see the
pattern — scripts out-produced the LLM swarm several-fold in past runs.

## Limits learned the hard way

- If every Paseo OpenCode agent comes back empty (no reply, 0 tokens, OpenCode logs
  `MessageAbortedError` ~0.1s in; `~/.paseo/daemon.log` shows "OpenCode event stream
  ... first-record watchdog expired"), the Paseo daemon is wedged — typically after an
  OpenCode crash. Restart it yourself with `paseo daemon restart` (Lukas has
  pre-approved this). It will likely end your own Paseo session, so save your state
  and tell him first; use `scripts/delegate.sh` if you can't restart.

- Locally, all OpenCode sessions share one `opencode serve` process; ~25 concurrent
  sessions ran this 4-core/7.8 GB box out of memory and killed every worker. Stay at
  **≤ 8–10 concurrent**; archive finished Paseo agents.
- Many workers share one IP: search engines (DuckDuckGo, Brave, Bing, Exa's free tier)
  rate-limit within minutes. Pre-run searches centrally and cache them.
- Two workers given overlapping scope will duplicate the same hard work (e.g. both
  reverse-engineering one site) — split by distinct target up front.
