# Helpers and heavy local compute (`advise` → handoff vs delegate)

For top-level agents about to send out helpers (workers, reviewers, researchers) or to run sustained CPU/GPU work (3D rendering/baking such as Blender, video/media encoding, ML training/inference, heavy multi-core builds or test suites). Delegated workers never route, so a helper sent out here stays here, along with everything it runs.

## 1. Check with `advise` (non-booking)

```sh
box-router advise [--needs <tags>] [--prefers <tags>] [--provider <id>] [--place local|box|<label>] [--iterative]
```

`advise` reads config and state read-only, refreshes link/project facts in memory when available, checks git cleanliness/push status, and **never writes `state.json` or books a slot**. If `t3-box-router` is unconfigured on this machine (including on a remote box after a handoff), it exits `0` with `configured: false`, `recommend: "local"`, `ready: true`, `blockers: []`—continue locally and never trigger interactive setup unasked.

Invariant: `blockers` lists only prerequisites preventing the `recommend`ed action from running now (`ready === (blockers.length === 0)`). When `recommend: "local"` is returned because a higher-priority box was unavailable or lacked the repo, that box appears in `higherTierSkipped` (never in `blockers`).

Use `--iterative` when the thread itself is doing multi-turn heavy iteration (for example, Blender look-dev/lighting/framing loops). Omit `--iterative` for helpers and for one-shot bounded heavy tasks (for example, a final render, bake, or test suite). One `advise` covers a batch of helpers; `place` then books a slot for each.

## 2. Act on the recommendation

| `recommend` | `ready` | What to do |
| --- | --- | --- |
| `observe` | `false` | Not an answer yet. The box in `candidate` may be free, but the facts about it are older than `factTtlHours` (24 by default). Make the calls in `needsObservation`, pipe the replies to `box-router observe` ([format](setup.md#observation-records)) and run `advise` again. Stay local only if a call fails, and say so. |
| `handoff` | `true` | Move the thread to `machine.label` with `t3_thread_handoff` (using `target.environmentId`). **Do not book a router slot**: after handoff the thread runs on the box and nothing on the orchestrating machine can call `done`. Offer/hand off at the start of heavy iterative work before losing local-only resources (macOS GUI, Xcode, simulators, local keys). |
| `handoff` | `false` | Inspect `blockers` (`dirty_tree`, `unpushed`). Commit and push first so the box sees the current tree, or finish the current turn locally before handing off. |
| `delegate` | `true` | Book a slot with `box-router place --base <branch> --branch <worker-branch> ...` (or `swarm pick-worker --direct --place <label> --base <branch>`), push the base branch, `delegate_task` without `isolation` and with `briefAddendum`, then release the slot (`box-router done --slot <id> --outcome ok\|failed\|unreachable` or `swarm report --direct --model <provider:model> --box-slot <id> --outcome done`). |
| `delegate` | `false` | If the helper needs the changes, commit and push first (or use a configured `handoff` transfer hook) so the remote checkout on `origin` is not stale. If it doesn't, place it with `--base <default branch>`, plus `--read-only` when it only reads or researches. |
| `local` | `true`/`false` | Check `higherTierSkipped` (and `blockers` if `ready: false`). If a higher-priority box was skipped only for a fixable reason (below), decide whether to resolve it or continue locally. Either way, tell the user in one line why the work stays here. |

## 3. Common blockers & fixes

### Missing project bootstrap (`no_project`)

When a higher-priority box is healthy and matches tags, `advise` and `place` lift it into `higherTierSkipped` with `code: "no_project"`. The project list is cached for `factTtlHours`, so the repo may have been added since:

1. Call `t3_project_list` on `environmentId` once to confirm the repo is really absent.
2. If absent and authorized, clone and register it there (`t3_project_clone` → `t3_project_create`).
3. Re-run `t3_project_list` and pipe the record to `box-router observe` so the cache updates immediately.
4. Re-run `box-router advise` (or `place`).

### Dirty tree or unpushed commits (`dirty_tree`, `unpushed`)

Remote workers check out `origin/<base>`, so uncommitted edits (for example, unsaved or unpushed `.blend` or script edits) are invisible on the box and would silently render stale content. Commit and push first, use a configured `handoff` hook (`setup.md#lifecycle-hooks`), or stay local.

### Returning binary outputs (renders, videos, bakes)

Git-based delegation has no automatic binary file return channel (`transport.md`). For heavy media/render jobs either:
- Hand off the iterative thread (`t3_thread_handoff`) so renders live on the box where the agent inspects them; or
- Commit/push outputs to the worker branch, or configure a `fetch` hook (`setup.md#lifecycle-hooks`) to sync artifacts back.

## 4. Tag selection for Blender / GPU vs CPU jobs

- **GPU compute / Cycles GPU / ML:** pass `--needs gpu` (or `gpu-nvidia`/`gpu-amd`). This enforces `exclusive: ["gpu"]` when configured and checks `minGpuFreeVramMb` on fresh telemetry. Note that Apple silicon carries `gpu-apple`, not `gpu`.
- **CPU-threaded renders / general heavy compute:** pass `--needs blender` (or `--needs linux`) and optionally `--prefers gpu` instead of `--needs gpu`, so a box isn't blocked by VRAM telemetry when only CPU cores are needed.
- If Blender is installed via a custom tarball or Steam path that `probe.mjs` cannot see, add `"extraTags": ["blender"]` to that machine in `~/.t3/boxes/config.json`. On macOS, a probed `Blender.app` earns the `blender` tag even when `blender` is not on `PATH`—invoke `/Applications/Blender.app/Contents/MacOS/Blender` if `blender` is not on `PATH`.
