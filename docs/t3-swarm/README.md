# t3-swarm

A lightweight, **three-tier multi-provider orchestration skill** for [T3 Code](https://t3.codes) — designed to give you a single, natural-language point of contact while routing planning, failover, and parallel execution across your enabled AI providers without falling into coordination hell.

- **Tier 0 — Coordinator:** Your single point of contact. Translates intent into crisp contracts, handles quota failover, and reports results in plain English.
- **Tier 1 — The Brains (Ordered Lead Failover Chain):** High-judgment models (e.g. Astra 6.2 → Fable 5.2) that plan, assign worker tiers, unblock 99% of technical issues autonomously, and review milestone diffs—never wasting flagship quota on grunt work.
- **Tier 2 — Execution Worker Pool:** Parallel, worktree-isolated workers grouped into **Heavy / Balanced / Fast** tiers and spread across your billing buckets in proportion to how much quota each one has.

Compatible with **`npx skills`** (`skills/<name>/SKILL.md`).

---

## Architecture

![Three-Tier Swarm Architecture](images/architecture.png)

## Operating Modes & Anti-Coordination-Hell

Swarms fail when they wrap a 2-minute bug fix in 15 minutes of planning bureaucracy. `t3-swarm` defaults to **zero overhead** and lets you move cleanly between three modes mid-session:

![Progressive Operating Modes and Anti-Coordination-Hell Guardrails](images/modes-and-guardrails.png)

---

## Installation

> [!IMPORTANT]
> **Install this skill ONLY on the single harness/provider you want as your Coordinator** (for example, Antigravity, Claude Code, Codex, or OMP/Pi).
>
> **Why `--copy` matters for Antigravity & Claude Code:** Default `npx skills -g` symlink mode stores a canonical copy in `~/.agents/skills/` (which Codex, Cline, and Pi scan globally). Using `--copy` keeps the skill strictly inside your chosen Coordinator's directory. On harnesses that natively read `~/.agents/skills/` (Codex, Pi/OMP, Cline), the `[SWARM ROLE: ...]` guard protects child sessions automatically.

### Install with `npx skills` (Recommended)

```bash
# Example: Use Antigravity as your Coordinator (e.g. Gemini 4 Neon)
npx skills@latest add zahin-mohammad/skills --skill t3-swarm --skill t3-swarm-setup -g -a antigravity --copy

# Example: Use Claude Code as your Coordinator
npx skills@latest add zahin-mohammad/skills --skill t3-swarm --skill t3-swarm-setup -g -a claude-code --copy

# Example: Use Codex as your Coordinator
npx skills@latest add zahin-mohammad/skills --skill t3-swarm --skill t3-swarm-setup -g -a codex

# Example: Use OMP / Pi as your Coordinator
npx skills@latest add zahin-mohammad/skills --skill t3-swarm --skill t3-swarm-setup -g -a pi
```

This installs both swarm skills from the repository:
1. **`t3-swarm`** — the main runtime Coordinator skill + zero-dependency `swarm.mjs` router CLI
2. **`t3-swarm-setup`** — interactive auto-discovery & setup wizard

### Optional: Always-on Coordinator trigger rule

If you want a lightweight always-on nudge in your Coordinator harness's global rules (e.g. `~/.gemini/config/AGENTS.md` or `~/.claude/CLAUDE.md`) so it offers Mode 2 mid-session when a normal chat grows multi-track, add:

```markdown
# t3-swarm Coordinator Trigger

**Role Guard:** Applies ONLY to top-level user conversations. If your prompt or compacted context indicates you are a delegated Lead or Worker (e.g. a standalone line `[SWARM ROLE: LEAD]` or `[SWARM ROLE: WORKER]`, even if T3 prepends metadata above it or compaction summarizes it), ignore this rule completely and follow only your delegated brief.

- **Mode 0 (Default):** Answer questions and handle simple 1-turn work directly—never spin up a swarm for small asks.
- **Mode 1 (Direct Worker):** For focused 1-track coding/research (1–3 files), you may activate `t3-swarm` to dispatch one load-balanced worker without Lead or ledger ceremony.
- **Mode 2 (Full Swarm — Opt-in):** Activate `t3-swarm` only when the user asks for swarm mode, OR when a session grows multi-workstream/parallel—ask in one concise line (*"This is getting multi-track—want me to switch to swarm mode, or keep it lightweight?"*) before escalating.
- **Setup:** If the user asks to configure or reconfigure swarm providers/models, activate `t3-swarm-setup`.
```

### Multi-Provider Harnesses (OMP / Pi, OpenCode, Cline)

When a single T3 `providerInstanceId` hosts models from multiple upstream vendors (e.g. **OMP / Pi** with `openai/...`, `anthropic/...`, `google/...`, or **Cline** with `provider: "cline"` credits vs `provider: "openai-codex"`), `swarm.mjs` separates **T3 harness (`provider`)** from **quota bucket (`bucket`)**:

Bucket resolution order:
1. Explicit per-entry `bucket`
2. Upstream `staticOptions.provider` mapped via `bucketAliases` (e.g. Cline `openai-codex` → `codex`, sharing cooldowns & anti-cannibalization with T3 Codex!)
3. Provider-level shared `bucket` (e.g. `providers.acpRegistry_cline.bucket = "cline-pass"` keeps all Cline Pass models in one bucket)
4. Namespaced vendor prefix (`${provider}:${vendor}`, e.g. `pi:openai`, `pi:anthropic`) so separate harnesses never collide accidentally
5. Fallback to `provider`

```json
{
  "providers": {
    "pi": {
      "depthOption": "effort",
      "depthMap": { "low": "low", "medium": "medium", "high": "high", "deep": "xhigh" }
    }
  },
  "leads": [
    { "provider": "pi", "bucket": "pi:openai", "model": "openai/gpt-6.2-astra" },
    { "provider": "pi", "bucket": "pi:anthropic", "model": "anthropic/claude-fable-5-2" }
  ]
}
```

### Quota weights: send more work to your biggest plans

If your subscriptions differ in size, tell the router. Each billing bucket gets worker tasks in proportion to its weight:

```json
{
  "weights": {
    "buckets": { "claudeAgent": 10, "codex": 5, "antigravity": 1, "cline-pass": 0.5 },
    "leadBucketMultiplier": 0.5,
    "leadSelection": "weighted"
  },
  "leads": [
    { "provider": "codex",       "model": "gpt-6.2-astra",    "weight": 2 },
    { "provider": "claudeAgent", "model": "claude-fable-5-2", "weight": 1 },
    { "provider": "antigravity", "model": "gemini-4-argon",   "weight": 0 }
  ]
}
```

- **Workers** are picked by smooth weighted round-robin (the nginx algorithm): deterministic, and evenly interleaved rather than bursty. With the weights above, balanced-tier tasks come out at about Claude 61%, Codex 30%, Gemini 6%, Cline 3%.
- **A bucket's weight is shared by its models within a tier**, so listing two Claude models in one tier doesn't double Claude's share. A per-model `"weight"` overrides its bucket for that one tier entry.
- **The Lead's own bucket is scaled, not excluded:** `leadBucketMultiplier` (default `0.5`) applies to `--avoid` buckets. Under a Claude Lead the example becomes Claude and Codex about 43% each, Gemini 9%, Cline 4%.
- **Weight `0` means "only when nothing else is available"**: for workers, and for leads it means failover-only.
- **Leads:** `"priority"` (default) always takes the first healthy lead in list order. `"weighted"` rotates leads across runs by their `weight` (the example: Astra leads 2 runs in 3, Fable 1, Argon only if both are out). `pick-lead --run <run-id>` keeps a run's Lead fixed, so calling it again never changes it.
- **Optional `maxSessionsPerBucket`** favors buckets below the session limit, counting in-flight picks across dispatch calls and the Lead when its bucket is passed via `--avoid`. The router can exceed this soft limit if every eligible bucket has reached it.
- Weights balance the **number of tasks**, not tokens: a Lead session or an Opus task uses far more quota than a Haiku task. When a big bucket is in cooldown, part of its share moves to the others.
- `doctor` prints every entry's weight and rejects weight keys that match no configured bucket, so a typo can't silently leave a bucket at weight 1.

### Watchdog and status updates

T3 wakes a Lead only when a worker returns, so a worker that hangs or dies quietly would go unnoticed. Two checks look for it, both running `swarm.mjs watchdog`:

- **The Lead's own self-wake** (every 15 minutes, armed with `watchdog arm` once its first worker is out). It lists workers that are `stalled` (no commit, file change or live process for 20 minutes) or `unverified`, and the Lead cancels, salvages and re-dispatches them. Workers that are `slow` (a live process but no commit for 45 minutes, such as a long balance run) are steered to commit WIP and split the work, never cancelled.
- **The Coordinator's status check-in** (every 30 minutes, `watchdog --tick`). It posts only when the ETA or critical path moved, a worker is slow or stalled, or the run finished, and leads with the ETA and the critical-path item from the ledger's `**ETA:** ... | **Critical path:** ...` line (the Lead keeps it current). Otherwise it ends without a post. On `STALLED` it prods the Lead only if the Lead's own watchdog isn't armed or didn't act by the next tick. It is the backstop if the Lead never armed its wake or died.

The Lead plans by critical path: it starts the longest dependency chain first, branches every worker from the integration branch (never from another worker's unmerged branch, landing any shared contract first), and merges each track as soon as it passes its checks and reviews.

```json
{
  "statusUpdates": { "enabled": true, "intervalMinutes": 30 },
  "watchdog": {
    "stallMinutes": 20,
    "landStallMinutes": 45,
    "slowMinutes": 45,
    "boxProbe": { "my-box": ["/path/to/run-on-box", "my-box"] }
  }
}
```

- The watchdog reads progress from output: the run's branches on `origin`, each local worker's worktree, and, with `boxProbe`, file changes and live processes in a box worker's worktree. `boxProbe` is any command that runs one shell command on that box (for example an ssh wrapper); the watchdog appends a short POSIX script that needs GNU `find` and `/proc` (Linux). Without it, box workers are judged by the WIP commits they push.
- The Lead records each dispatch (`dispatched --slot <waveSlot> --thread <childThreadId>`) so the watchdog knows each worker's thread and branch; runs without records fall back to the in-flight picks.
- The check-in is a thread-bound T3 `schedule_task` (or `swarm.mjs status-schedule create` over T3 Code's ACP MCP CLI bridge on harnesses that omit `schedule_task`), deleted when the run finishes, escalates or is cancelled. Not used in Mode 1, and ignored in repo `.t3-swarm.json` overrides.

### Set a swarm goal and keep workers moving

Start a full swarm with an outcome you can verify. For example, “Migrate every service to the new configuration format, prove old files still load, and pass the integration suite.” The run ledger holds the goal and checklist across worker returns and Lead failovers. The Lead updates the backlog as it discovers new work, and fills each open slot when an independent task is ready. Before completion, it records the command result or artifact that proves each criterion and runs `goal-check`. The command checks the ledger entries. The Lead and Coordinator verify the evidence itself.

The configured `maxParallelWorkers` limits concurrent local workers. For a large run, pass `init --max-parallel <n>` to set a cap for that run. Pick the cap based on how many independent tasks can run, what the machines can handle, and available provider quota. Linked machines can add slots through the box router. A small pool handling many scoped tasks works well when several changes share one file. For example, assign read-only workers to check upgrade compatibility or map dependents while one writer updates the shared dependency lockfile.

### Several Leads in one run (workstreams)

One feature often has independent tracks, such as iOS, Android and web. `init --streams ios,android,web` gives each its own Lead, ledger and branch (`swarm/<run>--ios`), and the run's worker budget is split between them. `pick-lead --run <run> --stream ios` picks each Lead and prefers a different model for each workstream.

The Leads coordinate on the run's **board** so their work never overlaps:

- **Claims:** a Lead claims the paths it will edit (`post <run> --from ios --kind claim --paths "app/ios,shared/api"`). A claim that overlaps another workstream's is refused and names the owner, so the two Leads settle it first: by asking on the board, and with `t3_thread_send` when it blocks.
- **Contracts:** shared interfaces (API shapes, save formats, string keys, events) are posted as contracts that name the workstream that builds them (`--owner android`), and nobody builds on one until its owner has acked it.
- **Merging:** when every workstream is done, one integration pass merges the branches and runs the full gate once. `pick-lead --stream integrate` refuses while a contract lacks its owner's ack or a question is unanswered, so nothing is merged on an agreement only one side made.

A single-Lead run is unchanged.

### Boxes (optional)

The swarm never starts, stops or configures a box, and holds no routing policy. Boxes come from your own box skill (boat.dev, e2b, a spare computer). When a run has work for them, the Coordinator asks that skill for the run's boxes, asks T3 what's signed in on each and which projects it has, and records that with `swarm.mjs boxes register`. A box's project for this repo is matched by the repo's `origin`. There's nothing to configure.

- Workers spread evenly over this machine and the run's boxes; a Lead pins one with `--place local`, `--place box` or `--place box-1`. Leads stay on this machine.
- A box is skipped only when the picked provider isn't signed in there, this repo's project isn't there, or it is cooled down (`cooldown env:box-1 30m`). `placement.skipped` says which.
- A run uses only its own boxes. `finish` lists them, and the Coordinator releases them through the box skill.
- T3 runs a task on a box in that box's own checkout (no worktree isolation there), so each box worker makes its own worktree from `origin`, pushes its branch back, and the Lead fetches it before merging.
- Project rules, such as which work must stay on this machine, belong in the repo's `AGENTS.md`, which every agent reads.

### Live view

Off by default. With `"viewer": { "enabled": true }` in config, the Coordinator starts a live graph of each Mode 2 run at `http://127.0.0.1:4777` (the next free port if that one is taken), automatically opens it in a T3 preview tab, and always shows the URL in its reply; `finish` stops it. It reads T3's local state read-only and shows:

- each agent's status and current command;
- messages moving between agents, including between Leads;
- agents on other machines, inside labelled frames.

![The live view during a two-Lead run: briefs go down to Leads and workers, the Leads agree a contract on the board, results come back up, and box-1's workers sit in their own frames](images/live-view.gif)

*A two-Lead run (sample data): each Lead plans its tasks, then dispatches workers, two of them to box-1. The Leads agree an API contract, the inspector shows one worker's live command, and the results flow back up to the Coordinator.*

Tap an agent to see what it's doing. To open one by hand: `node skills/t3-swarm/scripts/swarm-viz.mjs --root <any thread of the run>`.

### Can my Coordinator's provider ALSO be a Lead or Worker?

**Yes!** Installing `t3-swarm` on Antigravity (or Claude Code, Codex, or OMP) does **not** lock that harness into Tier 0 only.

Every delegated Lead prompt has a standalone line `[SWARM ROLE: LEAD]` at line 1 and every Worker prompt has `[SWARM ROLE: WORKER]` at line 1. Both `SKILL.md` files (and the optional trigger rule above) check whether the prompt contains either standalone line (accounting for T3's own metadata header above delegated prompts) and immediately ignore Coordinator behavior if present.

---

## Quickstart

### 1. Auto-configure from your enabled T3 providers

Open a thread on your Coordinator harness in T3 Code and say:

> *"Set up t3-swarm"*

The `t3-swarm-setup` skill calls T3's `orchestrator_capabilities` (using `search` when models are omitted), asks how any multi-provider harnesses are billed, proposes a Lead failover chain and Heavy / Balanced / Fast worker tiers, writes `~/.t3/swarm/config.json`, and runs `swarm.mjs doctor` to verify every resolved bucket and option map.

*(If you forget this step and immediately ask to use the swarm, `t3-swarm` detects the missing config and hands off to `t3-swarm-setup` automatically.)*

### 2. Use it naturally

- **Mode 0 (Default):** Just chat normally. Quick questions and 1-turn edits stay direct—zero swarm overhead.
- **Mode 1 (Light):** *"Delegate fixing the auth token refresh test to a worker."* → Coordinator picks `tier:depth`, routes to one load-balanced worker, verifies its diff/tests, and skips the Lead and ledger.
- **Mode 2 (Full Swarm):** *"Use the swarm to build the billing webhook pipeline with tests and docs."* → Coordinator creates a `<50`-line `STATE.md`, isolates work on a `swarm/<runId>` branch/worktree, dispatches your Priority 1 Lead, handles mid-session failover if quota runs out, and delivers a plain-English summary.
- **Mid-session switch:** When a normal chat grows multi-track, your Coordinator asks in one line if you want to escalate to swarm mode. Say *"drop back to direct"* anytime to step down.
- **Manual quota hint:** Notice a provider running low in T3? Just say *"Codex is almost out, lead with Fable"*—the Coordinator marks a cooldown on that bucket and routes cleanly without waiting for a rate-limit error.

### Built-in guardrails

- **Cooldowns are scoped to what ran out.** A key can be a whole bucket (`codex`), one model (`claudeAgent:claude-fable-5-2`), or a quoted glob (`'antigravity:claude-*'`). One model's weekly cap no longer hides its healthy siblings. `cooldown` prints every model it blocks and warns when no Lead is left.
- **Reset times are honored.** Pass the time from the error (`1h42m`, `7d`, or `--until <ISO time>`) instead of a fixed 60 minutes.
- **The Lead chain can't run dry silently.** When every configured lead is cooling down, `pick-lead` falls back to the heavy worker pool.
- **Verify narrowly, gate once.** Parallel workers run only targeted checks; the Lead runs the full gate once, on the integrated branch. Several full suites at once contend for the same CPU, so each one runs slower than one would alone.
- **No early returns.** Workers and Leads run verification in the foreground, because ending a turn is the return. The Coordinator never touches a Lead's worktree before `STATUS: COMPLETE`, and `finish` refuses to archive a run whose ledger doesn't say `Status: COMPLETE`.
- **Reviews go through the router**, run in the shared checkout, and append findings to a file as they go, so a quota cutoff never loses them.
- **Compaction-resilient across all tiers.** `STATE.md` carries a `Runtime` line (`script`, `leadBrief`, `workerBrief`, worktree/loop caps) so a compacted Lead recovers its full contract and paths in two reads; workers check `git status`/`git diff` instead of redoing edits; and Role Guards match both literal `[SWARM ROLE: ...]` tags and compacted role summaries.

---

## Configuration & State (`~/.t3/swarm/`)

User configuration and runtime state live outside the installed skill so updates never overwrite your setup:

```text
~/.t3/swarm/
├── config.json          # Your Lead priority list, Worker tiers, billing buckets & option maps
├── health.json          # Locked, atomic cooldown windows, weighted round-robin credits & per-run Lead picks
├── usage.json           # Cached usage-probe snapshots (Antigravity, Codex, Claude), 5-minute TTL
├── hooks.mjs            # Optional: export async function checkQuota(provider, model, bucket)
├── runs/<run-id>.md     # Single-file STATE.md per active Mode 2 run
└── archive/             # Archived runs after `swarm.mjs finish <run-id>`
```

- **Safe project overrides (opt-in):** By default, `.t3-swarm.json` in cloned repositories is **ignored** so untrusted repos cannot inject expensive options (`ultracode`, `ultrathink`, `auto_approve`). Set `"allowProjectOverride": true` in `~/.t3/swarm/config.json` to let trusted repos override `leads`/`workers` ordering (only for providers already defined in your global config; `staticOptions` and `providers` overrides are always stripped). Commit `.t3-swarm.json` if you want git worktrees to see it.
- **Usage probes:** the swarm reads real remaining quota from `agy -p /usage`, `codex app-server` (`account/rateLimits/read`) and `claude -p /usage` (no tokens): exhausted quota groups are skipped until their own reset, and quota reports use the provider's reset time. Each fails open. Details and switches: `skills/t3-swarm/references/quota.md`.
- **Custom quota hooks:** Create `~/.t3/swarm/hooks.mjs` exporting `async function checkQuota(provider, model, bucket) { return { available: true }; }`—it survives skill upgrades automatically.

See [`skills/t3-swarm/references/config.example.json`](../../skills/t3-swarm/references/config.example.json) for a complete multi-provider example.

---

## Router CLI (`swarm.mjs`)

`swarm.mjs` has zero external dependencies (Node 18+). Run `doctor` to see the exact `scriptPath` for your install:

```bash
SCRIPT="<scriptPath-from-doctor>"

# Validate config, resolved billing buckets, and ~/.t3/swarm write access
node "$SCRIPT" doctor

# Show Lead priority status, resolved buckets, active cooldowns, and recent runs
node "$SCRIPT" status

# Initialize a single-file STATE.md for a Mode 2 run (records git base + integration branch)
node "$SCRIPT" init "billing-webhooks" --goal "Add Stripe webhook handler + tests"

# Pick the Lead for a run (sticks to the run; falls back to the heavy worker pool if every lead is out)
node "$SCRIPT" pick-lead --depth high --run <run-id>

# Several Leads: one workstream each, sharing six local worker slots
node "$SCRIPT" init "feature-x" --goal "Ship feature X" --max-parallel 6 --streams ios,android,web
node "$SCRIPT" pick-lead --depth high --run <run-id> --stream ios
node "$SCRIPT" post <run-id> --from ios --kind claim --paths "app/ios,shared/api" "iOS screens + API model"
node "$SCRIPT" post <run-id> --from ios --kind contract --owner android "GET /items returns {id,name,offline}"
node "$SCRIPT" post <run-id> --from android --kind ack "#2 ok"
node "$SCRIPT" board <run-id> --for android
node "$SCRIPT" pick-lead --run <run-id> --stream integrate    # final merge + full gate

# Pick one worker by quota weight (Mode 1)
node "$SCRIPT" pick-worker balanced:medium

# Pick a parallel wave of workers in one call, weighting the active Lead's bucket down (Mode 2)
node "$SCRIPT" pick-workers heavy:high balanced:medium fast:low --run <run-id> --avoid codex

# Boxes: record the boxes your box skill brought up for this run, with what T3 says about each
node "$SCRIPT" boxes register --run <run-id> '[{"label":"box-1","environmentId":"<id>","providers":["claudeAgent","codex"],"projects":{"github.com/owner/my-app":"<project id>"}}]'
node "$SCRIPT" boxes show --run <run-id>
node "$SCRIPT" pick-worker fast --place local            # work that must run on this machine
node "$SCRIPT" cooldown env:box-1 30m                    # skip a box that stopped answering

# Mark a cooldown (1 minute to 7 days), scoped to what actually ran out
node "$SCRIPT" cooldown codex --until 2026-11-24T08:00:00Z --reason "plan limit" --broad   # whole bucket
node "$SCRIPT" cooldown claudeAgent:claude-fable-5-2 7d --reason "weekly model cap"  # one model
node "$SCRIPT" cooldown 'antigravity:claude-*' 1h42m --broad                        # quota group (quote globs)
node "$SCRIPT" clear-cooldown codex

# A dispatch T3 refused (model not advertised): keep that model out for 24 h
node "$SCRIPT" report --model antigravity:gemini-x --outcome unavailable --slot <waveSlot>
# Check config models against saved orchestrator_capabilities output
node "$SCRIPT" doctor --capabilities caps.json

# Watchdog: record a dispatch, check the run, arm the Lead's 15-minute self-wake
node "$SCRIPT" dispatched --slot <waveSlot> --thread <childThreadId> --branch <branch>
node "$SCRIPT" watchdog --run <runId> --since 30m
node "$SCRIPT" watchdog arm --run <runId>

# Check completion evidence and archive a completed run
node "$SCRIPT" goal-check --run <run-id>
node "$SCRIPT" finish <run-id>
```

---

## Requirements

- [T3 Code](https://t3.codes) with one or more enabled providers supporting `canRunChildTask: true` (multi-provider setups also need `canRunCrossProviderChildTask: true`)
- **Auto** or **Full-access** runtime mode **required for Mode 2** (Leads must be able to read/write `~/.t3/swarm/` and run `swarm.mjs`; workers placed on remote machines need the providers signed in and the repo cloned there, plus a token that can push to `origin`)
- Node.js 18+

## License

[MIT](../../LICENSE)
