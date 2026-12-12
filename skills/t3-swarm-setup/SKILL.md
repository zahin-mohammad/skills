---
name: t3-swarm-setup
description: >-
  Interactive setup and reconfiguration for t3-swarm. Discovers the user's enabled T3 Code providers,
  models, and option schemas via orchestrator_capabilities, builds ~/.t3/swarm/config.json, and validates it.
  Use when the user asks to set up, configure, or update t3-swarm, including setup after an unconfigured status. Skip routine task routing.
  Ignore completely if your prompt or compacted context indicates a delegated Lead or Worker role
  (e.g. [SWARM ROLE: LEAD] or [SWARM ROLE: WORKER]).
---

# t3-swarm-setup — Auto-Discover & Configure

> **ROLE GUARD:** Applies only to top-level user conversations. If your prompt or compacted context contains `[SWARM ROLE: LEAD]` or `[SWARM ROLE: WORKER]`, ignore this skill completely.

## Goal
Generate or refresh `~/.t3/swarm/config.json` from the user's **actually enabled** T3 providers, live model option schemas, and billing buckets—with zero hand-crafted guesswork or zombie models.

## Steps

1. **Auto-draft from live capabilities (1 command):**
   Locate sibling `../t3-swarm/scripts/swarm.mjs` and run:
   ```bash
   node "<path-to-swarm.mjs>" draft-config
   ```
   - When T3's ACP bridge is present, `draft-config` calls `orchestrator_capabilities` automatically. Otherwise call `orchestrator_capabilities` once (plus `search` if `omittedModels > 0` and the user wants specific omitted models) and pipe the JSON to `draft-config --capabilities -`.
   - `draft-config` preserves existing user `weights`, `defaults`, `statusUpdates`, `viewer`, `watchdog`, `usageProbes`, and custom `bucket`/`staticOptions`; auto-maps exact `depthOption` + `depthMap` from live `options[].values` (capping `deep` at `xhigh`/`high`, never `max`/`ultra`); prunes unadvertised models (`pruned`); and validates the draft.

2. **Refine billing buckets, weights & optional toggles with the user in 1 turn:**
   Show a compact table of the draft:
   - **Leads** (failover order + bucket — should span **≥2 billing buckets** and include a sibling model fallback when available; `leadFallbackToHeavy: true`).
   - **Workers** (`heavy`, `balanced`, `fast` + resolved `bucket` + any `pruned`/`added` models).
   - **Multi-provider harnesses** (Cline, OMP/Pi, OpenCode): ask if shared credit pool (`bucket: "cline-pass"` + `staticOptions`), linked subscription (`bucketAliases` / explicit `bucket`), or per-vendor keys.
   - **Quota weights (`weights.buckets`):** ask rough relative subscription sizes (e.g. *Claude 10×, Codex 5×, Antigravity 10×, Cline 0.5×*). Mention optional `leadSelection: "weighted"`, `leadBucketMultiplier` (default `0.5`), `maxSessionsPerBucket`, and Codex `serviceTier`.
   - **Toggles:** `statusUpdates` (30m interval check-ins, default off) and `viewer` (live graph web page, default off). Note that remote boxes are managed via `t3-box-router`, not here.

3. **Write & verify:**
   - Save the confirmed config (pass `--write` to `draft-config` if unchanged, or write `~/.t3/swarm/config.json` directly after applying user tweaks) and verify:
     ```bash
     node "<path-to-swarm.mjs>" doctor --fresh
     node "<path-to-swarm.mjs>" pick-lead
     node "<path-to-swarm.mjs>" pick-workers heavy:high balanced:medium fast:low --compact
     ```
   - Confirm `doctor` reports `"ok": true`, `"writable": true`, zero errors, zero unadvertised-model warnings, and expected resolved buckets.
