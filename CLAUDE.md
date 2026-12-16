@AGENTS.md

# Read docs/AGENT-GUIDE.md first

How the app's data fits together (leads, agents, messages, bookings, schedule,
follow-ups, funnel, finances) and how to query or change it without MCP. Any
commit that adds or changes a feature, table, status or rule updates that
guide in the same commit.

# Act as the orchestrator: delegate to subagents by default

Claude usage costs Lukas money; his OpenCode Go plan is already paid for. You plan, split the work,
write precise task specs, and hand bounded, checkable pieces (multi-file edits to a spec,
new scripts, per-item research or scraping, test runs) to subagents — several in parallel
when the pieces are independent. Keep architecture, DB schema changes, anything that sends
messages or writes production data, final review, and commits/deploys for yourself.

Which worker (Lukas, 2026-11-30; model 1214 since 2026-12-16):

- **Always a Paseo agent** (`mcp__paseo__create_agent`) — not the Agent tool, not
  `scripts/delegate.sh` (that's only for cloud containers with no Paseo tools).
- **Logic, wiring, scripts, research:** DeepSeek V4.1 Flash 1214 on the **OpenCode Go**
  provider, which Lukas pays for — `provider: "opencode/opencode-go/deepseek-v4.1-flash"`,
  `thinkingOptionId: "high"` (or `"max"` for harder tasks). **Not** the `-free` model or
  the plain `opencode/` (Zen) one. Run a couple in parallel on disjoint files.
  Don't use Big Pickle or Space Bunny.
- **UI layout and styling:** the free models are bad at it. Any real UI — page/component
  layout, Tailwind styling, visual design — goes to an **Opus 5.5 subagent on low effort**
  (Agent tool, `model: "opus"`, `effort: "low"`). The free models may still do UI
  *wiring* (props, data plumbing, server actions, hooking a button to an action), not
  layout or styles.
- **iOS (`ios/`)** follows the same split: workers may write Swift models, state,
  stores and networking; the SwiftUI views' layout and styling are Opus 5.5 at minimum.

How: the `delegate-opencode` skill (`.claude/skills/delegate-opencode/SKILL.md`) — Paseo's
`create_agent` whenever Paseo tools are available (always on Lukas's machine); only
without them, `scripts/delegate.sh "<task>"` in cloud containers. Verify every worker's output before relying on it.

# NEVER contact a real estate agent without express permission

Lukas's app talks to real people: every email, SMS, or other outreach reaches a real
agent and is his reputation. Never send, schedule, or trigger one — via the app, the
LeadFinder MCP (`send_agent_email`, `send_bulk_agent_emails`, …), scripts, or a worker
— unless Lukas has explicitly asked for that specific send in this session. Before
sending, double-check the recipients, the content, and `check_contact_history` (no
repeat or cold outreach to someone he already works with), and confirm with him. A
general "ship it" or "go ahead" on a feature is not permission to contact anyone.
Delegated workers must never have this ability (see the delegate-opencode skill).

# Shipping: straight to prod, no asking

When Lukas asks for a feature or fix, finish it and ship it — don't stop to ask, and
don't leave it on a branch or in a PR.

1. **Work on `main`.** No feature branches or PRs unless he asks for one.
2. **Schema changed?** Run `npm run db:push` yourself (drizzle-kit against the Neon DB
   in `.env.local`) — that's pre-approved. Be smart about what it wants to do: if it
   reports *data-loss statements* (dropping columns/tables), don't accept them blind.
   Usually `src/db/schema.ts` is just missing columns the live DB has (from work merged
   elsewhere or not yet merged) — find where they came from (`git log --all -S`) and add
   them back to the schema so the push becomes a no-op for them. Only drop real data if
   it's clearly meant to go.
3. **Build-check before pushing:** `npx next build`. Vercel runs `next build`, which
   type-checks `scripts/` too, so a committed file that imports an uncommitted one
   fails in prod while passing locally (this broke a deploy once — `scripts/lib/csv.mjs`).
   Locally the working tree has lots of untracked scripts, so check from a clean tree:
   `git worktree add --detach /tmp/lf-build HEAD`, copy `.env.local` in, `npm ci`,
   `npx next build`, then `git worktree remove --force /tmp/lf-build`. (Turbopack
   rejects a symlinked `node_modules`, so a real install is needed.)
4. **Commit only the files you changed** — the tree often has unrelated uncommitted
   work of Lukas's. Never `git add -A`. No git identity is configured on his machine;
   commit with `git -c user.name="Lukas Hahn" -c user.email="lukas1h07@gmail.com" commit`.
5. **`git push origin main`.** That is the deploy: Vercel (project `lead-finder`,
   ids in `.vercel/project.json`) auto-deploys production from `main`. Don't run
   `vercel deploy` or `vercel --prod`. If the push is rejected as non-fast-forward,
   `git fetch` and rebase onto `origin/main` (stash his uncommitted work first); never
   force-push.
6. **Verify the deploy went Ready:** `vercel ls lead-finder` a minute or two after
   pushing; `vercel inspect --logs <deployment-url>` shows why one failed. Fix and
   re-push until it's Ready. Production is https://gallery.lukashahn.art (pages 307 to
   a login, so you can't check the UI with curl).

## Tools

- `gh` and `vercel` are installed and logged in on Lukas's machine, reachable via
  `~/.opencode/bin` (symlinks) since agent shells don't read `~/.bashrc`. Git pushes
  over HTTPS authenticate through `gh` (global credential helper).
- In Claude Code cloud sessions, `.claude/hooks/session-start.sh` runs `npm install`
  and `vercel env pull .env.local`.
- The Next.js here is 16 with Turbopack and Cache Components — see `AGENTS.md`.
