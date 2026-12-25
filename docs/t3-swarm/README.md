# T3 orchestration

Describe the outcome you want in [T3 Code](https://t3.codes). The `t3-orchestrator` skill chooses how to staff it. The existing `t3-swarm` skill handles provider selection, quota, worker outcomes and recovery. Explicit user choices and host restrictions take priority.

## Automatic routing

| Situation | Default |
| --- | --- |
| Question or routine edit | Work locally without a script or quota probe |
| Focused change | Keep implementation and checks together |
| Consequential change | Implement locally and obtain independent review |
| Separate expertise or expensive remote checks | Offload one bounded assignment |
| Several substantial, independent changes | Parent coordinates workers directly |
| Four or more ready tracks requiring dedicated integration or unattended recovery | Use a Lead if capacity and quota allow |

Count simultaneous outcomes. Building, reviewing and fixing a change is one track. A shared interface comes first. Reassess after it lands. Keep one writer per shared file. The parent checks the evidence and handles small follow-ups without a new round of delegation.

The diagram shows the full-run path only.

![Full run with a dedicated Lead](images/architecture.png)

## Installation

Install on each harness you use for top-level work. Delegated sessions follow their role briefs. Use `--copy` to limit a package install to one harness, or symlink the repository skills for local development.

### Install with `npx skills` (Recommended)

```bash
# Example: Use Antigravity as your Coordinator (e.g. Gemini 4 Neon)
npx skills@latest add zahin-mohammad/skills --skill t3-orchestrator --skill t3-swarm --skill t3-swarm-setup -g -a antigravity --copy

# Example: Use Claude Code as your Coordinator
npx skills@latest add zahin-mohammad/skills --skill t3-orchestrator --skill t3-swarm --skill t3-swarm-setup -g -a claude-code --copy

# Example: Use Codex as your Coordinator
npx skills@latest add zahin-mohammad/skills --skill t3-orchestrator --skill t3-swarm --skill t3-swarm-setup -g -a codex

# Example: Use OMP / Pi as your Coordinator
npx skills@latest add zahin-mohammad/skills --skill t3-orchestrator --skill t3-swarm --skill t3-swarm-setup -g -a pi
```

Install `t3-box-router` alongside these skills for linked machines. Existing `t3-swarm` installations, provider settings and explicit commands still work.

### Global instruction

For automatic selection, add this to your coordinator's global instructions. It lets routine requests bypass orchestration altogether.

```markdown
# Automatic T3 orchestration

In top-level T3 conversations, handle simple questions and quick edits directly. For substantive tasks or
when scope grows, use t3-orchestrator to choose and adapt staffing automatically. Delegate to workers or
a Lead when the policy calls for them and the host allows it. Do not ask me to select a mode. Respect my
explicit choices and existing permissions. Delegated agents and status checks follow their briefs only.
```

With a linked box, also add this. A session that sends out helpers without opening a skill then still checks:

```markdown
Before the first helper goes out or heavy compute starts, use t3-box-router to check whether a linked box
should run it. Tell me in one line when the work stays on this machine, and why.
```

### Budgets and measurement

The agent runs `node skills/t3-orchestrator/scripts/route.mjs` with one of the following commands. The script recommends staffing and records outcomes. The agent dispatches through T3 using the existing provider picker, including its quota checks and historical weight decay.

```bash
# A read-only recommendation, with no provider calls
node skills/t3-orchestrator/scripts/route.mjs plan --ready 5 --integration
# Start tracking a substantive task. Use its returned ID for later calls.
node skills/t3-orchestrator/scripts/route.mjs start --ready 3 --risk
node skills/t3-orchestrator/scripts/route.mjs check "$id" --ready 1 --risk
node skills/t3-orchestrator/scripts/route.mjs finish "$id" verified --retries 0
```

- `--ready` defaults to one. `--coupled` collapses dependent work into one track. `--size small|medium|large` sets an initial soft allowance of 150K, 500K or 1.5M tokens per independent track. Medium is the default. These are tunable planning estimates, including cache writes and output, excluding cache reads. Use `--budget` to replace the total. A worker needs at least 100K remaining per slot. The agent must still observe actual user limits.
- With a box set up in `t3-box-router`, `start` and `check` also run its `advise` when they recommend helpers, and return the answer as `placement`. It books nothing and never blocks staffing.
- `--capacity` can reduce the configured worker cap. `--single-bucket` avoids a separate Lead. `--offload` identifies a bounded assignment that benefits from a worker. `--integration` and `--unattended` identify work that needs dedicated management. Use `--solo` to suppress dispatch. `check` takes current routing flags and keeps the original budget by default.
- Each tracked task has a private file in `~/.t3/swarm/decisions/` (or under `T3_SWARM_HOME`). It stores recommendations, elapsed time, usage snapshots, a thread hash, cumulative worker replacements supplied by the agent, and the agent's outcome. Only `verified` counts as accepted against the task checks. `blocked` and `cancelled` remain distinct. No prompt or diff is stored.
- On Node 22.13+ with `node:sqlite`, T3's local state and v18 usage cache provide a best-effort estimate for the current thread and local descendants in the tracked time window. When the index is missing or behind, the script reads usage counters in matching local Claude and Codex session files. Provider retries are counted separately from worker replacements. Pricing uses local per-model list rates when available. Unknown prices are null. Remote workers, unsupported models, missing data and delayed indexing can undercount usage. `refresh "$id"` in the original thread rereads a closed window without extending it. A local snapshot is never a billing guarantee. Routing still works without accounting on Node 18+.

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

Start a full swarm with an outcome you can verify. For example, “Migrate every service to the new configuration format, prove old files still load, and pass the integration suite.” The run ledger holds the goal and checklist across worker returns and Lead failovers. The Lead updates the backlog as it discovers new work, and dispatches independent work when the benefit justifies the handoff. Before completion, it records the command result or artifact that proves each criterion and runs `goal-check`. The command checks the ledger entries. The Lead and Coordinator verify the evidence itself.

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

Each swarm Lead prompt has a standalone line `[SWARM ROLE: LEAD]` at line 1 and every Worker prompt has `[SWARM ROLE: WORKER]` at line 1. All delegated sessions skip top-level orchestration, even after compaction.

---

## Quickstart

### 1. Auto-configure from your enabled T3 providers

Open a thread on your Coordinator harness in T3 Code and say:

> *"Set up t3-swarm"*

The `t3-swarm-setup` skill calls T3's `orchestrator_capabilities` (using `search` when models are omitted), asks how any multi-provider harnesses are billed, proposes a Lead failover chain and Heavy / Balanced / Fast worker tiers, writes `~/.t3/swarm/config.json`, and runs `swarm.mjs doctor` to verify every resolved bucket and option map.

Without a configured provider pool, ordinary work can continue locally.

### 2. Use it naturally

“Fix the export test” usually stays local. “Prepare the release” can split into independent checks. “Work through the backlog overnight” can use a Lead when there are enough independent tracks. You can request a specific strategy or stop delegation at any point.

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

# Pick one worker by quota weight (Mode 1). Pass --direct on picks and model reports to ignore the branch.
node "$SCRIPT" pick-worker balanced:medium --direct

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
