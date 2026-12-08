# Swarm (Level 0)

How the Coordinator uses the router as t3-swarm's "box skill" with today's swarm commands. Swarm itself is not
changed. `box-router` = `node <box-router.mjs>`, `swarm` = `node <swarm.mjs>`. Run from the checkout with the
intended `origin`.

## Coordinator: one step with `swarm-setup`

Ask for boxes only when the plan has independent work for them, and only as many as it needs.

```sh
swarm init "$slug" --config "$swarm_config"          # gives run_id
box-router swarm-setup --run "$run_id" --count 1 --needs linux --swarm-config "$swarm_config"
```

`swarm-setup` acquires the boxes, builds the registration in memory, runs `swarm boxes register` itself and renders
the policy line, in one call. When T3's CLI (`~/.t3/bin/t3`, `T3CODE_CLI_PATH`, or `PATH`) or ACP MCP bridge is
available, it auto-refreshes links, capabilities, and project lists on its own—so even a cold cache usually lands
straight on `status: "ready"`. It always prints one JSON object:

- **`status: "needs_observation"`** (`ok: true`, exit 0): the cache is cold. That is expected. For each listed
  `environmentId`, call `orchestrator_capabilities` and `t3_project_list` (follow `nextCursor`), plus
  `t3_environment_links` if listed. Pipe the records to `box-router observe`, then run `swarm-setup` again.
  Only those three tools are ever valid in `needsObservation.calls`; ignore any other name.
- **`status: "ready"`**: `{ run, machines, registered, policyLine, errors, unprofiledBoxes }`. `registered` is swarm's
  own reply. A partial lease carries `shortfall` and `errors`.
- **`status: "no_boxes"`** (`ok: false`): nothing could be leased; nothing was registered. The run continues locally.
- **`status: "register_failed"` or `"no_swarm"`** (`ok: false`): read `error`. The lease stands; fix and run again.

It finds swarm from `--swarm-script`, else `scriptPath` in `$T3_SWARM_HOME/config.json`, else this skill's sibling
`t3-swarm/scripts/swarm.mjs`. Its config is `--swarm-config`, else `$T3_SWARM_HOME/config.json` when present. The run's
cap comes from that config's `defaults.maxParallelWorkers` (override with `--max-parallel N`).

