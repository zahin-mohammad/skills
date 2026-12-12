#!/usr/bin/env node
/**
 * t3-box-router CLI (Node 18+, no dependencies). Chooses the machine a T3 task runs on.
 *
 * This file orchestrates commands: it parses and validates flags, reads stdin, refreshes T3 link facts and runs
 * bring-up hooks outside the state lock, then makes each decision inside one store transaction. Every
 * transaction first finalizes bring-up claims past their deadline (reapBringUps).
 *   store.mjs   config, the state lock, atomic writes and pruning
 *   facts.mjs   T3 observations: normalizing agent records, the t3 CLI refresh, discovery
 *   engine.mjs  pure decisions for place, done, report, cooldown, acquire, release, list, doctor and the rest
 *   cli.mjs     parsing, validation, the Level 0 policy line and the pure parts of bring-up
 *   profile.mjs machine profiles, apply-probe merging, the discovered-links cache and unprofiledBoxes
 *   probe.mjs   the self-contained, read-only hardware and toolchain probe
 *   hooks.mjs   the bounded argument-vector hook runner and the bringUp start marker
 *   lifecycle.mjs  on-demand and ephemeral boxes: ownership, tearDown at release, keep-alive, handoff and fetch
 *
 * Every command prints one JSON object and exits 0 exactly when ok is true. register-payload prints the bare
 * swarm registration array on success.
 */

import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as store from "./store.mjs";
import * as facts from "./facts.mjs";
import * as engine from "./engine.mjs";
import * as profile from "./profile.mjs";
import { probeMachine } from "./probe.mjs";
import * as lifecycle from "./lifecycle.mjs";
import { runHook, hookArgvProblem, startedFromHookResult, claimDeadline } from "./hooks.mjs";
import {
  UsageError,
  parseArgv,
  checkKnownLabels,
  helpPayload,
  branchNameProblem,
  canonicalRepoKey,
  renderPolicyLine,
  observationRecordsProblem,
  planBringUps,
  finishBringUp,
  reapBringUps,
  acquireShortfall,
  ts,
} from "./cli.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const HOME = path.resolve(process.env.T3_BOXES_HOME || path.join(os.homedir(), ".t3", "boxes"));
const MAX_STDIN_BYTES = 16 * 1024 * 1024;

// Commands whose decision depends on link freshness. The t3 CLI refresh (when available) runs before them.
const REFRESH_COMMANDS = new Set(["place", "acquire", "list", "status", "doctor", "register-payload"]);
const REPO_COMMANDS = new Set(["place", "acquire", "list", "status", "doctor", "register-payload", "policy-line", "swarm-setup"]);
// Commands whose result reports linked boxes without a fresh profile (informational, never blocking).
const PROFILE_REPORT_COMMANDS = new Set(["place", "acquire", "list", "status"]);

function emit(result) {
  const ok = Array.isArray(result) || result?.ok === true;
  process.stdout.write(JSON.stringify(result ?? { ok: false, error: "No result." }, null, 2) + "\n");
  process.exitCode = ok ? 0 : 1;
}

const newId = () => crypto.randomBytes(12).toString("hex");

function errorMessage(e) {
  return e instanceof Error ? e.message : String(e);
}

// ----------------------------------------------------------------------------------------------------------------
// Process helpers (all run outside the state lock)

function currentRepoKey() {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return canonicalRepoKey(url);
  } catch {
    return null;
  }
}

function gitOut(args) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
  } catch {
    return null;
  }
}

/** Read-only git working tree check for `advise`: dirty state and unpushed commits. Never mutates git. */
function inspectGitState() {
  const inside = gitOut(["rev-parse", "--is-inside-work-tree"]);
  if (!inside || inside.trim() !== "true") return { isGitRepo: false, branch: null, dirty: false, unpushed: false };
  const rawBranch = (gitOut(["rev-parse", "--abbrev-ref", "HEAD"]) || "").trim();
  const hasHead = gitOut(["rev-parse", "--verify", "HEAD"]) != null;
  const detached = hasHead && rawBranch === "HEAD";
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  const status = gitOut(["--no-optional-locks", "status", "--porcelain"]);
  const dirtyUnknown = status == null;
  const dirty = dirtyUnknown || status.trim().length > 0;
  let upstream = false;
  let ahead = null;
  let unpushed = false;
  if (!hasHead) {
    upstream = false;
    unpushed = true;
  } else if (branch) {
    const upRef = (gitOut(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) || "").trim();
    const compareRef = upRef.startsWith("origin/") ? "@{u}" : `origin/${branch}`;
    const aheadRaw = gitOut(["rev-list", "--count", `${compareRef}..HEAD`]);
    if (aheadRaw != null && /^\d+$/.test(aheadRaw.trim())) {
      upstream = true;
      ahead = Number(aheadRaw.trim());
      unpushed = ahead > 0;
    } else {
      upstream = false;
      unpushed = true;
    }
  } else {
    const contained = gitOut(["branch", "-r", "--list", "origin/*", "--contains", "HEAD"]);
    unpushed = !(contained && contained.trim().length > 0);
  }
  return {
    isGitRepo: true,
    branch,
    ...(detached ? { detached: true } : {}),
    dirty,
    ...(dirtyUnknown ? { dirtyUnknown: true } : {}),
    unpushed,
    upstream,
    ...(ahead != null ? { ahead } : {}),
  };
}

