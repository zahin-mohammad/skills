---
name: t3-box-router
description: >-
  Choose which machine (this one or a linked T3 Code box) runs heavy or delegated work, advise on
  handoff vs delegation, book capacity slots, and hand back the T3 target and Git handoff text. Use
  proactively before sustained heavy local compute (3D rendering/baking such as Blender, video/media
  encoding, ML, or multi-core builds/test suites expected to saturate CPU/GPU for more than 1–2 min)
  or tasks needing hardware/tools this machine lacks; when the user asks to run work on another
  machine or box; when t3-swarm asks for the user's box skill or a swarm run ledger's Boundaries
  contain a "Box routing (t3-box-router)" policy line; or to set up the box inventory. A delegated
  worker or child that was already placed must not route: it only follows its handoff.
---

# t3-box-router — Machine Placement

`t3-swarm` (or you) chooses the provider and model; this skill chooses the **machine** and tracks capacity slots. Machines are `local`, `always-on`, `on-demand`, or `ephemeral` ([references/setup.md](references/setup.md#machine-kinds)); the router only runs user-configured hooks, never provisions cloud machines itself.

> **ROLE GUARD (READ FIRST):**
> - **Worker / delegated child** (`[SWARM ROLE: WORKER]` or any task delegated to you): already placed. Follow only your handoff (fetch `origin`, create worktree, push branch, report `branch@sha`). Never run router commands or delegate. Stop reading here.
> - **Swarm Lead** (`[SWARM ROLE: LEAD]`): follow only the `Box routing (t3-box-router)` policy block in your ledger's Boundaries.
> - **Coordinator / top-level agent:** everything below.

## Preflight

CLI: `scripts/box-router.mjs` (Node 18+, zero deps; else `scriptPath` in `~/.t3/boxes/config.json`, then `~/.{claude,agents,codex,gemini/config}/skills/t3-box-router/scripts/box-router.mjs`). Every command prints one JSON object (`register-payload` prints a bare array on success).

Run `box-router doctor` (or `box-router status` / `list` to inspect live slots, leases, and health). If unconfigured or broken, follow [references/setup.md](references/setup.md). Never hand-edit `state.json`.

- **Auto-observation:** the router automatically finds `t3` on `PATH`, `~/.t3/bin/t3`, or `T3CODE_CLI_PATH` for link checks, and when T3 Code's ACP MCP bridge (`T3_ACP_MCP_NODE` / `T3_ACP_MCP_CALL`) is available, automatically refreshes `t3_environment_links`, `orchestrator_capabilities`, and paginated `t3_project_list` itself—zero manual `needsObservation` round-trips.
- **Manual fallback (`needsObservation`):** only when neither `t3` nor the ACP bridge is available, call **only** the listed tools (`t3_environment_links`, `orchestrator_capabilities`, `t3_project_list`, following `nextCursor`) and pipe them to `box-router observe` (`pages: [...]`, `result: {...}`, or a single record object are all accepted).
- **Machine profiles:** `place`, `acquire`, and `list`/`status` report `unprofiledBoxes`. Probe new/stale boxes asynchronously ([references/probe.md](references/probe.md)); never block placement on probing.

## Heavy local work (advise first)

Before running sustained heavy compute locally (including in a `solo` thread), run `box-router advise [--needs <tags>] [--prefers <tags>] [--iterative]`. It writes no state and books no slot.
- `configured: false` or `recommend: "local"` → continue locally (never start setup unasked). If `higherTierSkipped` lists a `no_project` box, see [references/heavy.md](references/heavy.md#missing-project-bootstrap-no_project).
- `recommend: "handoff"` (`--iterative`) → resolve any `dirty_tree`/`unpushed` blockers, then hand off with `t3_thread_handoff` (no router slot booked). `recommend: "delegate"` → place & delegate below. Full workflow: [references/heavy.md](references/heavy.md).

## Standalone: place → delegate → done

1. **Place** (from the repo checkout whose `origin` the box will use):
   `box-router place --needs <tags> [--prefers <tags>] [--provider <id>] [--place local|box|<label>] [--base <branch> --branch <worker-branch>] [--read-only]`
   - `ok: true` → keep `placement.slot.id`. On `needsObservation`, observe and retry. On `skipped`, read reasons and run locally or ask the user.
2. **Delegate:** for remote placements, commit & `git push` the base first, merge `target` (`environmentId`, `projectId`) into your provider target, **omit `isolation`**, and append `briefAddendum` verbatim. For `local`, `target` is `{}`.
3. **Done:** `box-router done --slot <slotId> --outcome ok|failed|unreachable` (`failed` frees the slot without blaming the machine; `unreachable` cools the machine & syncs swarm `env:<label>`). Fetch the worker branch before reviewing.

**Box lost mid-task:** `task_cancel` first, then `done --slot <id> --outcome unreachable` (or `report <label> unreachable`), then re-place from the last pushed branch.

**Lifecycle hooks:** `acquire` runs `bringUp` on down boxes; `keep-alive --run <id>` renews leases; `release --run <id> [--release-slots]` drops leases (and optionally frees any leftover slots of that run) and runs `tearDown` only for router-started on-demand/ephemeral boxes when idle. `handoff`/`fetch` run user transfer hooks. Details: [references/setup.md](references/setup.md#lifecycle-hooks).

## Swarm Integration

Follow [references/swarm.md](references/swarm.md). One-step Coordinator setup:
```bash
box-router swarm-setup --run <runId> [--count N] [--needs <tags>] [--swarm-config <path>]
```
Paste `policyLine` verbatim into Boundaries. With `t3-swarm`, Leads can also use 1-call `swarm pick-workers --needs <tags> --compact`, `swarm report` auto-releases router bookings, and `swarm finish <runId>` auto-releases the run's lease & leftover slots.

## Rules

- Install only on orchestrating machines; boxes don't need this skill.
- Repo rules (`AGENTS.md`/`CLAUDE.md`) win (`--place local` or local-only tags).
- Only boolean owner attestations for `cred:<name>` / `secret:<name>` tags—never secret values.
- Down/unlinked boxes are reported (or started via configured `bringUp`), not repaired; to relink, call `t3_environment_link` once with the user's hint and continue on other machines without polling.
- More: [references/transport.md](references/transport.md), [references/drivers.md](references/drivers.md).