A down box configured with `bringUp` may be started here, once per retry window. Expect a second `needs_observation`
after it starts. Give `swarm-setup` a command timeout of at least the hook's timeout plus 30 s; see
[setup.md](setup.md#bring-up-hook). After a box is restored mid-run, run `swarm-setup` again: it re-registers the whole
list.

Paste `policyLine` **verbatim** into the run ledger's Boundaries and into every workstream ledger before dispatching
Leads. Don't write your own version. It deliberately overrides three things in the Lead brief:

- every swarm pick is pinned with `--place <label>` from `place`; no unpinned picks, no bare `--place box`;
- the wave cap covers local placements only, box placements are bounded by router slots (`--force-wave` for a
  box group larger than the cap), so box slots add to the local wave allowance;
- every placement's `briefAddendum` goes into the worker task, and every slot ends with `done`.

Every swarm command in it is written as `node <absolute swarm.mjs> ... --config <absolute config.json>`, and its
`place` line passes `--base swarm/<runId>`, so each placement's `briefAddendum` names a real base and its own worker
branch (`swarm/<runId>--w-<slot>`). Tasks that only read get `--read-only`. Leads stay on the Coordinator's machine.

### Plumbing (the steps `swarm-setup` runs)

Use these only to debug or for a custom flow. **Never pipe `register-payload` straight into swarm**: an error object,
or an accidental `[]`, would replace the run's box list.

```sh
box-router acquire --run "$run_id" --count 1 --needs linux [--pending-ok]
box-router register-payload --run "$run_id" > "$payload" || { echo "not registering"; exit 1; }
swarm boxes register --run "$run_id" --config "$swarm_config" - < "$payload"
box-router policy-line --run "$run_id" [--swarm-config "$swarm_config"] [--max-parallel N]   # { "ok": true, "text": "..." }
```

Plain `acquire` exits nonzero with `needsObservation` on a cold cache; `--pending-ok` answers the same with
`{ ok: true, pending: true, needsObservation, pendingMachines }` and exit 0. With nothing leasable it returns
`shortfall` and `errors`. `register-payload` refuses a lapsed lease (renew with `acquire` first); `--clear` prints `[]` on
purpose, to clear swarm's registration.

## Lead (what the policy line asks for)

```sh
box-router place --run "$run_id" --count 6 --needs linux
swarm pick-workers balanced:medium ... --config "$swarm_config" --run "$run_id" --place home-box --force-wave
# push the integration branch, delegate_task with each pick's target + briefAddendum, no isolation
box-router done --slot "$slot_id" --outcome ok
```

No `--provider` on `place`: swarm's pin already filters models to providers that run on that box. One slot per
dispatch, gates included. If a pick group fails, `done --outcome failed` each undispatched slot.

If the router CLI cannot refresh links itself, `place` may ask a Lead for `t3_environment_links` only. The policy
line authorizes that one read. Anything else: place elsewhere or locally and note it for the Coordinator.

## Outages: one command, both stores

Swarm and the router each hold machine cooldowns. The router reads swarm's active `env:<label>` and
`env:<environmentId>` cooldowns from `$T3_SWARM_HOME/health.json` and honors them at once in `place`, `acquire`,
`list` and `doctor`. In the other direction, when that file exists, each of these also sets or clears swarm's
`env:<label>` (through swarm's own CLI, under its lock) and reports `swarmSync` in its result:

- **Box lost:** `task_cancel` the task first. Then
  `box-router done --slot <slotId> --outcome unreachable --min-cooldown 30m`
  (or `box-router report <label> unreachable --min-cooldown 30m` with no slot there).
- **Manual:** `box-router cooldown <label> <duration>` and `box-router clear-cooldown <label>`. Clearing removes both
  `env:<label>` and `env:<environmentId>` from swarm.
- **Swarm rejects a pin for a longer cooldown:** `done --outcome failed` the undispatched slot; the router already sees
  that cooldown, so the next `place` skips the box.

Only when `swarmSync.ok` is false, do that step by hand: `swarm cooldown env:<label> 30m --config "$swarm_config"`
(or `swarm clear-cooldown env:<label>`), as the result's `swarmSync.manual` says.

## Cleanup

```sh
swarm finish "$run_id"           # also with --force; auto-releases t3-box-router leases & leftover slots (opt out: --keep-boxes)
```

For manual cleanup (or if `finish` was run with `--keep-boxes` / without box-router accessible), run `box-router release --run "$run_id" [--release-slots]`.
Keep `run_id` from `init`: after `finish` the branch no longer resolves to a run. `release` is idempotent and
applies even when swarm never got a snapshot. Always-on boxes come back in `kept`. An on-demand or ephemeral box that
this run started is stopped by its `tearDown` hook only when no other run or slot holds it; anything skipped is listed in
`result.tearDown` with its reason, and [setup.md](setup.md#lifecycle-hooks) says what to do by hand.

For a run longer than the lease (`defaults.leaseTtlHours`, default 24), run `box-router keep-alive --run "$run_id"`
before it lapses. It renews the lease and runs each leased box's `keepAlive` hook.

## Known gap

Swarm cannot enforce a pin. A Lead that loses the policy text (compaction, or skipping it) can make an unpinned
pick that the router never counts, so a box can exceed its cap. Slots are advisory; nothing breaks. Re-paste the
policy line when you notice it.

## Remote worker activity in swarm-viz

Remote child last messages and live status cannot currently be polled by swarm-viz through a supported local
script interface. The installed `~/.t3/bin/t3 thread show --help` exposes `<thread>`, `--messages`, `--json`,
`--base-dir`, but no environment selector; `t3 environment --help` exposes link, list and unlink, not remote
thread reads. `t3 thread show` is therefore useful for local threads, not a documented remote-child interface.
Do not use link credentials or an undocumented authenticated transport to bridge this gap.

Read-only schema inspection of `~/.t3/userdata/statev2.sqlite` shows what is local: `peer_environment_links`
contains `environment_id`, `secret_name`, `label`, `urls_json`, `access`, `linked_at`, `expires_at`,
`last_reached_at`, `last_error`, and `fenced`. These are link metadata, not remote messages or child status.
Local projection tables include `orchestration_v2_projection_subagents` (including `child_thread_id`, `status`,
`updated_at`), `orchestration_v2_projection_runs` (`thread_id`, `status`, `completed_at`), and
`orchestration_v2_projection_messages` (`thread_id`, `run_id`, `role`, `updated_at`, `payload_json`). They describe
local projections; their schema alone does not establish a live replica of remote child activity. A recorded
local status or completion may lag a remote worker, so the visualization must not present it as live remote
activity. Reassess if T3 publishes a supported read-only remote thread CLI with an environment selector.
