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

> **ROLE GUARD (READ FIRST):** Applies **only** to top-level user conversations (Front-Door Coordinator). If your prompt or compacted context contains `[SWARM ROLE: LEAD]` or `[SWARM ROLE: WORKER]`, **stop reading and ignore this skill completely**—follow only your delegated brief.

## Operating Modes (Switch Freely Mid-Session)

- **Mode 0 — Direct (Default):** Q&A, brainstorming, quick 1-turn edits. Zero orchestration overhead.
- **Mode 1 — Direct Worker (Light):** Focused 1-track coding or research without Lead/ledger ceremony.
- **Mode 2 — Full Swarm (Opt-in):** Multi-workstream builds, parallel edits, or high-stakes refactors. **Size floor: <4 independent subtasks → Mode 1 or solo, not Mode 2.** State mode choice in one line (*"Mode 1: one focused worker"*). **Never auto-activate Mode 2**—enter only if the user explicitly asks, or agrees to your 1-line check-in.

---

## Preflight (Before Mode 1 or Mode 2)

Locate `scripts/swarm.mjs` in this skill's directory (else `~/.t3/swarm/config.json`'s `scriptPath`, then `~/.{gemini/config,claude,codex,agents}/skills/t3-swarm/scripts/swarm.mjs`) and run:

```bash
node "<script-path>" doctor
```

- `doctor` is fast (stale-while-revalidate usage cache; pass `--fresh` for forced live probes) and automatically checks live `orchestrator_capabilities` via T3's ACP bridge when available to catch unadvertised models before dispatch.
- If `status` is `"unconfigured"` (or `doctor` flags unadvertised models), run **`t3-swarm-setup`** (`draft-config`) to generate/refresh `~/.t3/swarm/config.json`.
- If `ok` is `false`, report the error clearly instead of proceeding blindly.
- Call `orchestrator_capabilities` once per thread before your first `delegate_task`.

---

## Quota, Cooldowns & Outcomes

Details: **`references/quota.md`**.
- **Scope cooldowns narrowly:** one model → `cooldown <provider>:<model> --until <reset>`; quota group → quoted glob (`'antigravity:claude-*'`); whole account → bucket (`--broad --reason "..."`). Never cool all of `antigravity` (separate Gemini and Claude/GPT groups). For owner preferences ("Claude only"), use `--exclude` or config weights, not fake cooldowns.
- **Usage probes (SWR-cached):** Antigravity, Codex, and Claude probes read real CLI quota (no tokens), auto-skipping exhausted groups until reset. `report --outcome quota` forces a live re-probe.
- **`singleBucket: true`:** all eligible models share one quota bucket—tell the user (`singleBucketWarning`) and prefer Mode 1 or solo over Mode 2.
- **Report outcomes:** `report --slot <waveSlot> --outcome done|blocked|quota|unavailable` (auto-resolves model from the wave AND auto-releases any `t3-box-router` slot; batch form `report <slot1>=done <slot2>=blocked ...`).

---

## Mode 1 — Direct Worker Flow (No Lead, No Ledger)

1. Pick `(tier, depth)` in one judgment: `fast` (search/docs/boilerplate/checks) · `balanced` *(default)* (features/tests/bugs) · `heavy` (tricky bugs/architecture) × `low` · `medium` *(default)* · `high` · `deep` *(rare)*.
2. Pick (pass `--avoid <your-bucket>`, `--read-only` for review/research, `--compact` for lean JSON):
   ```bash
   node "<script-path>" pick-worker <tier>:<depth> --avoid <your-bucket>
   ```
   Depth-capped tiers auto-escalate cleanly (`fallback` field); pass `--strict` to disable.
3. Prepend `workerBrief` (`references/worker-brief.md`) **verbatim** (`[SWARM ROLE: WORKER]` on line 1), then append goal, files in scope, done-criteria, and a **targeted** verification command.
   - `isolation: "shared"` for clean single-track edits / read-only tasks; `"worktree"` for dirty checkouts or risky edits. Pass `target` unchanged to `delegate_task`.
4. **Outcomes:** `report --model <provider:model> --outcome done|blocked|quota|unavailable`. On quota → re-pick and retry once; on missing `STATUS:` → inspect diff and finish/patch rather than restarting; on technical blocker → bump tier/depth once. Verify diff & test output before replying.

---

## Mode 2 — Full Swarm Flow (Coordinator → Failover Lead → Workers)

