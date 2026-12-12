/**
 * t3-swarm <-> t3-box-router bridge (Node 18+, built-in modules only).
 *
 * The swarm reads the router's files read-only (it never writes them) and, when a run holds a router lease,
 * asks the router to place workers instead of spreading them itself, so there is one placement authority
 * and one booking per worker:
 *   - readRouter(home)              -> { home, state, config } (nulls when the router isn't set up)
 *   - routerCooldown(router, label) -> ISO time while the router cools that machine down, else null
 *   - activeLease(router, runId)    -> the run's unexpired lease, else null
 *   - routerScript(router, skillDir)-> path of box-router.mjs to call, else null
 *   - routerPlace(script, opts)     -> one `box-router place --count 1` booking, or { ok:false, error, ... }
 *   - routerDone(script, slot, opts)-> `done --slot <id> --outcome ok|failed|unreachable`
 *   - routerRelease(script, slotId) -> alias for `routerDone(..., { outcome: "ok" })`
 *   - routerReleaseRun(script, run) -> `release --run <runId> [--release-slots]`
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function routerHome(env = process.env) {
  return env.T3_BOXES_HOME ? path.resolve(env.T3_BOXES_HOME) : path.join(os.homedir(), ".t3", "boxes");
}

function readJson(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

export function readRouter(home = routerHome()) {
  return { home, state: readJson(path.join(home, "state.json")), config: readJson(path.join(home, "config.json")) };
}

const ms = (v) => (typeof v === "string" ? Date.parse(v) : NaN);

export function routerCooldown(router, label, now = Date.now()) {
  const until = router?.state?.health?.[label]?.cooldownUntil;
  return ms(until) > now ? until : null;
}

export function activeLease(router, runId, now = Date.now()) {
  if (!runId) return null;
  const leases = router?.state?.leases;
  if (!leases || !Object.prototype.hasOwnProperty.call(leases, runId)) return null;
  const lease = leases[runId];
  return lease && ms(lease.expiresAt) > now ? lease : null;
}

export function routerScript(router, skillDir) {
  const configured = router?.config?.scriptPath;
  if (typeof configured === "string" && path.isAbsolute(configured) && fs.existsSync(configured)) return configured;
  const sibling = path.resolve(skillDir, "..", "t3-box-router", "scripts", "box-router.mjs");
  return fs.existsSync(sibling) ? sibling : null;
}

function run(script, args, timeoutMs) {
  const p = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: timeoutMs, env: process.env });
  if (p.error) return { ok: false, error: `box-router ${args[0]} failed to run: ${p.error.message}` };
  let json = null;
  try { json = JSON.parse(p.stdout); } catch {}
  if (!json || typeof json !== "object") {
    return { ok: false, error: `box-router ${args[0]} returned no JSON (exit ${p.status}): ${(p.stderr || p.stdout || "").trim().slice(0, 300)}` };
  }
  return json;
}

/**
 * Book one placement for one worker. Returns { ok:true, placement, target, briefAddendum, notes[] } or the
 * router's own failure envelope (needsObservation, skipped, error) with ok:false.
 */
export function routerPlace(script, { run: runId = null, provider, base, branch = null, place = null, needs = null, prefers = null, readOnly = false, timeoutMs = 60_000 }) {
  const args = ["place", "--count", "1"];
  if (runId) args.push("--run", runId);
  if (provider) args.push("--provider", provider);
  if (base) args.push("--base", base);
  if (branch && !readOnly) args.push("--branch", branch);
  if (place) args.push("--place", place);
  const csv = (v) => (Array.isArray(v) ? v.filter(Boolean).join(",") : typeof v === "string" ? v.trim() : "");
  const needsCsv = csv(needs);
  const prefersCsv = csv(prefers);
  if (needsCsv) args.push("--needs", needsCsv);
  if (prefersCsv) args.push("--prefers", prefersCsv);
  const notes = [];
  let res = run(script, readOnly ? [...args, "--read-only"] : args, timeoutMs);
  // Any refusal that names the flag (a "Phase 2 flag", or "place does not accept --read-only") means this
  // box-router can't take it yet: book normally and say so.
  if (readOnly && res.ok === false && /read-only/i.test(String(res.error))) {
    notes.push("This box-router doesn't take --read-only yet; placed as a normal booking.");
    res = run(script, args, timeoutMs);
  }
  if (res.ok !== true) return { ...res, ok: false, ...(notes.length ? { notes } : {}) };
  const one = Array.isArray(res.placements) ? res.placements[0] : res;
  if (!one?.placement?.label) return { ok: false, error: "box-router place returned no placement.", router: res };
  return {
    ok: true,
    placement: one.placement,
    target: one.target || {},
    briefAddendum: one.briefAddendum || null,
    ...(res.higherTierSkipped ? { higherTierSkipped: res.higherTierSkipped } : {}),
    notes,
  };
}

export function routerDone(script, slotId, { outcome = "ok", minCooldown = null, timeoutMs = 30_000 } = {}) {
  if (!slotId) return { ok: true, released: false };
  const args = ["done", "--slot", slotId, "--outcome", outcome];
  if (minCooldown) args.push("--min-cooldown", String(minCooldown));
  return run(script, args, timeoutMs);
}

export function routerRelease(script, slotId, timeoutMs = 30_000) {
  return routerDone(script, slotId, { outcome: "ok", timeoutMs });
}

export function routerReleaseRun(script, runId, { releaseSlots = true, keep = false, timeoutMs = 60_000 } = {}) {
  if (!runId) return { ok: true, skipped: true };
  const args = ["release", "--run", runId];
  if (releaseSlots) args.push("--release-slots");
  if (keep) args.push("--keep");
  return run(script, args, timeoutMs);
}
