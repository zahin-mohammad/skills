# Boxes (optional, brought up per run)

The swarm never starts, stops or configures a box. Boxes (boat.dev, e2b, a spare computer, anything) come from the user's own box skill; the swarm only uses the ones registered for a run.

## One source of truth

- **If the run ledger's Boundaries contain a `Box routing (t3-box-router)` policy block, that block is the rule for boxes in this run.** It says how to place every worker and gate, how to release slots, and how to handle a lost box. Follow it; where anything below or in `lead-brief.md` differs, the block wins.
- Under a router lease the swarm defers to the router anyway: a `pick-worker(s)` call without `--place` (or with `--place box` / `--place auto`) is booked through `box-router place` (`placedBy: "t3-box-router"`, with `placement.slot`, `target.environmentId`/`projectId` and a `briefAddendum`), and a pinned `--place <label>` / `--place local` is taken as already placed (no second booking). If the router can't place, the pick fails with its reason (`needs_observation`, `placement_failed`) instead of spreading work on its own.
- Cooldowns: the swarm reads the router's machine cooldowns, so a box the router cooled down is skipped by swarm placement too (`router-cooldown:<label>`).
- Without the policy block, the swarm's own handling below applies.

## Coordinator: get, register, release

1. **Get them:** if a box skill is installed, load it and ask it for this run's boxes, passing the `runId` so the same run can release them later. You need a `label` and an `environmentId` for each. Ask only when the plan has independent work for boxes, and for no more than that work needs. Bringing a box up can take minutes, and boxes may be billed. If the box skill gives you fewer than you asked for, or none, the run goes on with what it has.
2. **Register:** for each box, with its `environmentId`: `orchestrator_capabilities` (`providers[].providerInstanceId` where `canRunChildTask` is true) and `t3_project_list` (each project's `repositoryIdentity.canonicalKey` and `id`; follow `nextCursor`). Then `boxes register --run <runId> '[{ "label": "box-1", "environmentId": "<id>", "providers": ["claudeAgent", "codex"], "projects": { "github.com/owner/repo": "<project id>" } }]'`. It replaces the run's list (`[]` clears it). The output shows each box's `projectHere` (matched by this repo's `origin`) and warns when none has the project. (t3-box-router's `register-payload --run <runId>` prints this JSON for you.)
3. **Use (no policy block):** workers spread evenly over this machine and the run's boxes. A Lead pins one with `--place local`, `--place box` (any of the run's boxes) or `--place <label>`. A box is skipped, with the reason in `placement.skipped`, only when the picked provider isn't signed in there, this repo's project isn't there, or it is cooled down. A run uses only its own boxes. Picks find their run from the `swarm/<runId>` branch, or `--run`.
4. **Release:** `finish` (also with `--force`) lists the run's `boxes` with a `next`: release them through the box skill, with the `runId`. The swarm doesn't release them for you.

**Restoring boxes mid-run:** a Lead whose box stops answering `task_cancel`s that worker, records the box (policy block: the router's `done --slot <id> --outcome unreachable`; otherwise `swarm.mjs cooldown env:<label> 30m`), re-picks, and notes it in its ledger. When you next act (a status tick, a failover, a Lead's outcome), ask the box skill again and register the whole list.

**A usable box** is reachable in T3, has this repo's project with push access to `origin`, and has the providers signed in. `placement.skipped` says which one is missing.

## Rules that always hold

- **Leads stay on this machine**, so one router and one `health.json` keep every quota and cooldown in one place.
- **Picks carry the box:** a box pick has `target.environmentId` and `target.projectId`: pass `target` unchanged to `delegate_task`.
- **The repo's own instructions win:** `AGENTS.md`/`CLAUDE.md` decide how to build, test and gate, and which work must stay on this machine (`--place local`). The swarm doesn't encode project rules.
- **Gates run on a box** when the run has one, so this machine stays responsive, unless the repo's instructions keep a gate here: place it as the policy block says, or, without one, `pick-worker balanced:low --place box` (any of the run's boxes).

## Git handoff across machines

A box only sees `origin`, and its own checkout may lag behind it. T3 runs a task on a box in that box's own checkout, shared by every task there, and refuses `isolation: "worktree"`: leave `isolation` out, and have the worker make its own worktree first.

- **Before dispatching:** the Lead commits and `git push -u origin <integration branch>`.
- **Append to a box worker's task** (or the router's `briefAddendum`, which says the same): *"You are already running on <placement.environment>, not the Lead's machine: run every command directly. First `git fetch origin && git worktree add ~/work/<its branch> -b <its branch> origin/<integration branch>` (or the worktree script the repo's AGENTS.md names for boxes), and work only in that worktree. Commit, `git push -u origin HEAD` (wip included if BLOCKED), and report branch@sha."*
- **Read-only task on a box:** `git worktree add --detach ~/work/<task> origin/<integration branch>`, no commits or pushes; it returns its findings in its final message (the findings file is on the Lead's machine).
- **Merging back:** `git fetch origin <its branch>` before merging it.
- **zsh:** a box's login shell may be zsh, where an unquoted refspec breaks (`${COMMIT}:refs/heads/...` is mangled by zsh's modifiers and globbing). Quote or brace it — `git push origin "${COMMIT}:refs/heads/<branch>"` — or run the push through `bash -c '...'`.
