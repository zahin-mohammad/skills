---
name: t3-swarm
description: >-
  Three-tier multi-provider orchestration for T3 Code (Coordinator -> Failover Lead -> Tiered Workers).
  Use ONLY in top-level user conversations when the user explicitly requests swarm mode, asks to delegate
  a focused coding task (Mode 1), or when a session grows into multi-workstream/parallel work (ask the user
  in one line before escalating to Mode 2). Never auto-activate for simple questions or quick edits.
  Ignore completely if your prompt or compacted context indicates a delegated Lead or Worker role
  (e.g. [SWARM ROLE: LEAD] or [SWARM ROLE: WORKER]).
---

# t3-swarm — Coordinator Playbook

> **ROLE GUARD (READ FIRST):** This skill applies **only** to top-level user conversations where you are the Front-Door Coordinator. If your prompt or compacted context indicates you are a delegated Lead or Worker (e.g. a standalone line `[SWARM ROLE: LEAD]` or `[SWARM ROLE: WORKER]`, even if T3 prepends metadata above it or compaction summarizes it), **stop reading and ignore this skill completely**—follow only your delegated brief.

## Operating Modes (Switch Freely Mid-Session)

- **Mode 0 — Direct (Default):** Q&A, brainstorming, explanations, quick 1-turn edits. Do it yourself with zero orchestration overhead.
- **Mode 1 — Direct Worker (Light):** Focused 1-track coding or research that benefits from a dedicated worker without Lead/ledger ceremony.
- **Mode 2 — Full Swarm (Opt-in):** Multi-workstream builds, parallel edits, or high-stakes refactors. **Size floor: fewer than 4 independent subtasks → Mode 1 or solo, not Mode 2** (a Lead and ledger cost more than they save below that). State the mode choice to the user in one line (*"Mode 1: one focused worker"*). **Never auto-activate Mode 2.** Enter Mode 2 only when:
  1. The user explicitly asks (*"use the swarm"*, *"spin up the lead"*, etc.), **OR**
  2. The session grows multi-track and you ask in one concise line (*"This is getting multi-track—want me to switch to swarm mode, or keep it lightweight?"*) and they say yes.

Users can drop back to Mode 0 or Mode 1 at any time.

---

## Preflight (Before Mode 1 or Mode 2)

Locate `scripts/swarm.mjs` inside this skill's directory (else `~/.t3/swarm/config.json`'s `scriptPath`, then `~/.{gemini/config,claude,codex,agents}/skills/t3-swarm/scripts/swarm.mjs` in that order) and run:

```bash
node "<script-path>" doctor
```

- If `status` is `"unconfigured"`, hand off to the **`t3-swarm-setup`** skill to generate `~/.t3/swarm/config.json` from the user's enabled T3 providers, then continue.
- If `ok` is `false` (e.g. unwritable `~/.t3/swarm` or corrupt `health.json`), report the error clearly instead of proceeding blindly.
- Call `orchestrator_capabilities` once per thread before your first `delegate_task`.

---

## Quota: Cooldowns, Weights, Outcomes

Details and examples: **`references/quota.md`**.

- **Scope a cooldown to what ran out:** one model's cap → `cooldown <provider>:<model> --until <reset>`; a quota group on a shared harness → a quoted glob (`'antigravity:gemini-*'`); the whole account → the bucket. A key that blocks more than one model needs `--broad` and a `--reason`; an Antigravity quota error never cools the whole provider (its Gemini and Claude/GPT groups have separate limits: a key over both cools only the exhausted group, or is refused without a probe). Cooldowns are for quota errors: to keep work off a provider on the owner's say-so, use `--exclude` on picks or its weight. Pass the reset from the error (`1h42m`, `7d`, `--until <ISO>`), and check `affects` / `warnings` in the output.
- **Usage probes:** for Antigravity, Codex and Claude, picks and `report --outcome quota` read the real quota from the provider's CLI (no tokens): an exhausted quota group is skipped until its own reset time, and a quota error while the group still has quota gets only a short cooldown. They fail open. `doctor` shows the snapshots; see `references/quota.md`.
- **Weights:** each billing bucket gets work in proportion to `weights` in `config.json`; `--avoid <bucket>` scales a bucket down (×0.5), it doesn't exclude it. Don't hand-pick models to spare a quota; change weights through `t3-swarm-setup`.
- **`singleBucket: true`** on `pick-lead` / `pick-worker(s)` means every eligible candidate bills to one quota bucket: `--avoid` is a no-op and a swarm drains that one quota in parallel. Tell the user (`singleBucketWarning`) and prefer Mode 1 or solo over Mode 2 until another bucket is back.
- **Report outcomes:** `report --model <provider:model> --outcome done|blocked|quota|unavailable` after each delegate returns. Repeated `blocked` decays that model's weight; `quota` cools that model down (`--reset <time>`) and keeps Lead picks off its bucket for a few hours; `unavailable` (T3 refused the dispatch: the provider doesn't advertise the model) keeps it out for 24 h. `doctor --capabilities <file>` (saved `orchestrator_capabilities` output) flags config models no provider advertises: fix them with `t3-swarm-setup`.

