## Mode 2 — Full Swarm Flow (Coordinator → Failover Lead → Workers)

1. **Initialize the run ledger:**
   ```bash
   node "<script-path>" init "<short-slug>" --goal "<1-2 sentence goal>"
   ```
   - **Fill in only Goal, Done criteria, Boundaries and Verify** (plus any user-specified limit). Turn each required outcome into a **Completion Checklist** row and name the evidence that would prove it. In **Verify**, record targeted worker checks and the Lead gate from project docs. Check that the assigned machines have the prerequisites. Leave **Tasks**, tiers, ordering, the critical path and the ETA to the Lead.
   - Pass the chosen worker cap with `--max-parallel <n>`. Record any tighter total cap across machines, token budget and independent review requirement in Boundaries.
   - **Git safety:** if `git.dirty` is true, use an isolated worktree with a verified base. Preserve unrelated edits.
   - **Boxes (optional):** right after `init`, if the user has a box skill (e.g. `t3-box-router`) and the plan benefits from remote machines, get and register the run's boxes through it (with `t3-box-router`: `box-router swarm-setup --run <runId> ...`, then paste `policyLine` into Boundaries). Otherwise every worker runs locally. See **`boxes.md`**.

2. **Pick Lead & auto-render its brief:**
   ```bash
   node "<script-path>" pick-lead --depth high --run <runId>
   ```
   - Always pass `--run <runId>` (sticky while healthy; `--depth deep` only for gnarly architecture).
   - `pick-lead` **automatically renders the fully substituted Lead brief** to `renderedLeadBriefPath` (`<runId>.lead-brief.md`, zero manual `{{...}}` replacement!). Pass `--inline-brief` to print it in the JSON too.
   - On `singleBucket: true` before dispatch, default to direct workers or solo. Release the unused run with `finish <runId> --force` first. Respect explicit user requirements.

3. **Dispatch Lead (`delegate_task`):**
   - Pass the contents of `renderedLeadBriefPath` unchanged (`[SWARM ROLE: LEAD]` on line 1), `target` unchanged, `mode: "async"`, and `isolation: "worktree"` when isolating from a dirty/main checkout.
   - **Status updates & live view:** if `statusUpdates.enabled: true`, schedule one interval check-in (`statusUpdates.prompt` via `schedule_task`, else `statusUpdates.cli` via `status-schedule create`). If `viewer.enabled: true`, start the live view and show its `url` when the host permits it. Details: **`status-and-viewer.md`**.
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

- **Multi-Lead workstreams (≤4 tracks):** `init --streams a,b` + board coordination → **`workstreams.md`**.
- **Remote boxes:** brought up per run via `t3-box-router` (or user's box skill) → **`boxes.md`**.