1. **Initialize the run ledger:**
   ```bash
   node "<script-path>" init "<short-slug>" --goal "<1-2 sentence goal>"
   ```
   - Record the outcome, boundaries, and any user-specified limit. Turn each required outcome into a **Completion Checklist** row and name the evidence that would prove it. In **Verify**, record targeted worker checks and the Lead gate from project docs. Check that the assigned machines have the prerequisites. Save the full gate for the integrated result unless a baseline run is needed.
   - Sketch the first independent tasks before `init`, including useful read-only work alongside edits. Choose `--max-parallel <n>` when that work, machine capacity, and quota support a wider local pool. Use the configured cap when capacity is uncertain. State the cap and what limits the first dispatch. The Lead keeps a backlog and refills slots as workers return.
   - **Git safety:** if `git.dirty` is true, dispatch the Lead with `isolation: "worktree"` or ask the user to commit/stash.
   - **Boxes (optional):** right after `init`, if the user has a box skill (e.g. `t3-box-router`) and the plan benefits from remote machines, get and register the run's boxes through it (with `t3-box-router`: `box-router swarm-setup --run <runId> ...`, then paste `policyLine` into Boundaries). Otherwise every worker runs locally. See **`references/boxes.md`**.

2. **Pick Lead & auto-render its brief:**
   ```bash
   node "<script-path>" pick-lead --depth high --run <runId>
   ```
   - Always pass `--run <runId>` (sticky while healthy; `--depth deep` only for gnarly architecture).
   - `pick-lead` **automatically renders the fully substituted Lead brief** to `renderedLeadBriefPath` (`<runId>.lead-brief.md`, zero manual `{{...}}` replacement!). Pass `--inline-brief` to print it in the JSON too.
   - On `singleBucket: true`, offer Mode 1 or solo instead.

3. **Dispatch Lead (`delegate_task`):**
   - Pass the contents of `renderedLeadBriefPath` unchanged (`[SWARM ROLE: LEAD]` on line 1), `target` unchanged, `mode: "async"`, and `isolation: "worktree"` when isolating from a dirty/main checkout.
   - **Status updates & live view:** if `statusUpdates.enabled: true`, schedule one interval check-in (`statusUpdates.prompt` via `schedule_task`, else `statusUpdates.cli` via `status-schedule create`). If `viewer.enabled: true`, start the live view, open it with `preview_open`, and show its `url`. Details: **`references/status-and-viewer.md`**.
   - Confirm start (with viewer `url` if enabled) and follow T3's continuation instructions. Worker returns wake the Lead. The Coordinator continues handling Lead outcomes until the run reaches the verified goal, an escalation, or a user-requested stop. **The Lead owns its worktree and integration branch until `STATUS: COMPLETE`.**

4. **Handle Lead Outcome (cap 2 failovers/run):**
   - **Cleanup schedules** after verified completion, escalation, abort, or a drop to direct mode. On failover, point the schedule at the new Lead. To abort, `task_cancel` the Lead, then `finish <runId> --force` to release resources and archive the ledger.
   - **Finished without `STATUS:`:** `t3_thread_read` once. If still running, wait for T3's notification. If stopped, send one follow-up with the ledger's next ready task or unmet criterion. If work remains after that pass, apply crash or quota failover as appropriate and resume from the ledger.
   - **Quota Hot Failover:** `report --model <provider:model> --outcome quota --run <runId> [--reset <reset>]` (if <5 min old, `leadFailover.next` already picked the next Lead), else `pick-lead --depth <same> --run <runId> --failover-reason quota [--reset <reset>]`. Re-dispatch with the refreshed `renderedLeadBriefPath` plus a failover note to inspect `STATE.md`/branches before acting. If exhausted or 2 failovers hit, ask the user **in plain text** with concrete options.
   - **Crash/error:** inspect `STATE.md`, retry once via `pick-lead --run <runId> --failover-reason crash`.
   - **`STATUS: ESCALATE`:** ask the user in plain English, log answer in `statePath`, re-dispatch with answer appended.
   - **`STATUS: COMPLETE`:** run `goal-check --run <runId>` and compare the recorded evidence to the user's outcome before merging or closing. If anything remains, return the gap to the Lead and continue. Once verified, merge if requested, report the evidence and branch/commit, then `finish <runId>` (releases boxes, schedules, and viewer, and returns `cleanupHints`).

---

## Workstreams & Boxes

- **Multi-Lead workstreams (≤4 tracks):** `init --streams a,b` + board coordination → **`references/workstreams.md`**.
- **Remote boxes:** brought up per run via `t3-box-router` (or user's box skill) → **`references/boxes.md`**.