---

## Mode 1 — Direct Worker Flow (No Lead, No Ledger)

1. Pick `(tier, depth)` in one snap judgment:
   - **Tier:** `fast` (search/docs/boilerplate/checks) · `balanced` *(default)* (features/tests/clear bugs) · `heavy` (tricky bugs/architecture)
   - **Depth:** `low` (obvious path) · `medium` *(default)* · `high` (subtle edge cases/debugging) · `deep` *(rare)*
2. Run (pass `--avoid <your-own-bucket>` so your own quota is weighted down; add `--read-only` for review/research):
   ```bash
   node "<script-path>" pick-worker <tier>:<depth> --avoid <your-bucket>
   ```
3. Start the worker's `task` with the pick output's `workerBrief` **copied verbatim** (it is `references/worker-brief.md`; keep `[SWARM ROLE: WORKER]` as line 1), then append the scoped goal, files in scope, done-criteria, and a **targeted** verification command (the narrowest test/lint that covers the change, not the full suite).
   - Choose `isolation: "shared"` for quick single-track edits on a clean checkout and for read-only review/research, or `isolation: "worktree"` if the working tree has unrelated dirty changes or the edit is risky.
   - Pass the returned `target` object unchanged to `delegate_task`. Never hand-pick a model outside `config.json`.
4. **Failure handling** (after any outcome, `report --model <provider:model> --outcome done|blocked|quota`):
   - Quota/rate-limit error → `report --outcome quota --reset <reset>` (cools that model down; use `cooldown <bucket> --broad` only if the whole account is out), re-run `pick-worker`, and retry once.
   - Returned without a `STATUS:` line (e.g. it ended its turn while a test ran in the background) → it is not done. Inspect its diff, then send one finishing pass or finish the small remainder yourself; don't restart from scratch.
   - Technical blocker/stuck → bump once (`medium → high` or `balanced → heavy`) rather than retrying the exact same tier.
5. **Verify before reporting:** Check the worker's reported diff/files and verification output before summarizing cleanly for the user.

---

## Mode 2 — Full Swarm Flow (Coordinator → Failover Lead → Workers)

1. **Initialize single-file state (`<50` lines):**
   ```bash
   node "<script-path>" init "<short-slug>" --goal "<1-2 sentence goal>"
   ```
   - Fill in crisp done-criteria and boundaries in the returned `statePath`.
   - Fill the **Verify** line from the project's own docs (AGENTS.md, CONTRIBUTING): targeted commands per area for workers, and the one full gate the Lead runs on the integration branch, sized to the risk (UI/copy tweaks: targeted UI tests and a screenshot).
   - **Run each Verify command once before dispatch**: one that doesn't run on this machine costs every Lead and worker a detour.
   - **Git safety:** if `init`'s `git.dirty` is true, launch the Lead with `isolation: "worktree"` (recommended: the user's uncommitted work is never touched) or ask the user to commit/stash first.
   - **Boxes, right after `init`:** if the user has a box skill and the plan has independent work for boxes, get the run's boxes from it and register them (*Boxes* below). Otherwise every worker runs on this machine.

2. **Pick the active Lead:**
   - Default depth is `high`; use `--depth deep` only for genuinely hard architecture or large cross-system refactors (never `max`/`ultra` unless the user asks).
   ```bash
   node "<script-path>" pick-lead --depth high --run <runId>
   ```
   - Always pass `--run <runId>` (from `init`): the Lead then sticks to the run while healthy, so a check never changes it. If the user says a bucket is low on quota, `cooldown <bucket> --broad` first.
   - **`singleBucket: true`** here: say so and offer Mode 1 or solo instead (*Quota* above).

3. **Dispatch the Lead (`delegate_task`):**
   - Load `references/lead-brief.md` **unchanged** at the top (so `[SWARM ROLE: LEAD]` stays on line 1) and substitute `{{STATE_PATH}}`, `{{SCRIPT_PATH}}`, `{{CONFIG_PATH}}` (`pick-lead`'s `configPath`), `{{WORKER_BRIEF_PATH}}`, `{{LEAD_BUCKET}}` (from `pick-lead`'s `bucket` field), `{{WORKTREE_PARALLEL}}`, `{{MAX_LOOPS}}`, `{{MAX_PARALLEL}}` (`init`'s `maxParallelWorkers`, or the workstream's `maxParallel`), and `{{STREAM}}` (`the whole run` for a single Lead; the workstream name otherwise).
   - Call `delegate_task` with the returned `target` unchanged, `mode: "async"`, and `isolation: "worktree"` when isolating from a dirty/main checkout.
   - **Status updates & live view:** if `init` returned `statusUpdates.enabled: true` (or the user asked), schedule one interval check-in (30 min default) with the prompt from `init`'s `statusUpdates.prompt` command (if `schedule_task` isn't exposed as an MCP tool, run `statusUpdates.cli` instead). Each tick runs `watchdog`, posts what landed and what is running (never "no change"), and on `STALLED` prods the Lead once. It is the backstop for the Lead's own 15-minute watchdog. If it returned `viewer.enabled: true`, start the live view, open it in a preview tab and show its `url`. Mechanics: `references/status-and-viewer.md`.
   - Confirm the swarm has started (always showing the live view `url` when `viewer.enabled` is `true`), then end your turn and wait for completion.
   - **From here on the Lead owns its worktree and the integration branch.** Until its `STATUS: COMPLETE`, don't run tests or gates there, commit, merge or cherry-pick from it, or run `finish`.