// Branch names end up in a shell line the worker runs on the box. Check our own rules (charset and the ref
// format rules), then ask git when it is installed. A missing git leaves the stricter local check in force.
function checkBranchFlags(options) {
  for (const flag of ["base", "branch"]) {
    const name = options[flag];
    if (name === undefined) continue;
    const problem = branchNameProblem(name);
    if (problem) throw new UsageError(`--${flag} ${JSON.stringify(name)} ${problem}.`);
    try {
      execFileSync("git", ["check-ref-format", "--branch", name], { stdio: "ignore", timeout: 5000 });
    } catch (e) {
      if (e?.code === "ENOENT") continue;
      throw new UsageError(`--${flag} ${JSON.stringify(name)} is not a valid branch name (git check-ref-format --branch).`);
    }
  }
}

// Read stdin to the end. With idleMs, give up when nothing arrives in that time (for optional input on a pipe
// that may never close). Returns the text, or "" when stdin is a terminal.
function readStdin({ idleMs = 0 } = {}) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let timer = null;
    const finish = (fn) => {
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      process.stdin.pause();
      fn();
    };
    const arm = () => {
      if (!idleMs) return;
      clearTimeout(timer);
      timer = setTimeout(() => finish(() => resolve(Buffer.concat(chunks).toString("utf8"))), idleMs);
    };
    process.stdin.on("data", (c) => {
      size += c.length;
      if (size > MAX_STDIN_BYTES) return finish(() => reject(new UsageError("stdin is larger than 16 MiB.")));
      chunks.push(c);
      arm();
    });
    process.stdin.on("end", () => finish(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    process.stdin.on("error", (e) => finish(() => reject(e)));
    arm();
  });
}

