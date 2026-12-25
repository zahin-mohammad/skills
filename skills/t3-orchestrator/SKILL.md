---
name: t3-orchestrator
description: >-
  Automatically choose how a top-level T3 Code task runs: how many helpers it gets and on which machine.
  Use before sending out helpers, and for substantial implementation, consequential changes, releases,
  research with independent questions, expensive checks and backlogs, including when ordinary work grows
  in scope. Skip quick edits, simple questions and delegated sessions.
---

# Choose the smallest team that can verify the outcome

Only the top-level agent applies this policy. Delegated agents, Leads, Workers and scheduled status checks follow their brief, including after compaction. Respect explicit user choices, project rules and host limits on delegation, providers, review and external actions. Never ask the user to select a staffing mode. Routing grants no additional permissions.

Answer simple requests and handle routine local changes directly, without running scripts. For substantive work, inspect enough context to identify the acceptance checks and choose the strategy automatically. Run `node "<skill-dir>/scripts/route.mjs" start` with the relevant flags below. Keep its decision ID through compaction. Use `plan` for a read-only recommendation.

- `--ready N` counts meaningful independent outcomes that can start now. Implementing, reviewing and fixing one feature counts as one. Resolve shared contracts first. Use `--coupled` for overlapping ownership or when handoff costs more than the work.
- `--risk` requests an independent check for consequential decisions such as billing, permissions or data loss. `--offload` means one bounded task benefits from separate expertise, context or a remote machine.
- `--integration` means substantial cross-track integration needs a dedicated owner. `--unattended` means the job needs autonomous recovery across waves. Task count alone never warrants a Lead.
- `--capacity N` limits concurrent workers by actual quota, machines and host capacity. Use `--single-bucket` for shared quota, `--solo` when delegation is excluded for the entire task. For temporary unavailability use `--capacity 0`. `--size small|medium|large` describes work per track. `--budget N` overrides the soft token budget. User limits always take precedence.

## Act on the recommendation

| Strategy | Execution |
| --- | --- |
| solo | Own implementation, review and checks here. Skip provider probes. |
| review | Do the work here, then request a scoped read-only review of the actual diff and checks. Fix small findings here. |
| direct | Delegate one bounded outcome. Continue independent work here. |
| parallel | Manage disjoint workers here. Keep one writer per file, integrate results and run the shared gate once. |
| swarm | Use a dedicated Lead for integration or unattended recovery across at least four ready tracks. |

For any dispatch follow the host's required tools. Use the installed `t3-swarm` execution skill for provider routing and full runs. Review, direct and parallel use its lightweight flow. Respect the returned worker cap, leave unnecessary slots idle and reserve time for verification. When the result calls for independent review, have a different agent check the finished work within the cap. If delegation is unavailable, self-review and disclose any missing required independent check. Never substitute a different provider for an explicit user choice.

Pick the machine before the first helper goes out. When a box is set up, `start` and `check` ask the installed box skill and return its `placement`:

- `observe` isn't an answer yet, because the facts about the box are too old. Make the calls in `needsObservation` yourself, pipe the replies to `box-router observe`, then run `check <id>` with the same flags.
- `delegate`: send helpers there with `delegate_task`, as that skill describes. Native subagents always run on this machine.
- `local`, or work that needs this machine's own apps, sign-ins, files or unpushed changes: stay here and tell the user why in one line.

Before sustained heavy compute here (3D rendering/baking, media encoding, ML, multi-core builds or tests), `solo` included, run `box-router advise` and act on it the same way. With no box skill installed, run here.

## Adapt and record

At a material scope, capacity or dependency change, run `check <id>` with the **current** flags. It keeps the original budget unless explicitly resized for changed scope. Narrow the team when work becomes serial or quota tightens. Preserve useful work, settle or cancel outstanding assignments and release resources before changing ownership. Never replace workers the user stopped. Keep related fixes with their owner when allowed. Reassess at the budget, finish necessary checks and avoid speculative work.

Run `finish <id> verified|blocked|cancelled --retries N` once at the end, with the cumulative number of replacement attempts. Use verified only after checking the requested result against evidence. A worker's success alone is insufficient. The script records duration, provider retries and available local usage automatically. It reads T3 metadata and, if the index lags, usage counters from matching local session files. Treat missing, stale or partial readings as lower bounds. Measurement failure must not block work. See the repository guide for accounting details.