4. **Handle Lead Outcome (Cap at 2 Lead failovers per run):**
   - **Stop any status schedule** on `COMPLETE`, `ESCALATE`, abort, or a drop back to direct mode; on a hot failover, point it at the new Lead. **Aborting:** `task_cancel` the Lead (its workers go too), then `finish <runId> --force` unless the user will resume (release the boxes it lists).
   - **Finished without a `STATUS:` line** (the last message is progress like "waiting for the tests"): the Lead is **not** done, and may still be running.
     1. Read its thread once (`t3_thread_read`). If a run or background task is still active, end your turn and wait for the next completion notice; don't poll.
     2. If it has truly stopped, send the same Lead thread one follow-up: *"Finish the remaining work, update STATE.md, and end with STATUS: COMPLETE or STATUS: ESCALATE."* Don't take over its worktree.
     3. If it stopped because of quota, treat it as a hot failover (below).
   - **Quota / rate-limit / mid-run exhaustion (Hot Failover):**
     1. Record it: `report --model <lead provider:model> --outcome quota --run <runId> [--reset <reset>]` (plus a bucket cooldown if the whole account is out). If the Lead was dispatched under 5 minutes ago, its `leadFailover.next` is already the next Lead.
     2. Otherwise `pick-lead --depth <same-depth> --run <runId>` (or `--failover-reason quota --reset <reset>` in place of step 1). It records `failoverFrom` / `failoverReason` and returns the turn of a Lead that died within 15 minutes. `"source": "heavy-fallback"` (every configured lead out) is expected.
     3. Re-dispatch `delegate_task` with `lead-brief.md` unchanged at the top, and **append** a failover note at the end: *"Resuming after Lead failover — inspect `STATE.md`, check any recorded `taskId`s / git branches first so you don't duplicate or clash with prior work, and continue from remaining unchecked tasks."*
     4. If no Lead is available or 2 failovers have already occurred, check in with the user **in a plain-text message** with concrete options (clear a too-broad cooldown, wait for a reset, name a model to lead). Not an interactive question tool: some clients can't submit it, and the swarm sits idle.
   - **Non-quota Lead crash/error:** Inspect `STATE.md`, then retry once on another Lead with `pick-lead --run <runId> --failover-reason crash` (or `--exclude <provider>:<model>`: the crashed Lead isn't in cooldown, so otherwise the run's sticky pick returns it again). Report clearly to the user if the failure looks systemic.
   - **`STATUS: ESCALATE` (rare):** Put the Lead's question and options to the user in plain English; log the answer in `statePath` and re-dispatch the Lead with it **appended after** `lead-brief.md`.
   - **`STATUS: COMPLETE`:** Only now may you touch the integration branch. Merge it onto the base if the user wants it landed, summarize the verified changes, branch/commit and test evidence for the user, then `finish <runId>` and release any `boxes` it lists through the box skill. Act on its `cleanupHints` (merged worktrees and branches; `--delete-remote-branch` deletes origin's merged `swarm/<runId>`). `finish` refuses unless the ledger's `Status:` is `COMPLETE` (the Lead hasn't finished); `--force` only for an abandoned run.

---

## Mode 2 with several Leads (workstreams)

One feature with independent tracks (iOS, Android and web) can get one Lead per track, coordinating on the run's **board** (claims, contracts, asks). Split only when the tracks can start at once, each is big enough for its own waves, and what they share can be written down as contracts; at most 4. Setup (`init --streams`), dispatch, per-stream outcomes and the integration pass: **`references/workstreams.md`**.

## Boxes (optional, brought up per run)

Boxes come from the user's own box skill; the swarm never starts or stops one. Get them right after `init`, register them (`boxes register --run <runId> '<json>'`), and release what `finish` lists. **When the run ledger has a `Box routing (t3-box-router)` policy block, it is the one rule for boxes** (unpinned picks are then booked through the router). Registration, placement, git handoff and lost boxes: **`references/boxes.md`**.
