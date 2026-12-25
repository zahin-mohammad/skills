---
name: t3-swarm
description: >-
  Execute T3 Code worker delegation, reviews, parallel batches and full swarm runs with quota-aware
  provider selection and failover. Use after t3-orchestrator selects delegation or for explicit swarm
  requests. Only for top-level coordinators. Delegated agents follow their briefs.
---

# T3 execution

Skip this skill inside any delegated task, including a compacted Lead or Worker session. Follow host tool rules, explicit user choices and project constraints. Never ask for a mode selection. If staffing is undecided use `t3-orchestrator` when installed. Otherwise default to solo for focused work, add review for consequential changes and directly manage independent workers. Use a Lead only for substantial integration or unattended recovery across four or more ready tracks, or on explicit request.

## Preflight (Before Mode 1 or Mode 2)

Locate `scripts/swarm.mjs` in this skill's directory (else `~/.t3/swarm/config.json`'s `scriptPath`, then `~/.{gemini/config,claude,codex,agents}/skills/t3-swarm/scripts/swarm.mjs`) and run:

```bash
node "<script-path>" doctor
```

- `doctor` is fast (stale-while-revalidate usage cache; pass `--fresh` for forced live probes) and automatically checks live `orchestrator_capabilities` via T3's ACP bridge when available to catch unadvertised models before dispatch.
- If `status` is `"unconfigured"` (or `doctor` flags unadvertised models), use configured, available candidates only. Continue locally if needed. Use `t3-swarm-setup` for requested configuration changes.
- If `ok` is `false`, report the error clearly instead of proceeding blindly.
- Call `orchestrator_capabilities` once per thread before your first `delegate_task`.

---

## Quota, Cooldowns & Outcomes

Details: **`references/quota.md`**.
- **Scope cooldowns narrowly:** one model → `cooldown <provider>:<model> --until <reset>`; quota group → quoted glob (`'antigravity:claude-*'`); whole account → bucket (`--broad --reason "..."`). Never cool all of `antigravity` (separate Gemini and Claude/GPT groups). For owner preferences ("Claude only"), use `--exclude` or config weights, not fake cooldowns.
- **Usage probes (SWR-cached):** Antigravity, Codex, and Claude probes read real CLI quota (no tokens), auto-skipping exhausted groups until reset. `report --outcome quota` forces a live re-probe.
- **`singleBucket: true`:** all eligible models share one quota bucket—tell the user (`singleBucketWarning`) and prefer Mode 1 or solo over Mode 2.
- **Full runs only:** `report --slot <waveSlot> --outcome done|blocked|quota|unavailable` (auto-resolves model from the wave AND auto-releases any `t3-box-router` slot; batch form `report <slot1>=done <slot2>=blocked ...`).

---

## Mode 1 — Direct workers, including review and parallel work

No Lead, ledger, watchdog, viewer or status schedule. The parent handles integration.

- Pick `fast` for simple checks, `balanced` for ordinary work and `heavy` for complex reasoning. Depth is `low|medium|high|deep`. Use `pick-worker balanced:medium --direct --compact --avoid <your-bucket>` or `pick-workers balanced:medium fast:low --direct --compact --avoid <your-bucket>` for separate ready tasks. Pick reviews separately with `--read-only`. Check eligibility, quota warnings, outcome decay and the cap across outstanding calls.
- Pass `--direct` on every lightweight pick and report so a branch cannot attach it to a live run. Read `workerBriefPath` once. Prefix each task with the worker brief and give it a bounded goal, write scope, exact base or diff, acceptance check, time and token allowance. Use the returned target with the host's delegation tool. Give parallel writers isolated worktrees. Shared read-only reviewers must see the actual diff. Before the first pick, check where helpers should run (`placement` from `t3-orchestrator`, else `box-router advise`), for light work as well as heavy compute. When a box is recommended, place picks there with `--direct --place box|auto|<label>` (or `--needs`/`--prefers`) plus `--base <branch>` pushed to `origin`, omit `isolation`, append `briefAddendum`, and pass `--box-slot <placement.slot.id>` to `report --direct --model <provider:model>` to release the booking.
- Keep the dispatch ID with its picked model. Follow the host's continuation instructions. Check each result and report once using `report --direct --model <provider:model> --outcome done|blocked|quota|unavailable` (no run or slot). Report unavailable for refused models. On a quota stop salvage partial work and retry once with eligible capacity. On technical failure inspect the diff first and finish locally or change approach. Keep required independent reviews separate.
- Integrate verified changes and run the shared gate once. Return to solo when only dependent work remains.

## Mode 2 — Dedicated Lead

Read [references/full-run.md](references/full-run.md) only for full runs. It covers the ledger, Lead dispatch, optional boxes and updates, failover, evidence checks and cleanup.