function readJsonFile(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function parseJsonInput(text, what) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${what} on stdin is not valid JSON: ${errorMessage(e)}`);
  }
}

// ----------------------------------------------------------------------------------------------------------------
// Store wrappers

// Every state transaction goes through here, so a bring-up claim past its deadline is finalized (and its box's
// facts expired) before anything else reads the state.
async function transaction(config, fn) {
  return store.transaction(HOME, config, (loaded, now) => {
    const state = reapBringUps(loaded, now);
    const out = fn(state, now);
    return out && typeof out === "object" && out.state === undefined ? { ...out, state } : out;
  });
}

// A copy of the current (pruned) state, taken under the lock and used only outside it.
async function snapshot(config) {
  return transaction(config, (state, now) => ({ state, result: { ok: true, state: structuredClone(state), now } }));
}

function snapshotOrError(snap) {
  if (snap && snap.ok === true && snap.state) return null;
  return snap && typeof snap === "object" ? snap : { ok: false, error: "Could not read router state." };
}

// Read link facts through the t3 CLI, outside the lock. Facts are optional evidence: a failed refresh leaves the
// engine to ask the agent for observations. The same read also refreshes the discovered-links cache (every link,
// configured or not) when that is stale; it rides in the patch under profile.DISCOVERY_PATCH_KEY, which can never
// be a machine label, so mergeFactPatch ignores it.
async function refreshPatch(config, state) {
  try {
    const now = Date.now();
    const links = profile.discoveryStale(state, now) ? "read" : "keep";
    const detail = await facts.refreshFactsDetailed(config, state, now, { links });
    const patch = detail.patch || {};
    if (Array.isArray(detail.t3?.links)) {
      patch[profile.DISCOVERY_PATCH_KEY] = profile.discoveryEnvelope("t3-cli", detail.t3.links, now, linkTtlMs(config));
    }
    return patch;
  } catch (e) {
    return { __error: errorMessage(e) };
  }
}

function linkTtlMs(config) {
  return (Number(config.defaults?.linkTtlMinutes) || store.DEFAULTS.linkTtlMinutes) * 60_000;
}

function cleanPatch(patch) {
  if (!patch || patch.__error) return null;
  return patch;
}

// One transaction: merge refreshed facts onto the latest observations, then decide. place, acquire and list also
// report linked boxes without a fresh profile; that never changes the decision or ok. Swarm's active env:
// cooldowns are read first (lock-free, read-only) and cool machines for this decision only.
async function decideWith(command, { config, options, repo, patch }) {
  const externalCooldowns = store.readSwarmEnvCooldowns(store.resolveSwarmHome());
  return transaction(config, (state, now) => {
    const clean = cleanPatch(patch);
    let merged = facts.mergeFactPatch(config, state, clean, now);
    if (clean?.[profile.DISCOVERY_PATCH_KEY]) merged = profile.recordDiscovered(merged, clean[profile.DISCOVERY_PATCH_KEY]);
    const decision = engine.decide(command, { config, state: merged, options, repo, now, newId, externalCooldowns });
    const out = command === "acquire" ? lifecycle.adoptAfterAcquire(decision, options.run, now, config) : decision;
    const result = out?.result;
    if (!PROFILE_REPORT_COMMANDS.has(command) || !result || typeof result !== "object" || Array.isArray(result)) return out;
    const unprofiledBoxes = profile.unprofiledBoxes({ config, state: out.state ?? merged, now, proposeLabel: facts.proposeLabel });
    return { ...out, result: { ...result, unprofiledBoxes } };
  });
}

// ----------------------------------------------------------------------------------------------------------------
// Bring-up hook (acquire only)
//
// Safety rules:
//   - One claim per box, held in state.json. Choosing candidates, checking slots, cooldown, a running hook and
//     the retry window, and writing the claim happen in one transaction, so concurrent acquires never start a
//     second hook and a concurrent place never books past the check. While the claim stands, the engine gives
//     no slot or lease on that box.
//   - Never under the state lock: the executable check, the hook, its timeout and the link refresh after it all
//     run between transactions.
//   - Only on fresh evidence that the box is linked but down (cli.bringUpCandidates). A missing or expiring link,
//     an unknown status, a cooling box, held slots and pending facts never start a hook.
//   - Not on retry: an attempt that finished within bringUpRetryMinutes is not repeated, so an agent retrying
//     while it reads facts does not restart the box again.
//   - Slots are advisory and expire, so holding none is not proof the box is idle: the hook must run the
//     operator's own idle check before restarting T3 and exit 75 when the box is busy.
//   - Only the configured argument vector, no shell; output stays private. Its own process
//     group, stopped with SIGTERM then SIGKILL at the timeout (hooks.mjs). A process that leaves that group
//     (setsid) escapes.
//   - The hook may confirm it started the box on stdout or in its result file (STARTED <label> yes|no or {"started":bool}).
//     Only that boolean, on exit 0, is kept: it makes the box this run's when acquire leases it.
//   - Finishing lifts the claim and expires every fact about the box observed before the hook finished, in one
//     transaction; links are then re-read and the acquisition decided again on fresh evidence. A claim whose
//     router died is finalized the same way by the first transaction after its deadline.

function hookTimeoutMs(config, machine) {
  const raw = Number(machine.bringUpTimeoutMs ?? config.defaults?.bringUpTimeoutMs ?? store.BRINGUP_LIMITS.defaultTimeoutMs);
  const { minTimeoutMs, maxTimeoutMs, defaultTimeoutMs } = store.BRINGUP_LIMITS;
  return Math.min(maxTimeoutMs, Math.max(minTimeoutMs, Number.isFinite(raw) ? raw : defaultTimeoutMs));
}

function retryWindowMs(config) {
  const m = Number(config.defaults?.bringUpRetryMinutes);
  return (m > 0 ? m : store.BRINGUP_LIMITS.defaultRetryMinutes) * 60_000;
}

async function runClaimed(config, { label, claim }, run) {
  const machine = config.machines[label];
  const timeoutMs = hookTimeoutMs(config, machine);
  const input = {
    hook: "bringUp",
    label,
    environmentId: machine.environmentId,
    run: run ?? null,
    timeoutMs,
    routerActiveSlots: 0,
    requireIdleCheck: true,
    kind: machine.kind ?? "always-on",
    note: "The router holds no slot on this box, which does not prove it is idle. Run your own idle check before restarting T3 and exit 75 if the box is busy.",
    confirm: "Optional: write STARTED <label> yes|no, or {\"started\": true|false}, to the file named by T3_BOXES_RESULT_FILE (or stdout when bringUpStdout is enabled) to say whether this hook started the box. Only yes lets release stop it later.",
  };
  const res = await runHook(machine.bringUp, input, timeoutMs, { name: "bringUp", label, idleCheck: true, resultFile: true, captureStdout: machine.bringUpStdout === true });
  // Reduce both private channels to one boolean; their text goes no further.
  const started = startedFromHookResult(res, label);
  return { label, claimId: claim.id, startedAt: claim.startedAt, timeoutMs, ...lifecycle.publicHookResult(res), started, finishedAt: Date.now() };
}

async function acquireWithBringUp({ config, options, repo }) {
  const snap = await snapshot(config);
  const snapErr = snapshotOrError(snap);
  if (snapErr) return snapErr;
  let patch = await refreshPatch(config, snap.state);
  const result = await decideWith("acquire", { config, options, repo, patch });

  const shortfall = acquireShortfall(result, options.count);
  if (!shortfall) return result;
  const hooked = Object.entries(config.machines || {}).filter(([, m]) => Array.isArray(m?.bringUp) && m.bringUp.length);
  if (!hooked.length) return result;

  // File checks first, outside the lock.
  const unusable = new Map();
  for (const [label, m] of hooked) {
    const problem = hookArgvProblem(m.bringUp);
    if (problem) unusable.set(label, problem);
  }
  const leased = new Set((Array.isArray(result?.machines) ? result.machines : []).map((m) => m?.label));
  // A box swarm cooled (lost mid-run) must not be restarted by its hook, just as one the router cooled.
  const externalCooldowns = store.readSwarmEnvCooldowns(store.resolveSwarmHome());
  const plan = await transaction(config, (state, now) => {
    const planned = planBringUps({
      config,
      state,
      options,
      repo,
      now,
      exclude: leased,
      retryMs: retryWindowMs(config),
      limit: shortfall,
      unusable,
      externalCooldowns,
      makeClaim: (label) => ({
        id: newId(),
        run: options.run ?? null,
        pid: process.pid,
        startedAt: new Date(now).toISOString(),
        deadline: new Date(claimDeadline(now, hookTimeoutMs(config, config.machines[label]))).toISOString(),
      }),
    });
    return { state: planned.state, result: { ok: true, claimed: planned.claimed, report: planned.report } };
  });
  if (!plan || plan.ok !== true) return withBringUp(result, [{ label: null, outcome: "skipped", detail: `Could not plan a bring-up: ${plan?.error ?? "no state"}` }]);
  const report = [...plan.report];
  if (!plan.claimed.length) return report.length ? withBringUp(result, report) : result;

  const runs = await Promise.all(
    plan.claimed.map((c) =>
      runClaimed(config, c, options.run).catch((e) => ({ label: c.label, claimId: c.claim.id, outcome: "failed", detail: errorMessage(e), started: null, finishedAt: Date.now() })),
    ),
  );
  // Lift the claims and expire pre-hook facts in one step, so the box is never eligible on old evidence.
  const finished = await transaction(config, (state) => {
    let next = state;
    for (const r of runs) next = finishBringUp(next, r.label, r.claimId, r.outcome, r.finishedAt, { started: r.started });
    return { state: next, result: { ok: true, state: structuredClone(next) } };
  });
  for (const r of runs) {
    const { claimId, ...shown } = r;
    report.push({
      ...shown,
      startedAt: r.startedAt ?? null,
      finishedAt: new Date(r.finishedAt).toISOString(),
      ...(finished?.ok === true ? {} : { warning: `Could not record the outcome: ${finished?.error}. The claim lapses at its deadline.` }),
    });
  }
  if (finished?.ok !== true || !runs.some((r) => r.outcome !== "refused-busy")) return withBringUp(result, report);

  // Re-read links (the invalidated ones are stale now) and decide again on fresh evidence.
  patch = await refreshPatch(config, finished.state);
  const refreshed = await decideWith("acquire", { config, options, repo, patch });
  // The initial decision may already have committed a lease change before the hooks ran.
  if (result.droppedStartedBoxes?.length) {
    refreshed.droppedStartedBoxes = [...result.droppedStartedBoxes, ...(refreshed.droppedStartedBoxes ?? [])];
    refreshed.cleanup = result.cleanup;
  }
  return withBringUp(refreshed, report);
}

function withBringUp(result, report) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  return { ...result, bringUp: report };
}

// ----------------------------------------------------------------------------------------------------------------
// t3-swarm: locating its CLI and keeping its env: cooldowns in step with the router's
//
// The router never writes swarm's health.json itself: it runs swarm's own cooldown and clear-cooldown commands,
// which take swarm's lock. Each step is best-effort and bounded, and only runs when health.json exists (a swarm is
// in use on this machine); its outcome is reported as swarmSync and never changes ok.

const SWARM_TIMEOUT_MS = 15_000;
const SIBLING_SWARM_SCRIPT = path.resolve(path.dirname(SCRIPT_PATH), "../../t3-swarm/scripts/swarm.mjs");

/**
 * The swarm CLI and config to use: --swarm-script, else scriptPath in $T3_SWARM_HOME/config.json, else this
 * skill's sibling t3-swarm/scripts/swarm.mjs. Config: --swarm-config, else $T3_SWARM_HOME/config.json when present.
 * Returns { home, script (absolute or null), config (absolute or null), problem? }.
 */
function resolveSwarm(options = {}) {
  const home = store.resolveSwarmHome();
  const defaultConfig = path.join(home, "config.json");
  const saved = readJsonFile(defaultConfig);
  const config = options.swarmConfig ? path.resolve(options.swarmConfig) : fs.existsSync(defaultConfig) ? defaultConfig : null;
  if (options.swarmConfig && !fs.existsSync(config)) return { home, script: null, config, problem: `--swarm-config ${config} does not exist.` };
  if (options.swarmScript) {
    const script = path.resolve(options.swarmScript);
    return fs.existsSync(script) ? { home, script, config } : { home, script: null, config, problem: `--swarm-script ${script} does not exist.` };
  }
  const candidates = [typeof saved?.scriptPath === "string" && path.isAbsolute(saved.scriptPath) ? saved.scriptPath : null, SIBLING_SWARM_SCRIPT];
  const script = candidates.find((p) => p && fs.existsSync(p)) ?? null;
  return script ? { home, script, config } : { home, script: null, config, problem: "No swarm.mjs found: pass --swarm-script, or set scriptPath in the swarm config." };
}

/** Run swarm.mjs with fixed arguments (no shell) and parse its one JSON object. */
function runSwarm(swarm, args, input) {
  const p = spawnSync(process.execPath, [swarm.script, ...args, ...(swarm.config ? ["--config", swarm.config] : [])], {
    input: input ?? "",
    encoding: "utf8",
    timeout: SWARM_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (p.error) return { ok: false, error: `swarm ${args[0]} did not run: ${errorMessage(p.error)}` };
  let json = null;
  try {
    json = JSON.parse(p.stdout);
  } catch {
    // reported below
  }
  if (p.status !== 0 || !json || json.ok === false) {
    return { ok: false, error: `swarm ${args.slice(0, 2).join(" ")} failed (exit ${p.status ?? p.signal})${json?.error ? `: ${String(json.error).slice(0, 300)}` : ""}.` };
  }
  return { ok: true, json };
}

/**
 * Mirror a router cooldown into swarm (env:<label> until the same time), or clear it there (env:<label> and
 * env:<environmentId>). Returns the swarmSync report.
 */
function syncSwarmCooldown(config, label, untilIso) {
  const swarm = resolveSwarm();
  const health = store.swarmHealthPath(swarm.home);
  if (!fs.existsSync(health)) return { skipped: `No swarm health store at ${health}.` };
  if (!swarm.script) return { ok: false, error: swarm.problem, manual: untilIso ? `swarm cooldown env:${label} --until ${untilIso}` : `swarm clear-cooldown env:${label}` };
  if (untilIso) {
    const r = runSwarm(swarm, ["cooldown", `env:${label}`, "--until", untilIso, "--reason", "box-router"]);
    return r.ok ? { ok: true, set: [`env:${label}`], until: untilIso } : { ok: false, error: r.error, manual: `swarm cooldown env:${label} --until ${untilIso}` };
  }
  const active = store.readSwarmEnvCooldowns(swarm.home);
  const envId = config.machines?.[label]?.environmentId;
  const keys = [`env:${label}`, ...(envId ? [`env:${envId}`] : [])].filter((k) => Object.prototype.hasOwnProperty.call(active, k));
  const cleared = [];
  for (const key of keys) {
    const r = runSwarm(swarm, ["clear-cooldown", key]);
    if (!r.ok) return { ok: false, error: r.error, cleared, manual: `swarm clear-cooldown ${key}` };
    cleared.push(key);
  }
  return { ok: true, cleared };
}

function withSwarmSync(result, sync) {
  if (!result || typeof result !== "object" || result.ok !== true || !sync) return result;
  return { ...result, swarmSync: sync };
}

// ----------------------------------------------------------------------------------------------------------------
// Commands

// done: decide, then append the released slot to history.jsonl and, for unreachable, cool the box in swarm too.
async function cmdDone(config, options) {
  let record = null;
  const result = await transaction(config, (state, now) => {
    const out = engine.decide("done", { config, state, options, now, newId });
    if (out.result?.released === true) record = engine.doneHistoryRecord(options.slot, state.slots[options.slot], options.outcome, now);
    return out;
  });
  if (record && result?.ok === true) store.appendHistory(HOME, record);
  if (result?.ok === true && result.cooldownUntil && result.label) return withSwarmSync(result, syncSwarmCooldown(config, result.label, result.cooldownUntil));
  return result;
}

// report, cooldown and clear-cooldown: decide, then mirror the outcome into swarm's env:<label> cooldown.
async function cmdCooldownCommand(command, config, options) {
  const result = await decideWith(command, { config, options, repo: null, patch: null });
  if (result?.ok !== true) return result;
  return withSwarmSync(result, syncSwarmCooldown(config, result.label, command === "clear-cooldown" ? null : result.cooldownUntil));
}

async function loadConfigOrError() {
  try {
    return { config: await store.loadConfig(HOME) };
  } catch (e) {
    return { error: { ok: false, error: errorMessage(e), home: HOME, hint: "Run init, then doctor." } };
  }
}

/** defaults.maxParallelWorkers from the swarm config in use (resolveSwarm), else swarm's default of 4. */
function swarmMaxParallel(configPath = path.join(store.resolveSwarmHome(), "config.json")) {
  const n = Number(readJsonFile(configPath)?.defaults?.maxParallelWorkers);
  return Number.isInteger(n) && n > 0 ? n : 4;
}

async function cmdObserve(config) {
  const text = await readStdin();
  if (!text.trim()) throw new UsageError("observe expects a JSON array of records on stdin.");
  const records = facts.normalizeObservationRecords(parseJsonInput(text, "observe input"));
  const problem = observationRecordsProblem(records);
  if (problem) return { ok: false, error: problem };
  return transaction(config, (state, now) => {
    const accepted = facts.applyObservationsDetailed(config, state, records, now);
    // A links record also refreshes the discovered-links cache, so boxes linked but not configured show up in
    // unprofiledBoxes without the t3 CLI.
    const next = accepted.links ? profile.recordDiscovered(accepted.state, profile.discoveryEnvelope("agent", accepted.links, now, linkTtlMs(config))) : accepted.state;
    return { state: next, result: { ok: true, updated: accepted.updated } };
  });
}

function cmdProbe(options) {
  return { ok: true, ...probeMachine({ attestations: options.attest || {} }) };
}

// apply-probe: validate the report outside the lock, then re-read the user's raw config.json, merge only the
// profile (or add the new machine), validate the whole result and write it atomically, all inside one state-lock
// transaction so two apply-probe runs never lose each other's write. Errors name fields, never input values.
async function cmdApplyProbe(options) {
  const text = await readStdin();
  if (!text.trim()) throw new UsageError("apply-probe expects the probe report (JSON) on stdin.");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON.parse messages quote the input; do not echo it.
    return { ok: false, error: "The probe report on stdin is not valid JSON." };
  }
  const checked = profile.sanitizeProbe(raw);
  if (!checked.ok) return { ok: false, error: checked.error, fields: checked.fields };
  const loaded = await loadConfigOrError();
  if (loaded.error) return loaded.error;
  const configPath = store.homePaths(HOME).config;
  return transaction(loaded.config, (state, now) => {
    let current;
    try {
      current = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {
      return { result: { ok: false, error: `Could not read ${configPath} as JSON. Run doctor.` } };
    }
    const merged = profile.mergeProbeIntoRawConfig(current, { target: options.target, environmentId: options.environmentId, probe: checked.probe, now });
    if (!merged.ok) return { result: merged };
    const v = store.validateConfig(merged.config);
    if (!v.ok) return { result: { ok: false, error: "The merged config would be invalid; nothing was written.", errors: v.errors } };
    try {
      store.atomicWrite(configPath, store.serialize(merged.config));
    } catch (e) {
      return { result: { ok: false, error: `Failed writing ${configPath}: ${errorMessage(e)}` } };
    }
    const entry = options.target === "local" ? v.config.local : v.config.machines[options.target];
    return {
      result: {
        ok: true,
        label: options.target,
        environmentId: merged.environmentId,
        created: merged.created,
        profile: entry.profile,
        effective: { tags: entry.tags, priority: entry.priority, maxConcurrent: entry.maxConcurrent },
        preserved: merged.preserved,
        ...(checked.ignored ? { ignoredFields: checked.ignored } : {}),
        ...(merged.created ? { next: "Run doctor to check the new box." } : {}),
        warnings: v.warnings,
      },
    };
  });
}

async function cmdDiscover() {
  const loaded = await loadConfigOrError();
  const config = loaded.config ?? { version: 1, defaults: {}, local: {}, machines: {}, repos: {} };
  const text = await readStdin({ idleMs: 1500 });
  let records;
  if (text.trim()) {
    const parsed = facts.normalizeObservationRecords(parseJsonInput(text, "discover input"));
    records = Array.isArray(parsed) ? parsed : [parsed];
    const problem = observationRecordsProblem(records);
    if (problem) return { ok: false, error: problem };
    if (records.some((r) => r.tool !== "t3_environment_links")) return { ok: false, error: "discover reads only t3_environment_links records." };
  }
  return facts.discover(config, records ? { records } : undefined);
}

function policyLineFor(config, options, repo, swarm) {
  const scriptPath = typeof config.scriptPath === "string" && path.isAbsolute(config.scriptPath) ? config.scriptPath : SCRIPT_PATH;
  const maxParallel = options.maxParallel ?? swarmMaxParallel(swarm.config ?? undefined);
  return renderPolicyLine({ config, runId: options.run, scriptPath, maxParallel, repo, swarmScriptPath: swarm.script, swarmConfigPath: swarm.config });
}

async function cmdPolicyLine(config, options, repo) {
  const swarm = resolveSwarm(options);
  if (swarm.problem && (options.swarmScript || options.swarmConfig)) return { ok: false, error: swarm.problem };
  const out = { ok: true, text: policyLineFor(config, options, repo, swarm) };
  const warnings = [];
  if (!swarm.script) warnings.push(`${swarm.problem} Swarm commands in the text use the bare name swarm.mjs.`);
  const snap = await snapshot(config);
  if (!snapshotOrError(snap)) {
    const lease = snap.state.leases?.[options.run];
    if (!lease || !(ts(lease.expiresAt) > snap.now)) {
      warnings.push(`Run ${options.run} holds no lease. Leads can still place locally; acquire boxes first for remote work.`);
    }
  }
  if (warnings.length) out.warnings = warnings;
  return out;
}

// acquire --pending-ok: a cold cache is an expected state, not a failure. The default stays ok: false, exit 1.
function pendingOkResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) || result.ok !== false || !result.needsObservation) return result;
  const { ok, error, pending, ...rest } = result;
  return { ok: true, pending: true, ...rest, pendingMachines: pending ?? [], note: error };
}

/**
 * swarm-setup: the Coordinator's one step. acquire (with bring-up); on a cold cache answer needs_observation (ok,
 * exit 0) so the caller observes and runs it again. With fresh facts: build the register payload in memory, pass
 * it to `swarm boxes register` on stdin (never an empty or error payload), and render the policy line.
 */
async function cmdSwarmSetup(config, options, repo) {
  const swarm = resolveSwarm(options);
  if (!swarm.script || (options.swarmConfig && swarm.problem)) return { ok: false, status: "no_swarm", error: swarm.problem };
  const run = options.run;
  const acquired = await acquireWithBringUp({ config, options, repo });
  const extras = (r) => ({
    ...(r?.bringUp ? { bringUp: r.bringUp } : {}),
    ...(r?.droppedStartedBoxes ? { droppedStartedBoxes: r.droppedStartedBoxes, cleanup: r.cleanup } : {}),
    unprofiledBoxes: r?.unprofiledBoxes ?? [],
  });
  const needsObservation = (r) => ({ ok: true, status: "needs_observation", run, needsObservation: r.needsObservation, pending: r.pending ?? [], observe: engine.OBSERVE_COMMAND, ...extras(r) });
  if (acquired?.needsObservation) return needsObservation(acquired);
  if (acquired?.ok !== true) return { ...acquired, status: "no_boxes", run };

  const payload = await decideWith("register-payload", { config, options: { run }, repo, patch: null });
  if (!Array.isArray(payload)) return payload?.needsObservation ? needsObservation({ ...payload, ...extras(acquired) }) : { ...payload, ok: false, status: "register_failed", run };
  if (!payload.length) return { ok: false, status: "register_failed", run, error: "The leased boxes gave an empty registration; nothing was registered." };
  const reg = runSwarm(swarm, ["boxes", "register", "--run", run, "-"], JSON.stringify(payload));
  if (!reg.ok) return { ok: false, status: "register_failed", run, machines: acquired.machines, error: reg.error };
  return {
    ok: true,
    status: "ready",
    run,
    machines: acquired.machines,
    registered: reg.json,
    policyLine: policyLineFor(config, options, repo, swarm),
    errors: acquired.errors ?? [],
    ...(acquired.shortfall ? { shortfall: acquired.shortfall } : {}),
    expiresAt: acquired.expiresAt,
    swarm: { script: swarm.script, config: swarm.config },
    ...extras(acquired),
  };
}

async function cmdAdvise(options) {
  const configPath = store.homePaths(HOME).config;
  if (!fs.existsSync(configPath)) {
    return {
      ok: true,
      configured: false,
      recommend: "local",
      ready: true,
      action: "stay_local",
      machine: { label: "local", remote: false },
      blockers: [],
      note: "t3-box-router is not configured on this machine; continue locally and run setup only if the user asks.",
      next: "Continue locally.",
    };
  }
  const loaded = await loadConfigOrError();
  if (loaded.error) return loaded.error;
  const { config } = loaded;
  checkKnownLabels("advise", options, config);
  const now = Date.now();
  const state = reapBringUps(store.readState(HOME, config, now), now);
  const patch = await refreshPatch(config, state);
  const clean = cleanPatch(patch);
  const mergedNow = Date.now();
  let merged = facts.mergeFactPatch(config, state, clean, mergedNow);
  if (clean?.[profile.DISCOVERY_PATCH_KEY]) merged = profile.recordDiscovered(merged, clean[profile.DISCOVERY_PATCH_KEY]);
  const externalCooldowns = store.readSwarmEnvCooldowns(store.resolveSwarmHome(), mergedNow);
  const repo = currentRepoKey();
  const git = inspectGitState();
  const { result } = engine.decide("advise", {
    config,
    state: merged,
    options: { ...options, git },
    repo,
    now: mergedNow,
    externalCooldowns,
  });
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const unprofiledBoxes = profile.unprofiledBoxes({ config, state: merged, now: mergedNow, proposeLabel: facts.proposeLabel });
  return { ...result, unprofiledBoxes };
}

async function cmdDoctor(config, options, repo, patch) {
  const result = await decideWith("doctor", { config, options, repo, patch });
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const hooks = [];
  for (const [label, m] of Object.entries(config.machines || {})) {
    if (m?.bringUp === undefined) continue;
    const problem = hookArgvProblem(m.bringUp);
    hooks.push({
      label,
      ok: !problem,
      timeoutMs: hookTimeoutMs(config, m),
      retryMinutes: retryWindowMs(config) / 60_000,
      ...(problem ? { problem } : { note: "Runs only at acquire. The hook must run the operator's idle check and exit 75 when busy." }),
    });
  }
  const lifecycleHooks = lifecycle.doctorLifecycle(config, hookArgvProblem);
  return {
    ...result,
    router: {
      home: HOME,
      scriptPath: SCRIPT_PATH,
      node: process.versions.node,
      repo,
      ...(patch?.__error ? { linkRefreshError: patch.__error } : {}),
      ...(hooks.length ? { bringUp: hooks } : {}),
      ...(lifecycleHooks.length ? { lifecycle: lifecycleHooks } : {}),
    },
  };
}

async function main(argv) {
  const { command, options } = parseArgv(argv);
  if (command === "help") return helpPayload(options.args[0]);
  if (command === "init") {
    const text = await readStdin({ idleMs: 1500 });
    return store.init(HOME, text.trim() ? parseJsonInput(text, "Confirmed config") : undefined);
  }
  if (command === "discover") return cmdDiscover();
  if (command === "probe") return cmdProbe(options);
  if (command === "apply-probe") return cmdApplyProbe(options);
  if (command === "advise") return cmdAdvise(options);

  const loaded = await loadConfigOrError();
  if (loaded.error) return loaded.error;
  const { config } = loaded;
  checkKnownLabels(command, options, config);
  checkBranchFlags(options);

  if (command === "observe") return cmdObserve(config);
  const repo = REPO_COMMANDS.has(command) ? currentRepoKey() : null;
  if (command === "policy-line") return cmdPolicyLine(config, options, repo);
  if (command === "acquire") {
    const result = await acquireWithBringUp({ config, options, repo });
    return options.pendingOk ? pendingOkResult(result) : result;
  }
  if (command === "swarm-setup") return cmdSwarmSetup(config, options, repo);
  if (command === "release" || command === "keep-alive") {
    let releasedSlots = [];
    if (command === "release" && options.releaseSlots) {
      const records = [];
      await transaction(config, (state, now) => {
        const nextSlots = { ...(state.slots || {}) };
        for (const [id, slot] of Object.entries(nextSlots)) {
          if (slot?.run !== options.run) continue;
          records.push(engine.doneHistoryRecord(id, slot, "failed", now));
          releasedSlots.push(id);
          delete nextSlots[id];
        }
        return { state: { ...state, slots: nextSlots }, result: { ok: true } };
      });
      for (const rec of records) store.appendHistory(HOME, rec);
    }
    const deps = {
      transaction: (fn) => transaction(config, fn),
      decide: (state, now) => engine.decide("release", { config, state, options, now }),
      newId,
      runHook,
      hookArgvProblem,
      claimDeadline,
    };
    const res = command === "release" ? await lifecycle.releaseWithTearDown(deps, { config, options }) : await lifecycle.keepAlive(deps, { config, options });
    return releasedSlots.length && res && typeof res === "object" ? { ...res, releasedSlots } : res;
  }
  if (command === "handoff" || command === "fetch") {
    const deps = { snapshot: () => snapshot(config), runHook, hookArgvProblem, cwd: process.cwd() };
    return lifecycle.transfer(deps, { config, options, hook: command, repo: currentRepoKey() });
  }

  let patch = null;
  if (REFRESH_COMMANDS.has(command)) {
    const snap = await snapshot(config);
    const err = snapshotOrError(snap);
    if (err) return err;
    patch = await refreshPatch(config, snap.state);
  }
  if (command === "doctor") return cmdDoctor(config, options, repo, patch);
  if (command === "done") return cmdDone(config, options);
  if (["report", "cooldown", "clear-cooldown"].includes(command)) return cmdCooldownCommand(command, config, options);
  const engineCmd = command === "status" ? "list" : command;
  const result = await decideWith(engineCmd, { config, options, repo, patch });
  return command === "place" ? lifecycle.annotatePlacement(config, result) : result;
}

main(process.argv.slice(2)).then(emit, (e) => {
  emit(e.result ?? { ok: false, error: errorMessage(e), ...(e instanceof UsageError ? { usage: true } : {}) });
});
