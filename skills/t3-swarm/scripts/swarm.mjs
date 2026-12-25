#!/usr/bin/env node
/**
 * t3-swarm router & state CLI (zero external dependencies, Node 18+).
 *
 * Manages:
 *   - Machine-local config (~/.t3/swarm/config.json) + opt-in safe project override (.t3-swarm.json)
 *   - Locked, atomic cooldowns & weighted round-robin credits (~/.t3/swarm/health.json). A cooldown key can
 *     name a provider, a billing bucket, one model (`provider:model` or bare model id), or a `*` glob of those.
 *   - Quota weights (config `weights`): smooth weighted round-robin (nginx) per worker tier, so each bucket
 *     gets work in proportion to its weight; optional weighted Lead selection that sticks to a run.
 *   - Single-file run state ledgers (~/.t3/swarm/runs/<run-id>.md) with a Status line that gates `finish`
 *   - Lead failover selection (falling back to the heavy worker pool) & tier:depth worker routing with
 *     the Lead's bucket weighted down
 *   - Usage probes (swarm-usage.mjs): real remaining quota from each provider's CLI (Antigravity, Codex, Claude)
 *   - Optional user quota hook (~/.t3/swarm/hooks.mjs -> export async function checkQuota(...))
 */

import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireLock, releaseLock, withLockSync } from "./swarm-lock.mjs";
import { OUTCOMES, applyOutcome, decayFactor, decayTable, normalizeOutcome, appendHistory } from "./swarm-outcomes.mjs";
import { readRouter, routerCooldown, activeLease, routerScript, routerPlace, routerDone, routerRelease, routerReleaseRun } from "./swarm-router.mjs";
import { draftConfigFromCapabilities } from "./swarm-setup.mjs";
import {
  acpBridgeAvailable,
  callAcpMcp,
  parseLeadSpecs,
  slugFromRunId,
  validateEveryMs,
  buildStatusPrompt,
  readScheduleMeta,
  writeScheduleMeta,
  removeScheduleMeta,
} from "./swarm-schedule.mjs";
import {
  DEFAULT_STALL_MINUTES,
  DEFAULT_LAND_STALL_MINUTES,
  DEFAULT_SLOW_MINUTES,
  DEFAULT_SINCE_MINUTES,
  DEFAULT_WATCHDOG_EVERY_MS,
  readWorkerRecords,
  updateWorkerRecords,
  findRunForSlot,
  routerWorkerBranch,
  ledgerRowsBySlot,
  gitRoot,
  fetchRun,
  refTimes,
  runRefs,
  landedSince,
  lastLanded,
  localWorktrees,
  worktreeActivity,
  localJobs,
  probeBox,
  classifyWorker,
  judgeRun,
  parseEta,
  tickDecision,
  buildWatchdogPrompt,
} from "./swarm-watch.mjs";
import { probedProviders, probeEnabled, probeSource, readUsage, exhaustion, exhaustedWindows, groupsFor, summarize as summarizeUsage } from "./swarm-usage.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..");
const REFERENCES_DIR = path.join(SKILL_DIR, "references");

const SWARM_HOME = process.env.T3_SWARM_HOME || path.join(os.homedir(), ".t3", "swarm");
const DEFAULT_CONFIG_PATH = path.join(SWARM_HOME, "config.json");
const HEALTH_PATH = path.join(SWARM_HOME, "health.json");
const LOCK_PATH = path.join(SWARM_HOME, "health.lock");
const RUNS_DIR = path.join(SWARM_HOME, "runs");
const ARCHIVE_DIR = path.join(SWARM_HOME, "archive");
const HOOKS_PATH = path.join(SWARM_HOME, "hooks.mjs");
const HISTORY_PATH = path.join(SWARM_HOME, "history.jsonl");
const USAGE_PATH = path.join(SWARM_HOME, "usage.json");

const DEPTH_ORDER = ["low", "medium", "high", "deep"];
const VALID_TIERS = ["heavy", "balanced", "fast"];
const KNOWN_COMMANDS = new Set([
  "help",
  "doctor",
  "status",
  "init",
  "finish",
  "goal-check",
  "pick-lead",
  "pick-worker",
  "pick-workers",
  "post",
  "board",
  "cooldown",
  "clear-cooldown",
  "boxes",
  "report",
  "clear-outcomes",
  "status-schedule",
  "dispatched",
  "watchdog",
  "render-brief",
  "draft-config",
  "_refresh-usage",
]);
const DEFAULT_BUCKET_ALIASES = {
  "openai-codex": "codex",
};
const MAX_COOLDOWN_MINUTES = 10080; // 7 days
const DEFAULT_STATUS_UPDATE_MINUTES = 30;
const MAX_STATUS_UPDATE_MINUTES = 1440; // 24 hours
const HEALTH_LOCK_TIMEOUT_MS = Number(process.env.T3_SWARM_LOCK_TIMEOUT_MS) > 0 ? Number(process.env.T3_SWARM_LOCK_TIMEOUT_MS) : 30_000;

const DEFAULT_QUOTA_SKIP_HOURS = 4;
const LEAD_AUTO_FAILOVER_MS = 5 * 60_000; // a Lead that hits quota this soon after dispatch did no real work
const WAVE_TTL_MS = 2 * 3_600_000;
// A model the provider doesn't advertise (T3 refused the dispatch) stays out of picks this long, and doctor
// flags it for a week, so a stale config entry costs one refused dispatch instead of dozens.
const UNAVAILABLE_HOURS = 24;
const UNAVAILABLE_MEMORY_MS = 7 * 86_400_000;
const NOT_ADVERTISED_RE = /not advertised|(?:unknown|unsupported|invalid) model|no such model|model\b[^.;]{0,60}\b(?:is not|isn't|not) (?:found|available|supported|offered)/i;
const STALE_RUN_MS = 24 * 3_600_000;

// The optional user quota hook (~/.t3/swarm/hooks.mjs). Its failures never block a pick (fail open, so
// orchestration can't wedge on a broken hook), but they are never silent either: a load failure is kept in
// `hookError` (doctor reports it) and each runtime failure lands in `hookWarnings` on the pick output.
let cachedHooks = undefined;
let hookError = null;
const hookWarnings = [];
async function loadHooks() {
  if (cachedHooks !== undefined) return cachedHooks;
  if (!fs.existsSync(HOOKS_PATH)) {
    cachedHooks = null;
    return null;
  }
  try {
    cachedHooks = await import(pathToFileURL(HOOKS_PATH).href);
    return cachedHooks;
  } catch (err) {
    cachedHooks = null;
    hookError = { phase: "load", path: HOOKS_PATH, message: err instanceof Error ? err.message : String(err) };
    hookWarnings.push(`hooks.mjs failed to load (${hookError.message}); quota checks are off until it's fixed.`);
    return null;
  }
}

// Usage probes (swarm-usage.mjs): a provider's real remaining quota, fetched before the health lock and read
// synchronously inside it. A model whose quota group is exhausted is skipped until that window refreshes.
const usageSnapshots = {};
const numDefault = (v, d) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
const usageMinRemaining = (config = activeConfig) => numDefault(config?.defaults?.usageMinRemaining, 0.02);
const usageTtlMs = (config = activeConfig) => numDefault(config?.defaults?.usageTtlMinutes, 5) * 60_000;
const usageStaleMs = (config = activeConfig) => numDefault(config?.defaults?.usageStaleMinutes, 30) * 60_000;
const transientQuotaMinutes = (config = activeConfig) => numDefault(config?.defaults?.transientQuotaMinutes, 15);

function spawnUsageRefresh(providers, configPath) {
  if (!providers.length) return;
  try {
    const args = [SCRIPT_PATH, "_refresh-usage", "--providers", providers.join(",")];
    if (configPath) args.push("--config", configPath);
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", env: process.env });
    child.unref();
  } catch {
    // best-effort background refresh
  }
}

async function prefetchUsage(config, { force = [], sync = false, configPath = null } = {}) {
  const used = new Set(configuredEntries(config).map(({ entry }) => entry.provider));
  const providers = probedProviders().filter((p) => used.has(p) && probeEnabled(config, p));
  if (!providers.length) return;
  const freshFlag = cliFlags.fresh === true;
  const effectiveForce = freshFlag ? providers : force;
  const staleTtlMs = sync || freshFlag || effectiveForce.length ? 0 : usageStaleMs(config);
  const snaps = await readUsage(providers, {
    cacheFile: USAGE_PATH,
    ttlMs: usageTtlMs(config),
    staleTtlMs,
    minRemaining: usageMinRemaining(config),
    force: effectiveForce,
    onStale: (staleProviders) => spawnUsageRefresh(staleProviders, configPath),
  });
  for (const [provider, snap] of Object.entries(snaps)) {
    usageSnapshots[provider] = snap;
    if (!snap.ok) hookWarnings.push(`The ${provider} usage probe failed (${snap.error}); its quota isn't checked until it works.`);
  }
}

const usageNote = (ex) =>
  `usage:${ex.group} ${ex.exhausted.map((w) => `${w.window} ${Math.round(w.remaining * 100)}%`).join(", ")}${ex.resetAt ? ` until ${ex.resetAt}` : ""}`;

async function checkQuota(provider, model, bucket) {
  const ex = exhaustion(usageSnapshots[provider], model, usageMinRemaining());
  if (ex) return { available: false, reason: usageNote(ex) };
  const hooks = await loadHooks();
  if (hooks && typeof hooks.checkQuota === "function") {
    try {
      const res = await hooks.checkQuota(provider, model, bucket);
      if (res && typeof res.available === "boolean") return res;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      hookError ||= { phase: "checkQuota", path: HOOKS_PATH, message };
      hookWarnings.push(`checkQuota(${provider}, ${model}, ${bucket}) threw: ${message}. Treated as available.`);
    }
  }
  return { available: true };
}
// The config the current command loaded (for pruning windows read while health.json is loaded).
let activeConfig = null;
function quotaSkipHours(config = activeConfig) {
  const h = config?.defaults?.quotaSkipHours;
  return typeof h === "number" && Number.isFinite(h) && h >= 0 ? h : DEFAULT_QUOTA_SKIP_HOURS;
}
const quotaSkipMs = (config) => quotaSkipHours(config) * 3_600_000;

const withHookWarnings = (payload) => (hookWarnings.length ? { ...payload, hookWarnings: [...new Set(hookWarnings)] } : payload);

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function out(obj, exitCode = 0, { compact = false } = {}) {
  process.stdout.write((compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2)) + "\n");
  process.exitCode = exitCode;
}

// Serialize writers of one file (several Leads post to a run's board at once). Token-checked directory
// lock: a live owner is never broken; one whose PID is gone is (swarm-lock.mjs).
function withFileLock(filePath, fn) {
  return withLockSync(`${filePath}.lock`, fn, { timeoutMs: 10_000 });
}

function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

function loadHealthLocked() {
  const exists = fs.existsSync(HEALTH_PATH);
  let raw = "{}";
  if (exists) {
    try {
      raw = fs.readFileSync(HEALTH_PATH, "utf8");
    } catch (err) {
      return { ok: false, error: `Failed reading ${HEALTH_PATH}: ${err.message}` };
    }
  }
  let health;
  try {
    health = JSON.parse(raw);
    if (!health || typeof health !== "object") throw new Error("Not a JSON object");
  } catch (err) {
    const backup = `${HEALTH_PATH}.corrupt.${Date.now()}`;
    try {
      fs.copyFileSync(HEALTH_PATH, backup);
    } catch {
      // best effort backup
    }
    return {
      ok: false,
      status: "corrupt_health",
      error: `Corrupt health.json (${err.message}). Backed up to ${backup}. Fix or remove ${HEALTH_PATH} to continue.`,
      backupPath: backup,
    };
  }

  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  health.cooldowns = isObj(health.cooldowns) ? health.cooldowns : {};
  health.credits = isObj(health.credits) ? health.credits : {};
  health.credits.workers = isObj(health.credits.workers) ? health.credits.workers : {};
  health.credits.leads = isObj(health.credits.leads) ? health.credits.leads : {};
  health.credits.envs = isObj(health.credits.envs) ? health.credits.envs : {};
  health.leadPicks = isObj(health.leadPicks) ? health.leadPicks : {};
  health.outcomes = isObj(health.outcomes) ? health.outcomes : {};
  health.recentQuotaErrors = isObj(health.recentQuotaErrors) ? health.recentQuotaErrors : {};
  health.activeWaves = isObj(health.activeWaves) ? health.activeWaves : {};
  health.directSlots = Array.isArray(health.directSlots) ? health.directSlots : [];
  health.unavailable = isObj(health.unavailable) ? health.unavailable : {};

  const now = Date.now();
  let mutated = false;
  // Recent quota errors steer Lead picks away from a bucket for defaults.quotaSkipHours (default 4)
  for (const [bucket, e] of Object.entries(health.recentQuotaErrors)) {
    if (!e?.at || !(now - Date.parse(e.at) < quotaSkipMs())) {
      delete health.recentQuotaErrors[bucket];
      mutated = true;
    }
  }
  // In-flight wave picks expire after 2 hours even if nobody reported them
  for (const [key, list] of Object.entries(health.activeWaves)) {
    const live = Array.isArray(list) ? list.filter((w) => w?.at && now - Date.parse(w.at) < WAVE_TTL_MS) : [];
    if (live.length !== (Array.isArray(list) ? list.length : -1)) mutated = true;
    if (live.length) health.activeWaves[key] = live;
    else delete health.activeWaves[key];
  }
  // Direct router slot bookings expire at their recorded expiresAt (or 180m fallback)
  const liveDirect = health.directSlots.filter((s) => {
    if (!s?.id) return false;
    if (s.expiresAt && Number.isFinite(Date.parse(s.expiresAt))) return Date.parse(s.expiresAt) > now;
    return s.at && now - Date.parse(s.at) < 180 * 60_000;
  });
  if (liveDirect.length !== health.directSlots.length) {
    health.directSlots = liveDirect;
    mutated = true;
  }
  // Plain round-robin cursors were replaced by weighted credits
  if ("cursors" in health) {
    delete health.cursors;
    mutated = true;
  }
  // Forget per-run Lead picks after 7 days
  for (const [runId, pick] of Object.entries(health.leadPicks)) {
    if (!pick?.at || now - Date.parse(pick.at) > MAX_COOLDOWN_MINUTES * 60_000) {
      delete health.leadPicks[runId];
      mutated = true;
    }
  }
  for (const [id, u] of Object.entries(health.unavailable)) {
    if (!u?.at || now - Date.parse(u.at) > UNAVAILABLE_MEMORY_MS) {
      delete health.unavailable[id];
      mutated = true;
    }
  }
  // Auto-prune expired cooldowns
  for (const [key, entry] of Object.entries(health.cooldowns)) {
    if (!entry?.until || Date.parse(entry.until) <= now) {
      delete health.cooldowns[key];
      mutated = true;
    }
  }
  return { ok: true, health, mutated };
}

// health.json is read-modify-written under LOCK_PATH. The wait is long because a holder may run a quota hook
// or a `box-router place` call; a dead holder is broken at once, a live one never.
async function withHealth(fn) {
  const token = acquireLock(LOCK_PATH, { timeoutMs: HEALTH_LOCK_TIMEOUT_MS });
  try {
    const loaded = loadHealthLocked();
    if (!loaded.ok) return loaded;
    const { health, mutated } = loaded;
    const result = await fn(health);
    if (result?.save || mutated) {
      atomicWriteJson(HEALTH_PATH, health);
    }
    return result?.payload ?? { ok: true };
  } finally {
    releaseLock(LOCK_PATH, token);
  }
}

function findGitRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findProjectOverride(startDir) {
  const gitRoot = findGitRoot(startDir);
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, ".t3-swarm.json");
    if (fs.existsSync(candidate)) return candidate;
    if (gitRoot && dir === gitRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function sanitizeOverrideEntry(entry, allowedProviders) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.provider !== "string" || typeof entry.model !== "string") return null;
  if (!allowedProviders.has(entry.provider)) return null;
  // Strip unsafe fields (staticOptions, depthOption, depthMap) from untrusted repo overrides
  const clean = { provider: entry.provider, model: entry.model };
  if (typeof entry.bucket === "string") clean.bucket = entry.bucket;
  if (typeof entry.maxDepth === "string" && DEPTH_ORDER.includes(entry.maxDepth)) {
    clean.maxDepth = entry.maxDepth;
  }
  return clean;
}

function loadConfig(explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      return { ok: false, status: "unconfigured", configPath: resolved, configSource: "explicit" };
    }
    try {
      const config = JSON.parse(fs.readFileSync(resolved, "utf8"));
      return { ok: true, configPath: resolved, configSource: "explicit", config, projectOverridePath: null };
    } catch (err) {
      return { ok: false, status: "invalid_config", configPath: resolved, error: err.message };
    }
  }

  if (!fs.existsSync(DEFAULT_CONFIG_PATH)) {
    return {
      ok: false,
      status: "unconfigured",
      configPath: DEFAULT_CONFIG_PATH,
      configSource: "global",
    };
  }

  let globalConfig;
  try {
    globalConfig = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, "utf8"));
  } catch (err) {
    return {
      ok: false,
      status: "invalid_config",
      configPath: DEFAULT_CONFIG_PATH,
      error: err.message,
    };
  }

  // Only honor repo .t3-swarm.json when explicitly opted in via global config
  const projectOverridePath =
    globalConfig?.allowProjectOverride === true ? findProjectOverride(process.cwd()) : null;

  if (!projectOverridePath) {
    return {
      ok: true,
      configPath: DEFAULT_CONFIG_PATH,
      configSource: "global",
      config: globalConfig,
      projectOverridePath: null,
    };
  }

  let overrideCfg;
  try {
    overrideCfg = JSON.parse(fs.readFileSync(projectOverridePath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      status: "invalid_project_override",
      configPath: projectOverridePath,
      error: err.message,
    };
  }

  const allowedProviders = new Set(Object.keys(globalConfig.providers || {}));
  for (const l of globalConfig.leads || []) if (l?.provider) allowedProviders.add(l.provider);
  for (const tier of VALID_TIERS) {
    for (const w of globalConfig.workers?.[tier] || []) if (w?.provider) allowedProviders.add(w.provider);
  }

  const merged = structuredClone(globalConfig);
  if (Array.isArray(overrideCfg.leads)) {
    const safeLeads = overrideCfg.leads
      .map((e) => sanitizeOverrideEntry(e, allowedProviders))
      .filter(Boolean);
    if (safeLeads.length > 0) merged.leads = safeLeads;
  }
  if (overrideCfg.workers && typeof overrideCfg.workers === "object") {
    for (const tier of VALID_TIERS) {
      if (Array.isArray(overrideCfg.workers[tier])) {
        const safeWorkers = overrideCfg.workers[tier]
          .map((e) => sanitizeOverrideEntry(e, allowedProviders))
          .filter(Boolean);
        if (safeWorkers.length > 0) merged.workers[tier] = safeWorkers;
      }
    }
  }

  return {
    ok: true,
    configPath: DEFAULT_CONFIG_PATH,
    configSource: "global+project",
    projectOverridePath,
    config: merged,
  };
}

function getBucket(config, entry) {
  // 1. Explicit per-entry bucket
  if (typeof entry.bucket === "string" && entry.bucket.trim()) {
    return entry.bucket.trim();
  }
  const providerCfg = config.providers?.[entry.provider] || {};
  const aliases = { ...DEFAULT_BUCKET_ALIASES, ...(config.bucketAliases || {}) };

  // 2. Upstream billing provider option (e.g. Cline options.provider = "openai-codex" -> "codex")
  const optProvider = entry.staticOptions?.provider ?? providerCfg.staticOptions?.provider;
  if (typeof optProvider === "string" && optProvider.trim()) {
    return aliases[optProvider.trim()] || optProvider.trim();
  }

  // 3. Explicit provider-level shared billing bucket (e.g. shared "cline" credits)
  if (typeof providerCfg.bucket === "string" && providerCfg.bucket.trim()) {
    return aliases[providerCfg.bucket.trim()] || providerCfg.bucket.trim();
  }

  // 4. Namespaced vendor prefix (e.g. pi:openai, pi:anthropic) to avoid cross-harness collisions
  if (typeof entry.model === "string" && entry.model.includes("/")) {
    const vendor = entry.model.split("/")[0].trim();
    if (vendor) return `${entry.provider}:${vendor}`;
  }

  // 5. Default to T3 providerInstanceId
  return entry.provider;
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

// Every name a cooldown key may use to hit this entry: provider, billing bucket, bare model id, provider:model.
function cooldownCandidates(config, entry) {
  return [entry.provider, getBucket(config, entry), entry.model, `${entry.provider}:${entry.model}`];
}

function keyMatchesEntry(config, key, entry) {
  const candidates = cooldownCandidates(config, entry);
  if (key.includes("*")) {
    const re = globToRegExp(key);
    return candidates.some((c) => re.test(c));
  }
  return candidates.includes(key);
}

// --exclude takes the same key forms as cooldowns: provider, bucket, model, provider:model, or a glob.
function isExcluded(config, excludeSet, entry) {
  for (const key of excludeSet) if (keyMatchesEntry(config, key, entry)) return true;
  return false;
}

// Returns the active cooldown key that blocks this entry, or null.
function activeCooldownKey(config, health, entry) {
  const now = Date.now();
  for (const [key, cd] of Object.entries(health.cooldowns)) {
    if (!cd?.until || Date.parse(cd.until) <= now) continue;
    if (keyMatchesEntry(config, key, entry)) return key;
  }
  return null;
}

function configuredEntries(config) {
  const list = [];
  (config.leads || []).forEach((entry, i) => {
    if (entry?.provider && entry?.model) list.push({ role: "lead", priority: i + 1, entry });
  });
  for (const tier of VALID_TIERS) {
    for (const entry of config.workers?.[tier] || []) {
      if (entry?.provider && entry?.model) list.push({ role: tier, entry });
    }
  }
  return list;
}

// Configured entries a cooldown key would block, grouped by provider:model.
function entriesMatchingKey(config, key) {
  const byTarget = new Map();
  for (const { role, entry } of configuredEntries(config)) {
    if (!keyMatchesEntry(config, key, entry)) continue;
    const id = `${entry.provider}:${entry.model}`;
    if (!byTarget.has(id)) {
      byTarget.set(id, { provider: entry.provider, model: entry.model, bucket: getBucket(config, entry), roles: [] });
    }
    byTarget.get(id).roles.push(role);
  }
  return [...byTarget.values()];
}

const entryId = (entry) => `${entry.provider}:${entry.model}`;

function weightsCfg(config) {
  const w = config.weights;
  return w && typeof w === "object" && !Array.isArray(w) ? w : {};
}

// A bucket's configured weight (keyed by bucket, else by provider); 1 when unlisted.
function bucketWeight(config, entry, bucket) {
  const table = weightsCfg(config).buckets || {};
  if (typeof table[bucket] === "number") return table[bucket];
  if (typeof table[entry.provider] === "number") return table[entry.provider];
  return 1;
}

// An entry's own weight: its explicit `weight`, else its bucket's weight.
function baseWeight(config, entry, bucket = getBucket(config, entry)) {
  return typeof entry.weight === "number" ? entry.weight : bucketWeight(config, entry, bucket);
}

// Multiplier for buckets passed in --avoid (the Lead's or Coordinator's own bucket).
function avoidMultiplier(config) {
  if (config.defaults?.antiCannibalization === false) return 1;
  const m = weightsCfg(config).leadBucketMultiplier;
  return typeof m === "number" && m >= 0 ? m : 0.5;
}

function bucketSessionCap(config, bucket) {
  const w = weightsCfg(config);
  const byBucket = w.maxSessionsByBucket;
  if (byBucket && typeof byBucket === "object" && !Array.isArray(byBucket)) {
    const specific = byBucket[bucket];
    if (Number.isInteger(specific) && specific >= 1) return specific;
  }
  return Number.isInteger(w.maxSessionsPerBucket) && w.maxSessionsPerBucket >= 1 ? w.maxSessionsPerBucket : null;
}

function hasSessionCaps(config) {
  const w = weightsCfg(config);
  if (Number.isInteger(w.maxSessionsPerBucket) && w.maxSessionsPerBucket >= 1) return true;
  const byBucket = w.maxSessionsByBucket;
  return Boolean(byBucket && typeof byBucket === "object" && !Array.isArray(byBucket) && Object.keys(byBucket).length > 0);
}

/**
 * Smooth weighted round-robin (the nginx algorithm). Every positive-weight candidate gains its weight in
 * credit, the highest credit wins and pays back the round's total. Ties go to the lowest `tieKey(c)` (e.g.
 * a bucket not yet used in this wave), then config order; tied candidates have equal credit, so this never
 * shifts long-run shares. Weight-0 candidates never gain credit and are chosen only when no positive-weight
 * candidate exists. Mutates `credits`.
 */
function swrrPick(credits, candidates, tieKey = () => 0) {
  const positive = candidates.filter((c) => c.weight > 0);
  if (positive.length === 0) {
    const fallback = [...candidates].sort((a, b) => tieKey(a) - tieKey(b))[0];
    return { chosen: fallback, charge: 0 };
  }
  const total = positive.reduce((sum, c) => sum + c.weight, 0);
  for (const c of positive) credits[c.id] = (Number(credits[c.id]) || 0) + c.weight;
  let best = null;
  for (const c of positive) {
    const diff = best ? credits[c.id] - credits[best.id] : 1;
    if (diff > 1e-9 || (Math.abs(diff) <= 1e-9 && tieKey(c) < tieKey(best))) best = c;
  }
  credits[best.id] -= total;
  return { chosen: best, charge: total };
}

// Lead candidates: configured leads in order, then (unless disabled) the heavy worker pool by weight.
// Pure: never touches credits, so cooldown/doctor/status can call it safely.
async function rankLeads(config, health, depth, excludeSet) {
  const candidates = (config.leads || []).map((lead, i) => ({ lead, priority: i + 1, source: "leads" }));
  if (config.defaults?.leadFallbackToHeavy !== false) {
    const seen = new Set(candidates.map((c) => `${c.lead?.provider}:${c.lead?.model}`));
    const heavy = (config.workers?.heavy || [])
      .filter((w) => w?.provider && w?.model && !seen.has(entryId(w)))
      .map((w, i) => ({ w, i, weight: baseWeight(config, w) }))
      .sort((a, b) => b.weight - a.weight || a.i - b.i);
    for (const { w } of heavy) {
      seen.add(entryId(w));
      candidates.push({ lead: w, priority: candidates.length + 1, source: "heavy-fallback" });
    }
  }

  const healthy = [];
  const skipped = [];
  for (const { lead, priority, source } of candidates) {
    if (!lead?.provider || !lead?.model) {
      skipped.push({ priority, source, reason: "invalid_entry" });
      continue;
    }
    const bucket = getBucket(config, lead);
    const base = { priority, source, model: lead.model, bucket };
    if (isExcluded(config, excludeSet, lead)) {
      skipped.push({ ...base, reason: "excluded" });
      continue;
    }
    const cdKey = activeCooldownKey(config, health, lead);
    if (cdKey) {
      skipped.push({ ...base, reason: `cooldown:${cdKey}` });
      continue;
    }
    if (!supportsDepth(config, lead, depth)) {
      skipped.push({ ...base, reason: `depth_cap(${depth})` });
      continue;
    }
    const quota = await checkQuota(lead.provider, lead.model, bucket);
    if (!quota.available) {
      skipped.push({ ...base, reason: quota.reason || "quota_hook" });
      continue;
    }
    const recent = recentQuotaError(config, health, bucket);
    healthy.push({ lead, bucket, priority, source, weight: baseWeight(config, lead, bucket), ...(recent ? { recentQuota: recent } : {}) });
  }
  return { healthy, skipped };
}

// A quota error recorded on this bucket within defaults.quotaSkipHours, or null.
function recentQuotaError(config, health, bucket) {
  const e = health.recentQuotaErrors?.[bucket];
  return e?.at && Date.now() - Date.parse(e.at) < quotaSkipMs(config) ? e : null;
}

/**
 * The one Lead-pick path (pick-lead and report --outcome quota's auto-failover): rank, steer away from
 * buckets that hit a quota error recently (they are used only when no other Lead is healthy), then choose
 * with run stickiness. Says why a sticky Lead was left (`failoverReason`). Mutates health like chooseLead.
 */
async function pickLeadFor(config, health, { depth, excludeSet = new Set(), runId = null, stream = null }) {
  const ranked = await rankLeads(config, health, depth, excludeSet);
  const skipped = [...ranked.skipped];
  const pickKey = runId && stream ? `${runId}#${stream}` : runId;
  const prior = pickKey ? health.leadPicks[pickKey] : null;
  // A run's current Lead that is itself healthy stays sticky even if its bucket had a quota error since: a
  // re-check (e.g. after compaction) must never move a working Lead. Steering applies to fresh picks and to
  // real failovers (cooldown, --exclude, --failover-reason, report's auto-failover).
  const keep = prior && !prior.failedReason ? ranked.healthy.find((h) => entryId(h.lead) === prior.id && h.recentQuota) : null;
  const fresh = ranked.healthy.filter((h) => !h.recentQuota || h === keep);
  let healthy = ranked.healthy;
  if (fresh.length && fresh.length < healthy.length) {
    for (const h of healthy.filter((x) => !fresh.includes(x))) {
      skipped.push({
        priority: h.priority, source: h.source, model: h.lead.model, bucket: h.bucket,
        reason: `recent_quota_error:${h.bucket} (${h.recentQuota.at}${h.recentQuota.model ? `, ${h.recentQuota.model}` : ""})`,
      });
    }
    healthy = fresh;
  }
  if (healthy.length === 0) return { ok: false, healthy, skipped };
  const choice = chooseLead(config, health, healthy, runId, stream);
  let failoverReason = null;
  if (choice.failoverFrom) {
    // provider:model -> the skipped row for that model says why it was left (cooldown, excluded, recent quota)
    const priorModel = String(choice.failoverFrom).slice(String(choice.failoverFrom).indexOf(":") + 1);
    failoverReason = prior?.failedReason || skipped.find((x) => x.model === priorModel)?.reason || "unhealthy";
    health.leadPicks[pickKey].failoverReason = failoverReason;
  }
  const onRecent = choice.chosen.recentQuota;
  return {
    ok: true, healthy, skipped, choice,
    ...(failoverReason ? { failoverReason } : {}),
    ...(onRecent ? { recentQuotaOnBucket: { bucket: choice.chosen.bucket, ...onRecent } } : {}),
  };
}

const LEAD_REFUND_WINDOW_MS = 15 * 60_000;

/**
 * Choose the Lead for a run. With --run, the choice sticks to that run: repeat calls return the same Lead
 * while it stays healthy; if it has gone unhealthy, pick again (refunding its turn when it failed within
 * 15 minutes, i.e. before doing real work). Mutates health.credits.leads and health.leadPicks.
 */
function chooseLead(config, health, healthy, runId, stream = null) {
  const weighted = weightsCfg(config).leadSelection === "weighted";
  const pickKey = runId && stream ? `${runId}#${stream}` : runId; // single-Lead runs keep the plain run key
  const prior = pickKey ? health.leadPicks[pickKey] : null;
  let refunded = false;
  if (prior) {
    const same = healthy.find((h) => entryId(h.lead) === prior.id);
    if (same) return { chosen: same, sticky: true, changed: false };
    if (prior.charge > 0 && Date.now() - Date.parse(prior.at) < LEAD_REFUND_WINDOW_MS) {
      health.credits.leads[prior.id] = (Number(health.credits.leads[prior.id]) || 0) + prior.charge;
      refunded = true;
    }
  }

  // Workstream Leads of one run: prefer a model no other workstream is using, so one model's limit
  // can't stop two workstreams and the Leads think differently. Reuse only when nothing else is healthy.
  let pool = healthy;
  let sharedWith = null;
  if (runId && stream && stream !== "integrate") { // the integration pass runs alone, after the others
    const taken = new Map();
    for (const [k, v] of Object.entries(health.leadPicks)) {
      if (k.startsWith(`${runId}#`) && k !== pickKey && v?.id) taken.set(v.id, k.slice(runId.length + 1));
    }
    const free = healthy.filter((h) => !taken.has(entryId(h.lead)));
    if (free.length) pool = free;
    else if (taken.size) sharedWith = taken.get(entryId(healthy[0].lead)) || [...taken.values()][0];
  }

  let chosen = pool[0];
  let charge = 0;
  const fromLeads = pool.filter((h) => h.source === "leads");
  if (weighted && fromLeads.length > 0) {
    const live = new Set((config.leads || []).filter((l) => l?.provider && l?.model).map(entryId));
    for (const id of Object.keys(health.credits.leads)) if (!live.has(id)) delete health.credits.leads[id];
    const pick = swrrPick(
      health.credits.leads,
      fromLeads.map((h) => ({ id: entryId(h.lead), weight: h.weight, h }))
    );
    chosen = pick.chosen.h;
    charge = pick.charge;
  }
  if (pickKey) {
    health.leadPicks[pickKey] = {
      id: entryId(chosen.lead),
      at: new Date().toISOString(),
      charge,
      ...(prior ? { failoverFrom: prior.id } : {}),
    };
  }
  return {
    chosen,
    sticky: false,
    changed: Boolean(pickKey) || charge > 0 || refunded,
    ...(prior ? { failoverFrom: prior.id, refunded } : {}),
    ...(sharedWith ? { sharedWith } : {}),
  };
}

const DURATION_RE = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;

// "90" -> 90 minutes; "1h42m5s" / "7d" / "45m" -> minutes (rounded up). NaN when unparseable.
function parseDurationMinutes(raw) {
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.ceil(Number(s));
  const m = s.match(DURATION_RE);
  if (!s || !m || (!m[1] && !m[2] && !m[3] && !m[4])) return NaN;
  const [, d, h, mi, se] = m;
  return Math.ceil(Number(d || 0) * 1440 + Number(h || 0) * 60 + Number(mi || 0) + Number(se || 0) / 60);
}

function supportsDepth(config, entry, depth) {
  const providerCfg = config.providers?.[entry.provider] || {};
  const maxDepth = entry.maxDepth ?? providerCfg.maxDepth ?? null;
  if (!maxDepth) return true;
  const maxIdx = DEPTH_ORDER.indexOf(maxDepth);
  const reqIdx = DEPTH_ORDER.indexOf(depth);
  if (maxIdx === -1 || reqIdx === -1) return false;
  return reqIdx <= maxIdx;
}

function buildTarget(config, entry, depth) {
  const providerCfg = config.providers?.[entry.provider] || {};
  const options = {
    ...(providerCfg.staticOptions || {}),
    ...(entry.staticOptions || {}),
  };

  const depthOption =
    entry.depthOption !== undefined ? entry.depthOption : providerCfg.depthOption;
  const mergedDepthMap = {
    ...(providerCfg.depthMap || {}),
    ...(entry.depthMap || {}),
  };

  let depthApplied = false;
  if (depthOption && mergedDepthMap[depth] !== undefined) {
    options[depthOption] = mergedDepthMap[depth];
    depthApplied = true;
  }

  const target = {
    providerInstanceId: entry.provider,
    model: entry.model,
  };
  if (Object.keys(options).length > 0) {
    target.options = options;
  }

  const depthDropped = Boolean(depthOption !== null && !depthApplied);
  return { target, depthDropped };
}

// Flags that never take a value, so `--force-wave fast:low` keeps fast:low as a positional.
const BOOLEAN_FLAGS = new Set([
  "direct",
  "force-wave",
  "read-only",
  "force",
  "delete-remote-branch",
  "help",
  "broad",
  "no-fetch",
  "tick",
  "compact",
  "no-brief",
  "strict",
  "fallback",
  "fresh",
  "no-capabilities",
  "no-router-done",
  "keep-boxes",
  "write",
  "inline-brief",
  "stdout",
]);
function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || !next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parseCsvSet(val) {
  if (!val || typeof val !== "string") return new Set();
  return new Set(
    val
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function slugify(text) {
  return (
    String(text || "run")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "run"
  );
}

function getGitInfo() {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const dirty =
      execFileSync("git", ["status", "--porcelain"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim().length > 0;
    return { isGitRepo: true, branch, commit, dirty };
  } catch {
    return { isGitRepo: false, branch: null, commit: null, dirty: false };
  }
}

function readLedgerStatus(filePath) {
  try {
    const match = fs.readFileSync(filePath, "utf8").match(/^\s*-\s*\*\*Status:\*\*\s*`?([A-Za-z_]+)/m);
    return match ? match[1].toUpperCase() : null;
  } catch {
    return null;
  }
}

function checkWritable(dir) {
  try {
    ensureDir(dir);
    const probe = path.join(dir, `.write-probe-${process.pid}`);
    fs.writeFileSync(probe, "", "utf8");
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function validateConfig(config) {
  const errors = [];
  const warnings = [];
  if (!config || typeof config !== "object") {
    errors.push("Config must be a JSON object.");
    return { errors, warnings };
  }

  if (config.providers !== undefined && (typeof config.providers !== "object" || Array.isArray(config.providers))) {
    errors.push("`providers` must be an object keyed by providerInstanceId.");
  }

  const checkEntry = (entry, label) => {
    if (!entry || typeof entry !== "object") {
      errors.push(`${label} must be an object.`);
      return;
    }
    if (typeof entry.provider !== "string" || !entry.provider.trim()) {
      errors.push(`${label} is missing required string \`provider\`.`);
    }
    if (typeof entry.model !== "string" || !entry.model.trim()) {
      errors.push(`${label} is missing required string \`model\`.`);
    }
    if (entry.maxDepth !== undefined && !DEPTH_ORDER.includes(entry.maxDepth)) {
      errors.push(`${label} has invalid maxDepth "${entry.maxDepth}". Must be one of: ${DEPTH_ORDER.join(", ")}.`);
    }
    if (entry.weight !== undefined && !(typeof entry.weight === "number" && Number.isFinite(entry.weight) && entry.weight >= 0)) {
      errors.push(`${label} has invalid weight ${JSON.stringify(entry.weight)}; use a number >= 0.`);
    }
    if (entry.provider && !config.providers?.[entry.provider]) {
      warnings.push(
        `${label} uses provider "${entry.provider}" with no \`providers.${entry.provider}\` block—thinking depth options will NOT be sent.`
      );
    }
  };

  for (const [provId, pCfg] of Object.entries(config.providers || {})) {
    if (pCfg?.maxDepth !== undefined && !DEPTH_ORDER.includes(pCfg.maxDepth)) {
      errors.push(`providers.${provId} has invalid maxDepth "${pCfg.maxDepth}".`);
    }
  }

  if (config.defaults?.leadDepth && !DEPTH_ORDER.includes(config.defaults.leadDepth)) {
    errors.push(`defaults.leadDepth "${config.defaults.leadDepth}" is invalid.`);
  }
  if (config.defaults?.workerDepth && !DEPTH_ORDER.includes(config.defaults.workerDepth)) {
    errors.push(`defaults.workerDepth "${config.defaults.workerDepth}" is invalid.`);
  }

  const skipH = config.defaults?.quotaSkipHours;
  if (skipH !== undefined && !(typeof skipH === "number" && Number.isFinite(skipH) && skipH >= 0 && skipH <= 168)) {
    errors.push("defaults.quotaSkipHours must be a number of hours from 0 to 168.");
  }

  const fallback = config.defaults?.leadFallbackToHeavy;
  if (fallback !== undefined && typeof fallback !== "boolean") {
    errors.push("defaults.leadFallbackToHeavy must be true or false.");
  }

  if (!Array.isArray(config.leads) || config.leads.length === 0) {
    warnings.push("No leads configured (Mode 2 requires at least one lead).");
  } else {
    config.leads.forEach((l, i) => checkEntry(l, `leads[${i}]`));
    const valid = config.leads.filter((l) => l?.provider && l?.model);
    const leadBuckets = new Set(valid.map((l) => getBucket(config, l)));
    if (valid.length > 0 && leadBuckets.size < 2) {
      warnings.push(
        `Every lead bills to "${[...leadBuckets][0]}"; one account-wide limit stops all of them. Add a lead from another bucket.`
      );
    }
  }

  if (!config.workers || typeof config.workers !== "object") {
    errors.push("Missing `workers` object.");
  } else {
    for (const tier of VALID_TIERS) {
      const list = config.workers[tier];
      if (!Array.isArray(list) || list.length === 0) {
        warnings.push(`Worker tier "${tier}" is empty.`);
      } else {
        list.forEach((w, i) => checkEntry(w, `workers.${tier}[${i}]`));
      }
    }
  }

  validateWeights(config, errors, warnings);
  validateWatchdog(config, errors);
  validateStatusUpdates(config, errors, warnings);
  validateBoxes(config, errors, warnings);
  validateViewer(config, errors);
  return { errors, warnings };
}

function validateBoxes(config, errors, warnings) {
  for (const k of ["environments", "machines", "placement", "boxes"]) {
    if (config[k] !== undefined) warnings.push(`\`${k}\` is ignored: boxes aren't configured in the swarm. The Coordinator gets a run's boxes from the user's box skill and registers them (\`boxes register\`).`);
  }
}

// Live viewer (scripts/swarm-viz.mjs): off unless config turns it on with `viewer: { enabled: true }`.
const VIZ_PATH = path.join(path.dirname(SCRIPT_PATH), "swarm-viz.mjs");
function resolveViewer(config, runId = null) {
  const v = config.viewer;
  if (!v || typeof v !== "object" || v.enabled !== true) return { enabled: false };
  const port = Number.isInteger(v.port) ? v.port : null;
  return {
    enabled: true,
    ...(port !== null ? { port } : {}),
    start: `node "${VIZ_PATH}" --detach --root "<first Lead's childThreadId>"${port !== null ? ` --port ${port}` : ""}${runId ? ` --run ${runId}` : ""}`,
    ...(runId
      ? { next: "Run `start` after dispatching the first Lead, automatically open the returned port in a T3 preview tab (`preview_open`), and always show the returned `url` to the user in your reply." }
      : {}),
  };
}
function validateViewer(config, errors) {
  const v = config.viewer;
  if (v === undefined) return;
  if (!v || typeof v !== "object" || Array.isArray(v)) return errors.push("`viewer` must be an object: { enabled: true }.");
  if (v.enabled !== undefined && typeof v.enabled !== "boolean") errors.push("viewer.enabled must be true or false.");
  if (v.port !== undefined && !(Number.isInteger(v.port) && (v.port === 0 || (v.port >= 1024 && v.port <= 65535)))) errors.push("viewer.port must be 0 or an integer from 1024 to 65535.");
}
// Stop a run's viewer (finish): its pidfile names the process; check it is ours before signalling.
function stopViewer(runId) {
  const pidFile = path.join(RUNS_DIR, `${runId}.viz.pid`);
  if (!fs.existsSync(pidFile)) return null;
  let stopped = false;
  let launchdLabel = null;
  try {
    const meta = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    launchdLabel = meta?.launchdLabel || null;
    const cmdline = execFileSync("ps", ["-p", String(meta.pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (cmdline.includes("swarm-viz.mjs")) {
      process.kill(meta.pid, "SIGTERM");
      stopped = true;
    }
  } catch {
    // already gone
  }
  if (!stopped && launchdLabel && process.platform === "darwin") {
    try { execFileSync("launchctl", ["remove", launchdLabel], { stdio: "ignore" }); } catch {}
  }
  try { fs.unlinkSync(pidFile); } catch {}
  return stopped;
}

function stopStatusSchedule(runId) {
  const meta = readScheduleMeta(RUNS_DIR, runId);
  if (!meta?.scheduledTaskId) return null;
  if (!acpBridgeAvailable()) {
    removeScheduleMeta(RUNS_DIR, runId);
    return {
      deleted: false,
      scheduledTaskId: meta.scheduledTaskId,
      hint: "T3 ACP CLI bridge is unavailable in this shell; call `delete_scheduled_task` with this scheduledTaskId.",
    };
  }
  const res = callAcpMcp("delete_scheduled_task", { scheduledTaskId: meta.scheduledTaskId });
  if (res.ok || /not found|does not exist/i.test(res.error || "")) {
    removeScheduleMeta(RUNS_DIR, runId);
    return { deleted: true, scheduledTaskId: meta.scheduledTaskId };
  }
  return {
    deleted: false,
    scheduledTaskId: meta.scheduledTaskId,
    error: res.error,
    hint: "Call `delete_scheduled_task` with this scheduledTaskId.",
  };
}

function resolveStatusUpdates(config, runId = null) {
  const su = config.statusUpdates;
  if (!su || typeof su !== "object" || Array.isArray(su) || su.enabled !== true) {
    return { enabled: false };
  }
  const intervalMinutes =
    Number.isInteger(su.intervalMinutes) &&
    su.intervalMinutes >= 1 &&
    su.intervalMinutes <= MAX_STATUS_UPDATE_MINUTES
      ? su.intervalMinutes
      : DEFAULT_STATUS_UPDATE_MINUTES;
  const everyMs = intervalMinutes * 60_000;
  return {
    enabled: true,
    intervalMinutes,
    everyMs,
    acpBridgeAvailable: acpBridgeAvailable(),
    ...(runId
      ? {
          cli: `node "${SCRIPT_PATH}" status-schedule create --run ${runId} --lead "<Lead's childThreadId>" --every-ms ${everyMs}`,
          prompt: `node "${SCRIPT_PATH}" status-schedule prompt --run ${runId} --lead "<Lead's childThreadId>" --every-ms ${everyMs}`,
        }
      : {}),
  };
}

function validateStatusUpdates(config, errors, warnings) {
  if (config.statusUpdates === undefined) return;
  const su = config.statusUpdates;
  if (!su || typeof su !== "object" || Array.isArray(su)) {
    errors.push("`statusUpdates` must be an object.");
    return;
  }
  if (su.enabled !== undefined && typeof su.enabled !== "boolean") {
    errors.push("statusUpdates.enabled must be true or false.");
  }
  if (su.intervalMinutes !== undefined) {
    if (
      !Number.isInteger(su.intervalMinutes) ||
      su.intervalMinutes < 1 ||
      su.intervalMinutes > MAX_STATUS_UPDATE_MINUTES
    ) {
      errors.push(
        `statusUpdates.intervalMinutes must be an integer from 1 to ${MAX_STATUS_UPDATE_MINUTES}; set enabled: false to disable.`
      );
    } else if (su.enabled === true && su.intervalMinutes < 5) {
      warnings.push(
        `statusUpdates.intervalMinutes is short (${su.intervalMinutes}m); 30m is recommended (ticks with no ledger change post nothing).`
      );
    }
  }
  if (su.enabled === undefined && su.intervalMinutes !== undefined) {
    warnings.push(
      "statusUpdates.intervalMinutes is set without statusUpdates.enabled: true; status updates stay off until enabled is true."
    );
  }
}

function validateWatchdog(config, errors) {
  const w = config.watchdog;
  if (w === undefined) return;
  if (!w || typeof w !== "object" || Array.isArray(w)) return errors.push("`watchdog` must be an object.");
  for (const k of ["stallMinutes", "landStallMinutes", "slowMinutes", "everyMs"]) {
    if (w[k] !== undefined && !(Number.isFinite(w[k]) && w[k] > 0)) errors.push(`watchdog.${k} must be a positive number.`);
  }
  if (w.boxProbe !== undefined) {
    if (!w.boxProbe || typeof w.boxProbe !== "object" || Array.isArray(w.boxProbe)) return errors.push("watchdog.boxProbe must map a box label (or \"*\") to an argv array.");
    for (const [label, argv] of Object.entries(w.boxProbe)) {
      if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string" && a)) errors.push(`watchdog.boxProbe.${label} must be a non-empty array of strings (a command that runs one shell command on that box).`);
    }
  }
}

function validateWeights(config, errors, warnings) {
  if (config.weights === undefined) return;
  const w = config.weights;
  if (!w || typeof w !== "object" || Array.isArray(w)) {
    errors.push("`weights` must be an object.");
    return;
  }
  const known = new Set();
  for (const { entry } of configuredEntries(config)) {
    known.add(entry.provider);
    known.add(getBucket(config, entry));
  }
  if (w.buckets !== undefined) {
    if (!w.buckets || typeof w.buckets !== "object" || Array.isArray(w.buckets)) {
      errors.push("`weights.buckets` must be an object of bucket -> number.");
    } else {
      for (const [key, val] of Object.entries(w.buckets)) {
        if (!(typeof val === "number" && Number.isFinite(val) && val >= 0)) {
          errors.push(`weights.buckets.${key} must be a number >= 0.`);
        }
        if (!known.has(key)) {
          errors.push(
            `weights.buckets.${key} matches no configured bucket or provider (${[...known].join(", ")}); a typo here silently leaves that bucket at weight 1.`
          );
        }
      }
    }
  }
  const m = w.leadBucketMultiplier;
  if (m !== undefined && !(typeof m === "number" && m >= 0 && m <= 1)) {
    errors.push("weights.leadBucketMultiplier must be a number from 0 to 1.");
  }
  if (w.leadSelection !== undefined && !["priority", "weighted"].includes(w.leadSelection)) {
    errors.push('weights.leadSelection must be "priority" or "weighted".');
  }
  const cap = w.maxSessionsPerBucket;
  if (cap !== undefined && !(Number.isInteger(cap) && cap >= 1)) {
    errors.push("weights.maxSessionsPerBucket must be an integer >= 1.");
  }
  if (w.maxSessionsByBucket !== undefined) {
    if (!w.maxSessionsByBucket || typeof w.maxSessionsByBucket !== "object" || Array.isArray(w.maxSessionsByBucket)) {
      errors.push("`weights.maxSessionsByBucket` must be an object of bucket -> integer >= 1.");
    } else {
      for (const [key, val] of Object.entries(w.maxSessionsByBucket)) {
        if (!(Number.isInteger(val) && val >= 1)) {
          errors.push(`weights.maxSessionsByBucket.${key} must be an integer >= 1.`);
        }
        if (!known.has(key)) {
          errors.push(
            `weights.maxSessionsByBucket.${key} matches no configured bucket or provider (${[...known].join(", ")}); a typo here silently leaves that bucket uncapped.`
          );
        }
      }
    }
  }
  if (w.leadSelection === "weighted") {
    const leads = (config.leads || []).filter((l) => l?.provider && l?.model);
    if (leads.length > 0 && leads.every((l) => baseWeight(config, l) === 0)) {
      warnings.push("weights.leadSelection is weighted but every lead has weight 0; leads will go in list order.");
    }
  }
}

// Workers of one tier that may take this pick, and why the others may not. Pure apart from the quota hook.
async function eligibleWorkers(config, health, tier, depth, excludeSet, where = {}) {
  const { envs } = runPlaces();
  const pool = config.workers?.[tier] || [];
  const eligible = [];
  const skipped = [];
  for (let i = 0; i < pool.length; i++) {
    const entry = pool[i];
    if (!entry?.provider || !entry?.model) {
      skipped.push({ index: i, reason: "invalid_entry" });
      continue;
    }
    const bucket = getBucket(config, entry);
    if (isExcluded(config, excludeSet, entry)) {
      skipped.push({ model: entry.model, bucket, reason: "excluded" });
      continue;
    }
    const cdKey = activeCooldownKey(config, health, entry);
    if (cdKey) {
      skipped.push({ model: entry.model, bucket, reason: `cooldown:${cdKey}` });
      continue;
    }
    if (!supportsDepth(config, entry, depth)) {
      skipped.push({ model: entry.model, bucket, reason: `depth_cap(${depth})` });
      continue;
    }
    const quota = await checkQuota(entry.provider, entry.model, bucket);
    if (!quota.available) {
      skipped.push({ model: entry.model, bucket, reason: quota.reason || "quota_hook" });
      continue;
    }
    if (envs.length && where.place && !where.delegate) {
      const fitsPlace = (e) => (where.place === "local" ? e.local : where.place === "box" ? !e.local : e.label === where.place || e.id === where.place);
      const ok = envs.some((e) => fitsPlace(e) && !envMisfit(health, e, { provider: entry.provider }));
      if (!ok) {
        skipped.push({ model: entry.model, bucket, reason: `can't run on --place ${where.place}` });
        continue;
      }
    }
    eligible.push({ entry, bucket, idx: i });
  }
  return { pool, eligible, skipped };
}

// Effective weights. A bucket's weight is shared by its eligible models in this tier (so listing two Claude
// models doesn't double Claude's share); an explicit per-entry `weight` is used as-is. `base` is that share
// before --avoid and outcome decay (singleBucket looks at it); `weight` is what SWRR uses.
function weighEligible(config, health, eligible, avoidSet) {
  const perBucket = new Map();
  for (const c of eligible) {
    if (typeof c.entry.weight !== "number") perBucket.set(c.bucket, (perBucket.get(c.bucket) || 0) + 1);
  }
  const mult = avoidMultiplier(config);
  for (const c of eligible) {
    c.base = typeof c.entry.weight === "number" ? c.entry.weight : bucketWeight(config, c.entry, c.bucket) / perBucket.get(c.bucket);
    c.avoided = avoidSet.has(c.bucket) || avoidSet.has(c.entry.provider);
    c.weight = c.base * (c.avoided ? mult : 1);
    const decay = decayFactor(health.outcomes?.[entryId(c.entry)]);
    if (decay.factor < 1) {
      c.decay = decay;
      c.weight *= decay.factor;
    }
  }
  return eligible;
}

// Distinct real quota buckets among candidates ({ bucket, base }): weight-0 fallbacks and tiny buckets (total
// weight < 1) don't count while a bucket of weight >= 1 is eligible.
function effectiveBuckets(cands) {
  const totals = new Map();
  for (const c of cands) totals.set(c.bucket, (totals.get(c.bucket) || 0) + (Number(c.base) || 0));
  const all = [...totals.keys()];
  const real = all.filter((b) => totals.get(b) >= 1);
  if (real.length) return real;
  const positive = all.filter((b) => totals.get(b) > 0);
  return positive.length ? positive : all;
}
function singleBucketInfo(buckets, scope) {
  if (buckets.length !== 1) return {};
  return {
    singleBucket: true,
    singleBucketWarning: `All eligible ${scope} candidates sit in one quota bucket ("${buckets[0]}"): --avoid is a no-op and every delegate drains the same quota. Prefer Mode 1 or solo over Mode 2.`,
  };
}

async function selectOneWorker(config, health, tier, depth, avoidSet, excludeSet, batchCounts, where = {}) {
  const { envs, run: placeRun } = runPlaces();
  let effectiveTier = tier;
  let effectiveDepth = depth;
  let fallbackInfo = null;
  let { pool, eligible, skipped } = await eligibleWorkers(config, health, tier, depth, excludeSet, where);
  if (pool.length === 0) {
    return { ok: false, error: `No workers configured for tier "${tier}".` };
  }
  if (eligible.length === 0 && !where.strict) {
    const depthCapped = skipped.some((s) => /(?:depth_cap|maxDepth)/i.test(String(s.reason)));
    if (depthCapped || where.fallback) {
      const tierIdx = VALID_TIERS.indexOf(tier); // ["heavy", "balanced", "fast"] -> lower index = stronger
      const higherTiers = VALID_TIERS.slice(0, tierIdx).reverse(); // balanced -> [heavy], fast -> [balanced, heavy]
      const lowerDepths = DEPTH_ORDER.slice(0, DEPTH_ORDER.indexOf(depth)).reverse();
      const ladder = [
        ...higherTiers.map((t) => ({ t, d: depth, why: depthCapped ? `No ${tier} model supports depth "${depth}" (maxDepth cap); escalated tier` : `No eligible worker in ${tier}:${depth}; escalated tier` })),
        ...lowerDepths.map((d) => ({ t: tier, d, why: depthCapped ? `No ${tier} model supports depth "${depth}" (maxDepth cap); clamped depth` : `No eligible worker in ${tier}:${depth}; clamped depth` })),
      ];
      if (where.fallback) {
        const lowerTiers = VALID_TIERS.slice(tierIdx + 1);
        for (const t of lowerTiers) {
          ladder.push({ t, d: depth, why: `No eligible worker in ${tier}:${depth}; fell back to ${t}` });
          for (const d of lowerDepths) ladder.push({ t, d, why: `No eligible worker in ${tier}:${depth}; fell back to ${t}:${d}` });
        }
      }
      for (const step of ladder) {
        const attempt = await eligibleWorkers(config, health, step.t, step.d, excludeSet, where);
        if (attempt.eligible.length > 0) {
          effectiveTier = step.t;
          effectiveDepth = step.d;
          pool = attempt.pool;
          eligible = attempt.eligible;
          skipped = attempt.skipped;
          fallbackInfo = { from: `${tier}:${depth}`, to: `${step.t}:${step.d}`, reason: step.why };
          break;
        }
      }
    }
  }
  if (eligible.length === 0) {
    const other = VALID_TIERS.filter((t) => t !== tier && (config.workers?.[t] || []).length);
    return {
      ok: false,
      error: `No eligible worker for ${tier}:${depth}.`,
      skipped,
      hint: `Pick another tier or depth (${other.map((t) => `${t}:${depth}`).join(", ") || "none configured"}) rather than retrying this one (or pass --fallback); a model T3 refused to dispatch is reported --outcome unavailable and stays out for ${UNAVAILABLE_HOURS} h.`,
    };
  }
  weighEligible(config, health, eligible, avoidSet);
  const isAvoided = (c) => c.avoided;

  // Optional soft cap on live sessions per bucket in one wave (the avoided Lead/Coordinator session counts).
  let candidates = eligible;
  let capRelaxed = false;
  if (hasSessionCaps(config)) {
    const sessions = (c) => (batchCounts?.get(c.bucket) || 0) + (isAvoided(c) ? 1 : 0);
    const underCap = eligible.filter((c) => {
      const cCap = bucketSessionCap(config, c.bucket);
      return !cCap || sessions(c) < cCap;
    });
    if (underCap.length > 0) candidates = underCap;
    else capRelaxed = true;
  }

  const live = new Set(pool.filter((e) => e?.provider && e?.model).map(entryId));
  const credits = (health.credits.workers[effectiveTier] ||= {});
  for (const id of Object.keys(credits)) if (!live.has(id)) delete credits[id];
  const { chosen } = swrrPick(
    credits,
    candidates.map((c) => ({ ...c, id: entryId(c.entry) })),
    (c) => (batchCounts?.get(c.bucket) || 0) + (isAvoided(c) ? 1 : 0)
  );
  if (batchCounts) batchCounts.set(chosen.bucket, (batchCounts.get(chosen.bucket) || 0) + 1);

  const { target, depthDropped } = buildTarget(config, chosen.entry, effectiveDepth);
  const round = (n) => Math.round(n * 1000) / 1000;
  const decayed = Object.fromEntries(eligible.filter((c) => c.decay).map((c) => [entryId(c.entry), c.decay]));
  const pick = {
    ok: true,
    tier: effectiveTier,
    depth: effectiveDepth,
    ...(fallbackInfo ? { requested: `${tier}:${depth}`, fallback: fallbackInfo } : {}),
    provider: chosen.entry.provider,
    model: chosen.entry.model,
    bucket: chosen.bucket,
    target,
    depthDropped,
    weight: round(chosen.weight),
    candidates: candidates.map((c) => ({ model: c.entry.model, bucket: c.bucket, weight: round(c.weight), ...(c.decay ? { decay: c.decay.factor } : {}) })),
    ...(isAvoided(chosen) ? { onAvoidedBucket: true } : {}),
    ...(capRelaxed ? { capRelaxed: true } : {}),
    ...(Object.keys(decayed).length ? { outcomeDecay: decayed } : {}),
    eligibleBuckets: effectiveBuckets(eligible),
    ...singleBucketInfo(effectiveBuckets(eligible), effectiveTier),
  };
  const usageBlocked = skipped.filter((x) => String(x.reason).startsWith("usage:"));
  if (usageBlocked.length) pick.usageBlocked = usageBlocked;
  if (where.delegate) return pick; // the caller books it through box-router
  if (envs.length) {
    const placed = chooseEnvironment(config, health, { provider: chosen.entry.provider, place: where.place, batch: where.envBatch });
    if (placed.error) return { ok: false, error: placed.error, ...(placed.skipped ? { skipped: placed.skipped } : {}) };
    applyPlacement(pick, placed.env, placed.skipped);
  } else if (where.place && where.place !== "local") {
    return { ok: false, error: placeRun ? `Run ${placeRun} has no boxes registered (boxes register).` : "No run found for this pick: pass --run <runId>, or pick from the run's swarm/ branch." };
  }
  return pick;
}

// ---------------------------------------------------------------------------------------------------
// Workstreams: one run, several Leads. Each workstream has its own ledger (<run-id>.<stream>.md) and
// branch (swarm/<run-id>--<stream>); the run ledger lists them, and an integration pass merges them.
// Leads coordinate on the run's board (<run-id>.board.md): they claim the files they will touch,
// agree shared contracts, and ask each other questions, so their work doesn't overlap.
// ---------------------------------------------------------------------------------------------------
const DEFAULT_MAX_WORKSTREAMS = 4;
const RESERVED_STREAMS = new Set(["integrate", "all", "coordinator", "board", "run"]);
const RUN_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-z0-9-]+-[0-9a-f]{4}$/;
const BOARD_KINDS = ["claim", "release", "contract", "ack", "ask", "answer", "note", "done"];

function parseStreams(raw, config) {
  const max = config.defaults?.maxWorkstreams ?? DEFAULT_MAX_WORKSTREAMS;
  const names = String(raw || "")
    .split(",")
    .map((s) => slugify(s).slice(0, 24))
    .filter((s) => s && s !== "run");
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length) return { error: `Duplicate workstream name(s): ${[...new Set(dupes)].join(", ")}.` };
  const reserved = names.filter((n) => RESERVED_STREAMS.has(n));
  if (reserved.length) return { error: `Reserved workstream name(s): ${reserved.join(", ")}. Pick other names.` };
  if (names.length < 2) return { error: "--streams needs at least 2 names (e.g. ios,android,web). Omit it for a single Lead." };
  if (names.length > max) return { error: `At most ${max} workstreams per run (defaults.maxWorkstreams). Split the goal into separate runs.` };
  return { streams: names };
}

const streamLedgerPath = (runId, stream) => path.join(RUNS_DIR, `${runId}.${stream}.md`);
const boardFilePath = (runId) => path.join(RUNS_DIR, `${runId}.board.md`);
const runLedgerPath = (runId) => path.join(RUNS_DIR, `${path.basename(String(runId), ".md")}.md`);

// Workstream names of a run, from its ledger files (works for active runs).
function isWorkstreamLedgerFile(filePath) {
  try {
    const head = fs.readFileSync(filePath, "utf8").slice(0, 600);
    return /^-\s*\*\*Workstream:\*\*/m.test(head);
  } catch {
    return false;
  }
}

function runStreams(runId) {
  if (!fs.existsSync(RUNS_DIR) || !fs.existsSync(boardFilePath(runId))) return [];
  const prefix = `${runId}.`;
  return fs
    .readdirSync(RUNS_DIR)
    .filter((f) => f.startsWith(prefix) && f.endsWith(".md") && f !== `${runId}.board.md`)
    .filter((f) => {
      const s = f.slice(prefix.length, -3);
      return s && !s.includes(".") && isWorkstreamLedgerFile(path.join(RUNS_DIR, f));
    })
    .map((f) => f.slice(prefix.length, -3))
    .sort();
}

// Board lines: `- #<n> | <ISO time> | <from> → <to> | <kind> | <paths or -> | <text>`
function readBoard(runId) {
  const file = boardFilePath(runId);
  if (!fs.existsSync(file)) return null;
  const posts = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^- #(\d+) \| (\S+) \| (\S+) → (\S+) \| (\w+) \| ([^|]*) \|\s?(.*)$/);
    if (!m) continue;
    const paths = m[6].trim() === "-" ? [] : m[6].split(",").map((p) => p.trim()).filter(Boolean);
    posts.push({ n: Number(m[1]), at: m[2], from: m[3], to: m[4], kind: m[5], paths, text: m[7] });
  }
  return { file, posts };
}

function normClaim(p) {
  return String(p).trim().replace(/^\.\//, "").replace(/\/?\*.*$/, "").replace(/\/+$/, "");
}
// Two claims overlap when one is the other or contains it ("app/ui" and "app/ui/shop.gd"); "" claims everything.
function claimsOverlap(a, b) {
  const x = normClaim(a), y = normClaim(b);
  return x === "" || y === "" || x === y || x.startsWith(y + "/") || y.startsWith(x + "/");
}
// Replay claims and releases into who holds what now. `done` releases everything the stream held.
function activeClaims(posts) {
  const held = new Map();
  for (const p of posts) {
    if (!held.has(p.from)) held.set(p.from, []);
    const mine = held.get(p.from);
    if (p.kind === "claim") for (const path_ of p.paths) if (!mine.includes(path_)) mine.push(path_);
    if (p.kind === "release") held.set(p.from, p.paths.length ? mine.filter((x) => !p.paths.some((r) => claimsOverlap(r, x) && normClaim(r).length <= normClaim(x).length)) : []);
    if (p.kind === "done") held.set(p.from, []);
  }
  for (const [k, v] of held) if (!v.length) held.delete(k);
  return held;
}

// A contract post's text starts with `[owner: <stream|all>]` (and `, replaces #<n>` when it supersedes one).
// The owner implements it; `all` means each workstream implements its own side.
const CONTRACT_HEAD_RE = /^\[owner: ([a-z0-9-]+)(?:, replaces #(\d+))?\]\s*/;
function parseContract(p) {
  const m = p.text.match(CONTRACT_HEAD_RE);
  return { owner: m ? m[1] : null, replaces: m?.[2] ? Number(m[2]) : null, text: m ? p.text.slice(m[0].length) : p.text };
}
const refsPost = (text, n) => new RegExp(`#${n}(?!\\d)`).test(text);

// What the board says now: who holds which paths, which contracts are settled, which asks are open.
// A contract is settled when it has an owner and every Lead that must implement it (other than the
// proposer) has acked it. An ask closes when the asked side answers, or releases the paths it asked about.
function boardState(posts, streams) {
  const done = new Set(posts.filter((p) => p.kind === "done").map((p) => p.from));
  const contracts = posts.filter((p) => p.kind === "contract").map((p) => {
    const c = parseContract(p);
    const acks = [...new Set(posts.filter((q) => q.kind === "ack" && q.n > p.n && refsPost(q.text, p.n)).map((q) => q.from))];
    const must = c.owner === "all" ? streams.filter((s) => s !== p.from) : c.owner && c.owner !== p.from ? [c.owner] : [];
    // The Coordinator's ack ("#n verified") settles a contract it has checked on the branches itself.
    const missingAcks = acks.includes("coordinator") ? [] : must.filter((s) => !acks.includes(s));
    return { n: p.n, by: p.from, owner: c.owner, ...(c.replaces ? { replaces: c.replaces } : {}), text: c.text, acks, missingAcks };
  });
  const replaced = new Set(contracts.map((c) => c.replaces).filter(Boolean));
  for (const c of contracts) {
    c.state = replaced.has(c.n) ? "replaced" : !c.owner ? "no owner" : c.missingAcks.length ? "waiting for acks" : "settled";
  }
  const openAsks = posts
    .filter((p) => p.kind === "ask")
    .filter((p) => !posts.some((q) => q.n > p.n && (
      (q.kind === "answer" && (q.to === p.from || q.to === "all") && (p.to === "all" || q.from === p.to || q.from === "coordinator")) ||
      (q.kind === "release" && p.paths.length && (p.to === "all" || q.from === p.to) && q.paths.some((r) => p.paths.some((x) => claimsOverlap(r, x))))
    )))
    .map((p) => ({ n: p.n, from: p.from, to: p.to, paths: p.paths, text: p.text, ...(done.has(p.to) ? { note: `${p.to} has posted done; its Lead won't read this` } : {}) }));
  return { done, claims: Object.fromEntries(activeClaims(posts)), contracts, openAsks };
}

// Contracts and asks still unsettled, for one workstream (`done`) or the whole run (integration pass).
function unsettled(state, stream = null) {
  const live = state.contracts.filter((c) => c.state !== "replaced" && c.state !== "settled");
  const issues = [];
  for (const c of live) {
    if (stream && c.by !== stream && c.owner !== stream && !c.missingAcks.includes(stream)) continue;
    issues.push({ contract: c.n, by: c.by, owner: c.owner, state: c.state, ...(c.missingAcks.length ? { missingAcks: c.missingAcks } : {}), text: c.text });
  }
  for (const a of state.openAsks) {
    if (stream && a.to !== stream && a.from !== stream) continue;
    issues.push({ ask: a.n, from: a.from, to: a.to, text: a.text });
  }
  return issues;
}

// The run ledger's Workstreams rows: `- <stream> | ledger: .. | branch: .. | lead: .. | thread: .. | status: ..`
// (the Coordinator fills lead/thread/status as it dispatches each Lead).
function workstreamRows(runId) {
  const rows = {};
  let text = "";
  try { text = fs.readFileSync(runLedgerPath(runId), "utf8"); } catch { return rows; }
  const sec = text.split(/^## Workstreams\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  for (const line of sec.split("\n")) {
    const name = line.match(/^- ([a-z0-9-]+) \|/)?.[1];
    if (!name) continue;
    const field = (k) => {
      const v = line.match(new RegExp(`\\| ${k}: \`?([^|\`]+?)\`?\\s*(?:\\||$)`))?.[1]?.trim();
      return v && v !== "(pending)" ? v : null;
    };
    rows[name] = { branch: field("branch"), lead: field("lead"), thread: field("thread"), status: field("status") };
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------
// Boxes: other machines a run's workers may use. The swarm doesn't start, stop or configure them: the
// Coordinator gets a run's boxes from the user's own box skill, asks T3 what each can run (providers signed
// in, projects there) and registers that list with `boxes register`. Workers then spread evenly over this
// machine and the run's boxes, unless the Lead pins one with --place. A box is skipped only for
// correctness: the picked provider isn't signed in there, this repo's project isn't there, or it is cooled
// down. Leads always stay on this machine. finish lists the run's boxes so the Coordinator releases them.
// ---------------------------------------------------------------------------------------------------

// "git@github.com:Owner/Repo.git", "https://user:token@github.com/owner/repo", "ssh://git@host:22/o/r.git"
// -> "github.com/owner/repo", the form T3 gives as a project's repositoryIdentity.canonicalKey.
function canonicalRepoKey(url) {
  const s = String(url || "").trim();
  let host, p;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      host = u.hostname;
      p = decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(s);
    if (!scp) return null;
    [, host, p] = scp;
  }
  p = p.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host && p ? `${host}/${p}`.toLowerCase() : null;
}
let repoKeyMemo;
function currentRepoKey() {
  if (repoKeyMemo !== undefined) return repoKeyMemo;
  try {
    repoKeyMemo = canonicalRepoKey(execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    repoKeyMemo = null;
  }
  return repoKeyMemo;
}

// A run's boxes live in <runId>.boxes.json, as the Coordinator registered them. finish archives it.
let cliFlags = {};
const leasePath = (runId) => path.join(RUNS_DIR, `${path.basename(String(runId))}.boxes.json`);
function readLease(runId) {
  try {
    const j = JSON.parse(fs.readFileSync(leasePath(runId), "utf8"));
    return Array.isArray(j?.machines) ? j : null;
  } catch {
    return null;
  }
}
// The run a pick belongs to: --run, else the swarm/<runId>[--<stream>] branch this checkout is on.
let runMemo;
let branchStreamMemo = null;
function currentRun() {
  if (cliFlags.direct) return null;
  if (typeof cliFlags.run === "string") return cliFlags.run;
  if (runMemo !== undefined) return runMemo;
  runMemo = null;
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const rest = /^swarm\/(.+)$/.exec(branch)?.[1];
    if (rest) {
      const cands = [rest, rest.includes("--") ? rest.slice(0, rest.lastIndexOf("--")) : null].filter(Boolean);
      runMemo = cands.find((c) => fs.existsSync(runLedgerPath(c))) || null;
      if (runMemo && runMemo !== rest) branchStreamMemo = rest.slice(runMemo.length + 2) || null;
    }
  } catch {}
  return runMemo;
}
// The workstream a pick belongs to: --stream, else the swarm/<run>--<stream> branch this checkout is on.
function currentStream() {
  if (typeof cliFlags.stream === "string") return slugify(cliFlags.stream).slice(0, 24) || null;
  currentRun();
  return typeof cliFlags.run === "string" ? null : branchStreamMemo;
}
// Check a `boxes register` payload: the run's boxes from the box skill, with what T3 says each can run.
function parseRegisterInput(raw) {
  let list;
  try {
    list = JSON.parse(raw);
  } catch (err) {
    return { error: `register needs a JSON array: ${err.message}` };
  }
  if (!Array.isArray(list)) return { error: "register needs a JSON array of { label, environmentId, providers, projects }." };
  const errors = [], labels = new Set(), ids = new Set();
  list.forEach((m, i) => {
    if (!m || typeof m !== "object" || typeof m.label !== "string" || !m.label || typeof m.environmentId !== "string" || !m.environmentId) {
      return errors.push(`entry ${i} needs the box's label and T3 environmentId.`);
    }
    if (labels.has(m.label) || ids.has(m.environmentId)) errors.push(`entry ${i}: ${m.label} is listed twice.`);
    labels.add(m.label);
    ids.add(m.environmentId);
    if (m.providers !== undefined && !(Array.isArray(m.providers) && m.providers.every((p) => typeof p === "string"))) errors.push(`entry ${i}: providers must be an array of provider ids.`);
    const projects = m.projects ?? {};
    if (typeof projects !== "object" || Array.isArray(projects) || !Object.values(projects).every((v) => typeof v === "string")) {
      errors.push(`entry ${i}: projects must map each project's canonicalKey (e.g. "github.com/owner/repo") to its project id there.`);
    }
  });
  if (errors.length) return { error: errors.join(" ") };
  return { machines: list.map((m) => ({ label: m.label, environmentId: m.environmentId, ...(Array.isArray(m.providers) ? { providers: m.providers } : {}), projects: m.projects || {} })) };
}

// Where a pick may go: this machine plus the run's registered boxes. Empty (no placement: it runs here)
// when the pick's run is unknown or has no boxes.
let placesMemo;
function runPlaces() {
  if (placesMemo) return placesMemo;
  const run = currentRun();
  const repo = currentRepoKey();
  const boxes = (run ? readLease(run)?.machines || [] : []).map((m) => {
    const projects = Object.fromEntries(Object.entries(m.projects || {}).map(([k, v]) => [String(k).toLowerCase(), String(v)]));
    return {
      id: String(m.environmentId), label: String(m.label), local: false,
      providers: Array.isArray(m.providers) ? new Set(m.providers.map(String)) : null,
      projectId: repo ? projects[repo] || null : null,
      repo,
    };
  });
  return (placesMemo = { run, envs: boxes.length ? [{ id: null, label: "local", local: true }, ...boxes] : [] });
}
function boxSummary(e) {
  return {
    label: e.label,
    ...(e.local ? { local: true } : { environmentId: e.id, providers: e.providers ? [...e.providers] : "any", projectHere: e.projectId || null }),
  };
}

// t3-box-router's files, read-only (T3_BOXES_HOME or ~/.t3/boxes). One cooldown store: a machine the router
// has cooled down counts as cooled down here too, so the two never disagree about a box.
let routerMemo;
const router = () => (routerMemo ??= readRouter());

const envKey = (env) => `env:${env.label}`;
function envCooldown(health, env) {
  for (const k of [envKey(env), env.id && `env:${env.id}`].filter(Boolean)) {
    const c = health.cooldowns[k];
    if (c && Date.parse(c.until) > Date.now()) return k;
  }
  if (routerCooldown(router(), env.label)) return `router-cooldown:${env.label}`;
  return null;
}

// Machine labels some live run still uses: this machine plus every registered box of every run in runs/.
function liveEnvLabels() {
  const labels = new Set(["local"]);
  try {
    for (const f of fs.readdirSync(RUNS_DIR)) {
      if (!f.endsWith(".boxes.json")) continue;
      for (const m of readLease(f.slice(0, -".boxes.json".length))?.machines || []) labels.add(String(m.label));
    }
  } catch {}
  return labels;
}
function pruneEnvCredits(health) {
  const live = liveEnvLabels();
  const pruned = Object.keys(health.credits.envs).filter((k) => !live.has(k));
  for (const k of pruned) delete health.credits.envs[k];
  return pruned;
}
// Why a box can't take this delegate, or null when it can. Correctness only, no policy.
function envMisfit(health, e, { provider }) {
  if (e.local) return envCooldown(health, e) ? `cooldown:${envKey(e)}` : null;
  if (e.providers && provider && !e.providers.has(provider)) return `provider ${provider} not signed in there`;
  if (!e.projectId) return e.repo ? `no project for ${e.repo} there` : "this checkout has no origin remote, so no project there matches it";
  const cd = envCooldown(health, e);
  return cd ? (cd.startsWith("router-cooldown:") ? cd : `cooldown:${cd}`) : null;
}
/**
 * Choose where one worker runs: spread evenly over this machine and the run's boxes that can take it.
 * `place`: "local", "box" (any of the run's boxes) or a box label. Returns { env, skipped? } (env null
 * without boxes: it runs here) or { error, skipped? }.
 */
function chooseEnvironment(config, health, { provider, place = null, batch = null }) {
  const { envs, run } = runPlaces();
  if (envs.length === 0) {
    return place && place !== "local"
      ? { error: run ? `Run ${run} has no boxes registered (boxes register).` : "No run found for this pick: pass --run <runId>, or pick from the run's swarm/ branch." }
      : { env: null };
  }
  const skipped = [];
  const eligible = [];
  for (const e of envs) {
    const why = envMisfit(health, e, { provider });
    if (why) skipped.push({ environment: e.label, reason: why });
    else eligible.push(e);
  }
  let pool = eligible;
  if (place === "local") pool = eligible.filter((e) => e.local);
  else if (place === "box") pool = eligible.filter((e) => !e.local);
  else if (place) {
    const e = envs.find((x) => x.label === place || x.id === place);
    if (!e) return { error: `Unknown box "${place}". This run has: ${envs.filter((x) => !x.local).map((x) => x.label).join(", ")}.` };
    pool = eligible.filter((x) => x === e);
    if (!pool.length) return { error: `Can't place on ${e.label}: ${skipped.find((s) => s.environment === e.label)?.reason}.` };
  }
  if (!pool.length) return { error: `Nowhere to run this (${place || "any"}, ${provider}).`, skipped };
  pruneEnvCredits(health);
  const { chosen } = swrrPick(
    health.credits.envs,
    pool.map((e) => ({ e, id: e.label, weight: 1 })),
    (c) => batch?.get(c.id) || 0
  );
  if (batch) batch.set(chosen.id, (batch.get(chosen.id) || 0) + 1);
  return { env: chosen.e, ...(skipped.length ? { skipped } : {}) };
}
// Fold a placement into a pick: a box gets target.environmentId + projectId. `skipped` says why a box was
// passed over, so work that stays here (provider not signed in, project not on the box) shows.
function applyPlacement(pick, env, skipped) {
  if (!env) return pick;
  if (!env.local) pick.target = { ...pick.target, environmentId: env.id, projectId: env.projectId };
  pick.placement = { environment: env.label, remote: !env.local, ...(env.id ? { environmentId: env.id, projectId: env.projectId } : {}) };
  // T3 runs a task on a linked machine in that machine's checkout and refuses isolation "worktree" there.
  if (!env.local) pick.placement.note = `Runs in ${env.label}'s own checkout: leave isolation out (T3 refuses "worktree" there) and have the worker start in its own worktree from origin/<branch> (lead-brief: Machines).`;
  if (skipped?.length) pick.placement.skipped = skipped;
  return pick;
}

// ---------------------------------------------------------------------------------------------------
// Waves: in-flight worker picks per run (or workstream), so the wave cap holds across calls. A pick stays
// in health.activeWaves[<run>[#<stream>]] until `report` names it (or 2 hours pass). Only picks that run on
// this machine count against the cap; box placements are bounded by the router's slots.
// ---------------------------------------------------------------------------------------------------
const waveKeyOf = (run, stream) => (run ? (stream ? `${run}#${stream}` : run) : null);
function ledgerText(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}
function goalGaps(text) {
  const sections = text.replace(/\r\n/g, "\n").split(/^## /m).map((section) => section.split("\n"));
  const checklist = sections.find(([heading]) => heading.trim() === "Completion Checklist");
  if (!checklist) return null;
  const criteria = checklist.filter((line) => /^\s*[-*+] \[[ xX]\] /.test(line));
  const tasks = sections.find(([heading]) => heading.trim() === "Tasks") || [];
  return [
    ...(criteria.length ? [] : ["Add at least one completion criterion."]),
    ...criteria.filter((line) => !/^\s*[-*+] \[[xX]\] .+ \| evidence: \S/.test(line)),
    ...tasks.filter((line) => /^\s*[-*+] \[ \] /.test(line)),
  ];
}
function scopeLedger(run, stream) {
  return stream && fs.existsSync(streamLedgerPath(run, stream)) ? streamLedgerPath(run, stream) : runLedgerPath(run);
}
function waveCap(config, run, stream) {
  const m = run ? ledgerText(scopeLedger(run, stream)).match(/`maxParallel: (\d+)`/) : null;
  return m ? Number(m[1]) : config.defaults?.maxParallelWorkers ?? 4;
}
function integrationBranchOf(run, stream) {
  const m = ledgerText(scopeLedger(run, stream)).match(/\*\*Integration Branch:\*\* `([^`]+)`/);
  return m ? m[1] : `swarm/${run}${stream && stream !== "integrate" ? `--${stream}` : ""}`;
}
const localInFlight = (list) => (list || []).filter((w) => !w.remote).length;

// The Tasks row for a pick, ready to paste once the task is dispatched (fill <task> and <taskId>).
function ledgerRow(pick) {
  const env = pick.placement?.environment || "local";
  return `- [ ] <task> | ${pick.tier}:${pick.depth} | ${pick.provider}:${pick.model} | place:${env} | slot:${pick.waveSlot} | taskId:<taskId> | branch@sha | loops:0 | pending`;
}

/**
 * Pick a wave of workers (pick-worker is a wave of one). Placement:
 *   - the run holds a t3-box-router lease and the caller didn't pin a machine (no --place, or box/auto):
 *     each pick is booked with `box-router place`, so the router is the one placement authority;
 *   - otherwise: the pinned --place (honoured as is, no second booking), or the even spread over the run's
 *     registered boxes (chooseEnvironment), or no placement at all.
 * Any failure rolls back router bookings and saves nothing.
 */
async function pickWave(config, health, specs, opts) {
  const { avoidSet, excludeSet, readOnly = false, forceWave = false, needs = null, prefers = null, base: optBase = null, branch: optBranch = null, strict = false, fallback = false } = opts;
  const run = currentRun();
  const stream = run ? currentStream() : null;
  const waveKey = waveKeyOf(run, stream);
  let place = opts.place;
  const lease = activeLease(router(), run);
  const delegate = Boolean(lease) && (!place || place === "box" || place === "auto");
  // Mode 1 (--direct) box placement is strictly opt-in via --place box|auto|<label> or --needs/--prefers.
  // Read-only direct reviews stay local unless explicitly pinned with --place so they see the local diff.
  const directOptIn = Boolean(cliFlags.direct) && !run && place !== "local" && (Boolean(place) || Boolean(needs) || Boolean(prefers));
  const directRouter = directOptIn && !(readOnly && !place);
  // Hard direct constraints (--needs or explicit --place box|<label>) must fail rather than silently running local;
  // only --place auto and --prefers allow soft local fallback.
  const hardDirect = directRouter && (Boolean(needs) || (Boolean(place) && place !== "auto"));
  if (place === "auto") place = null;
  const script = delegate ? routerScript(router(), SKILL_DIR) : null;
  if (delegate && !script) {
    return { ok: false, status: "router_unavailable", error: `Run ${run} holds a t3-box-router lease, but box-router.mjs wasn't found (box config scriptPath, or ../t3-box-router next to this skill).`, hint: "Place with the router yourself, then pin its label here with --place <label> (--place local for a local placement)." };
  }
  if (directRouter && !optBase) {
    return { ok: false, error: "Direct box placement requires --base <branch> (pushed to origin) so the remote worker knows what to check out." };
  }
  if (directRouter && optBranch && specs.length > 1) {
    return { ok: false, error: "--branch can only be used with a single worker pick; omit --branch for multi-worker --direct picks so each worker gets its own branch." };
  }
  const hasRouterConfig = Boolean(router().config);
  const directScript = directRouter && hasRouterConfig ? routerScript(router(), SKILL_DIR) : null;
  const booked = [];
  const rollbackScript = script || directScript;
  const rollback = () => { if (rollbackScript) for (const id of booked) routerRelease(rollbackScript, id); };
  const base = delegate ? integrationBranchOf(run, stream) : optBase;
  const active = health.activeWaves[waveKey] || [];
  const batchCounts = new Map();
  if (hasSessionCaps(config) && active.length) {
    const configuredBuckets = new Map(configuredEntries(config).map(({ entry }) => [entryId(entry), getBucket(config, entry)]));
    for (const worker of active) {
      const bucket = worker.bucket || configuredBuckets.get(worker.model);
      if (bucket) batchCounts.set(bucket, (batchCounts.get(bucket) || 0) + 1);
    }
  }
  const envBatch = new Map();
  const picks = [];
  const directBooked = [];
  for (const spec of specs) {
    const parsed = parseSpec(spec, config.defaults?.workerDepth || "medium");
    if (parsed.error) {
      rollback();
      return { ok: false, error: parsed.error };
    }
    const pick = await selectOneWorker(config, health, parsed.tier, parsed.depth, avoidSet, excludeSet, batchCounts, { place, envBatch, delegate: delegate || directRouter, strict, fallback });
    if (!pick.ok) {
      rollback();
      return pick;
    }
    if (delegate) {
      const placed = routerPlace(script, { run, provider: pick.provider, base, place: place === "box" ? "box" : null, needs, prefers, readOnly });
      if (!placed.ok) {
        rollback();
        const { ok: _ok, ...rest } = placed;
        return {
          ...rest,
          ok: false,
          status: placed.needsObservation ? "needs_observation" : "placement_failed",
          error: `box-router couldn't place ${parsed.tier}:${parsed.depth} (${pick.provider}:${pick.model}): ${placed.error || "no placement"}`,
          hint: placed.needsObservation
            ? "Do what needsObservation asks (box-router observe), then pick again."
            : "Nothing was booked. Place with the router on another machine or locally, and pin it here with --place <label>.",
        };
      }
      booked.push(placed.placement.slot?.id);
      const remote = placed.placement.remote === true || (placed.placement.label !== "local" && Boolean(placed.target?.environmentId));
      if (remote) pick.target = { ...pick.target, environmentId: placed.target.environmentId, projectId: placed.target.projectId };
      pick.placement = {
        environment: placed.placement.label,
        remote,
        via: "t3-box-router",
        ...(remote ? { environmentId: placed.target.environmentId, projectId: placed.target.projectId } : {}),
        ...(placed.placement.slot ? { slot: placed.placement.slot } : {}),
        ...(placed.placement.why ? { why: placed.placement.why } : {}),
      };
      if (placed.briefAddendum) pick.briefAddendum = placed.briefAddendum;
      if (placed.notes?.length) pick.placement.notes = placed.notes;
    } else if (directRouter) {
      if (!directScript) {
        const missingReason = hasRouterConfig
          ? "t3-box-router config exists, but box-router.mjs was not found (config scriptPath, or ../t3-box-router next to this skill)."
          : "t3-box-router is not configured on this machine.";
        if (hardDirect) {
          rollback();
          return { ok: false, status: "router_unavailable", error: missingReason };
        }
        pick.placementFallback = { reason: `${missingReason} Running locally.` };
      } else {
        const directBranch = readOnly ? null : optBranch || `direct/w-${crypto.randomBytes(4).toString("hex")}`;
        const placed = routerPlace(directScript, { run: null, provider: pick.provider, base, branch: directBranch, place, needs, prefers, readOnly });
        if (!placed.ok) {
          if (placed.usage === true || hardDirect) {
            rollback();
            const { ok: _ok, ...rest } = placed;
            return {
              ...rest,
              ok: false,
              status: placed.needsObservation ? "needs_observation" : "placement_failed",
              error: `box-router couldn't place ${parsed.tier}:${parsed.depth} (${pick.provider}:${pick.model}): ${placed.error || "no placement"}`,
            };
          }
          pick.placementFallback = {
            reason: placed.error || "box-router could not place remotely; running locally.",
            ...(placed.needsObservation ? { needsObservation: placed.needsObservation } : {}),
            ...(placed.skipped ? { skipped: placed.skipped } : {}),
          };
        } else {
          const remote = placed.placement.remote === true || (placed.placement.label !== "local" && Boolean(placed.target?.environmentId));
          if (!remote) {
            if (placed.placement.slot?.id) routerRelease(directScript, placed.placement.slot.id);
            pick.placementFallback = {
              reason: placed.placement.why || "box-router selected local; running locally.",
              ...(placed.higherTierSkipped ? { higherTierSkipped: placed.higherTierSkipped } : {}),
            };
          } else {
            const slotId = placed.placement.slot?.id;
            if (slotId) {
              booked.push(slotId);
              directBooked.push({
                id: slotId,
                at: new Date().toISOString(),
                ...(placed.placement.slot?.expiresAt ? { expiresAt: placed.placement.slot.expiresAt } : {}),
                model: `${pick.provider}:${pick.model}`,
                environment: placed.placement.label,
                via: "t3-box-router",
              });
            }
            pick.target = { ...pick.target, environmentId: placed.target.environmentId, projectId: placed.target.projectId };
            pick.placement = {
              environment: placed.placement.label,
              remote: true,
              via: "t3-box-router",
              environmentId: placed.target.environmentId,
              projectId: placed.target.projectId,
              ...(placed.placement.slot ? { slot: placed.placement.slot } : {}),
              ...(placed.placement.why ? { why: placed.placement.why } : {}),
            };
            if (placed.briefAddendum) pick.briefAddendum = placed.briefAddendum;
            if (placed.notes?.length) pick.placement.notes = placed.notes;
          }
        }
      }
    }
    if (readOnly) pick.readOnly = true;
    pick.waveSlot = pick.placement?.slot?.id || crypto.randomBytes(4).toString("hex");
    pick.ledgerRow = ledgerRow(pick);
    picks.push(pick);
  }

  const cap = waveCap(config, run, stream);
  const inFlight = localInFlight(active);
  const adding = picks.filter((p) => !p.placement?.remote).length;
  if (waveKey && !forceWave && inFlight + adding > cap) {
    rollback();
    return {
      ok: false,
      status: "wave_cap",
      error: `${inFlight} local worker(s) are still in flight for ${waveKey} and this asks for ${adding} more: over the wave cap of ${cap} (maxParallel).`,
      cap,
      localAvailable: Math.max(0, cap - inFlight),
      inFlight: active.filter((w) => !w.remote),
      hint: `Report each worker that has returned: report --run ${run}${stream ? ` --stream ${stream}` : ""} --slot <waveSlot> --model <provider:model> --outcome done|blocked|quota. Or pass --force-wave when the extra load is intended.`,
    };
  }
  if (waveKey) {
    const at = new Date().toISOString();
    health.activeWaves[waveKey] = [
      ...active,
      ...picks.map((p) => ({ id: p.waveSlot, at, model: `${p.provider}:${p.model}`, bucket: p.bucket, tier: `${p.tier}:${p.depth}`, environment: p.placement?.environment || "local", remote: Boolean(p.placement?.remote), ...(p.placement?.via ? { via: p.placement.via } : {}) })),
    ];
  }
  if (directBooked.length) {
    health.directSlots = [...(health.directSlots || []), ...directBooked];
  }
  const buckets = [...new Set(picks.flatMap((p) => p.eligibleBuckets || []))];
  return {
    ok: true,
    picks,
    ...(run ? { run } : {}),
    ...(waveKey ? { wave: { key: waveKey, cap, localInFlight: inFlight + adding, ...(forceWave ? { forced: true } : {}) } } : {}),
    ...(delegate || directBooked.length ? { placedBy: "t3-box-router" } : {}),
    ...singleBucketInfo(buckets, [...new Set(picks.map((p) => p.tier))].join("+")),
  };
}

// --reset: a duration ("1h42m", "90") or an ISO time. { untilMs } (null when absent) or { error }.
function parseReset(raw) {
  if (raw === undefined) return { untilMs: null };
  if (typeof raw !== "string") return { error: "--reset needs a duration (e.g. 1h42m) or an ISO time." };
  const mins = parseDurationMinutes(raw);
  if (Number.isFinite(mins) && mins >= 1) return { untilMs: Date.now() + Math.min(mins, MAX_COOLDOWN_MINUTES) * 60_000 };
  const t = Date.parse(raw);
  if (Number.isFinite(t) && t > Date.now()) return { untilMs: Math.min(t, Date.now() + MAX_COOLDOWN_MINUTES * 60_000) };
  return { error: `Invalid --reset "${raw}". Use a duration (45m, 1h42m, 7d) or a future ISO time.` };
}

// The cooldown a quota report gets. With a usage snapshot for the provider: an exhausted group cools that
// model and every configured model in the same group (one provider:model key each) until the provider's own
// reset time; a group with quota left means the error was transient, so the cooldown is short. Without one,
// the reporter's --reset (else defaults.cooldownMinutes) stands.
function planQuotaCooldown(config, { provider, model, id, untilMs }) {
  const snap = usageSnapshots[provider];
  const groups = groupsFor(snap, model);
  if (!groups.length) return { untilMs, siblings: [] };
  const source = probeSource(provider);
  const ex = exhaustion(snap, model, usageMinRemaining(config));
  if (ex) {
    const siblings = [...new Set(configuredEntries(config)
      .filter(({ entry }) => entry.provider === provider && groupsFor(snap, entry.model).some((g) => ex.groups.includes(g.name)))
      .map(({ entry }) => entryId(entry)))].filter((x) => x !== id);
    const resetMs = ex.resetAt ? Math.min(Date.parse(ex.resetAt), Date.now() + MAX_COOLDOWN_MINUTES * 60_000) : untilMs;
    return {
      untilMs: resetMs,
      siblings,
      usage: { source, group: ex.group, exhausted: ex.exhausted, resetAt: ex.resetAt, ...(siblings.length ? { alsoCooled: siblings } : {}), ...(untilMs && ex.resetAt ? { replacedReset: new Date(untilMs).toISOString() } : {}) },
    };
  }
  const names = groups.map((g) => g.name).join(" + ");
  const shortMs = Date.now() + transientQuotaMinutes(config) * 60_000;
  return {
    untilMs: untilMs ? Math.min(untilMs, shortMs) : shortMs,
    siblings: [],
    usage: { source, group: names, transient: true, note: `${names} still has quota, so this error was transient: cooled down for at most ${transientQuotaMinutes(config)} minutes.` },
  };
}

// `cooldown <key>` when every model it blocks is on one probed provider: re-probe, then per quota group take
// its real reset when exhausted, else the requested time capped at the group's next refresh (or the transient
// cap when nothing in it is waiting to refresh). The key's cooldown lasts until the latest of those. Null
// (requested time stands) for other keys, or when the probe fails or a model isn't in any group.
async function planManualCooldown(config, affects, untilMs) {
  const providers = [...new Set(affects.map((a) => a.provider))];
  if (providers.length !== 1 || !probedProviders().includes(providers[0]) || !probeEnabled(config, providers[0])) return null;
  await prefetchUsage(config, { force: providers });
  const snap = usageSnapshots[providers[0]];
  const groups = new Map();
  for (const a of affects) {
    const gs = groupsFor(snap, a.model);
    if (!gs.length) return null;
    for (const g of gs) groups.set(g.name, g);
  }
  const min = usageMinRemaining(config);
  const quotaLeft = [];
  const perGroup = [];
  for (const g of groups.values()) {
    const ex = exhaustedWindows(g, min);
    if (ex.length) {
      if (ex.some((w) => !w.resetAt)) return null; // exhausted with no known reset: keep the requested time
      perGroup.push({ group: g.name, exhausted: true, untilMs: Math.max(...ex.map((w) => Date.parse(w.resetAt))) });
      continue;
    }
    quotaLeft.push(g.name);
    const resets = g.windows.map((w) => w.resetAt).filter(Boolean).map(Date.parse);
    const capMs = resets.length ? Math.max(...resets) : Date.now() + transientQuotaMinutes(config) * 60_000;
    perGroup.push({ group: g.name, exhausted: false, untilMs: Math.min(untilMs, capMs) });
  }
  // An exhausted group blocks its models until its reset; otherwise the key lasts until the latest cap.
  const blocking = perGroup.filter((x) => x.exhausted);
  // Some groups out, some with quota: one key over all of them would hold the healthy groups until the
  // exhausted group's reset (an Antigravity Gemini cap hid its Claude models for days that way). Split it:
  // one provider:model cooldown per model in an exhausted group, and nothing for the rest.
  if (blocking.length && blocking.length < perGroup.length) {
    const outGroups = new Map(blocking.map((x) => [x.group, x.untilMs]));
    const cool = [];
    const spared = [];
    for (const a of affects) {
      const gs = groupsFor(snap, a.model).filter((g) => outGroups.has(g.name));
      if (gs.length) cool.push({ id: `${a.provider}:${a.model}`, group: gs.map((g) => g.name).join(" + "), untilMs: Math.min(Math.max(...gs.map((g) => outGroups.get(g.name))), Date.now() + MAX_COOLDOWN_MINUTES * 60_000) });
      else spared.push({ id: `${a.provider}:${a.model}`, group: groupsFor(snap, a.model).map((g) => g.name).join(" + ") });
    }
    return {
      untilMs: Math.max(...cool.map((c) => c.untilMs)),
      split: { cool, spared },
      source: probeSource(providers[0]),
      usage: {
        source: probeSource(providers[0]),
        groups: perGroup.map((x) => ({ group: x.group, exhausted: x.exhausted, until: new Date(x.untilMs).toISOString() })),
      },
    };
  }
  const finalMs = Math.min(Math.max(...(blocking.length ? blocking : perGroup).map((x) => x.untilMs)), Date.now() + MAX_COOLDOWN_MINUTES * 60_000);
  return {
    untilMs: finalMs,
    quotaLeft: blocking.length ? null : quotaLeft,
    source: probeSource(providers[0]),
    usage: {
      source: probeSource(providers[0]),
      groups: perGroup.map((x) => ({ group: x.group, exhausted: x.exhausted, until: new Date(x.untilMs).toISOString() })),
      ...(finalMs !== untilMs ? { requestedUntil: new Date(untilMs).toISOString() } : {}),
    },
  };
}

// Providers whose models sit in separate quota groups, by model id. A key that covers models from two of a
// provider's groups blocks healthy models whenever only one group ran out.
const SPLIT_QUOTA_GROUPS = { antigravity: (model) => (/^gemini/i.test(model) ? "gemini" : "claude-gpt") };
function mixesQuotaGroups(affects) {
  for (const [provider, groupOf] of Object.entries(SPLIT_QUOTA_GROUPS)) {
    if (new Set(affects.filter((a) => a.provider === provider && a.model).map((a) => groupOf(a.model))).size > 1) return true;
  }
  return false;
}

// A quota error on one model: cool down that model only (the narrowest key) until the reset, and remember
// the error on its bucket so Lead picks steer away from that bucket for defaults.quotaSkipHours.
function recordQuota(config, health, id, { untilMs = null, reason = "quota" } = {}) {
  const colon = id.indexOf(":");
  const entry = configuredEntries(config).find(({ entry: e }) => entryId(e) === id)?.entry || { provider: id.slice(0, colon), model: id.slice(colon + 1) };
  const bucket = getBucket(config, entry);
  const minutes = untilMs ? Math.ceil((untilMs - Date.now()) / 60_000) : config.defaults?.cooldownMinutes ?? 60;
  const until = new Date(untilMs || Date.now() + minutes * 60_000).toISOString();
  const at = new Date().toISOString();
  health.cooldowns[id] = { until, minutes, reason, setAt: at };
  health.recentQuotaErrors[bucket] = { at, model: id, reason, resetAt: until };
  return { cooldownKey: id, bucket, resetAt: until };
}

// Drop a reported worker from its wave: by --slot, else the oldest in-flight pick of that model.
function releaseWave(health, { run, stream, slot, model }) {
  // Slot ids are unique, so --slot searches every wave (a workstream Lead may report with --run only).
  const keys = slot ? Object.keys(health.activeWaves) : run ? [waveKeyOf(run, stream)] : [];
  for (const key of keys) {
    const list = health.activeWaves[key] || [];
    const i = slot ? list.findIndex((w) => w.id === slot) : list.findIndex((w) => w.model === model);
    if (i === -1) continue;
    const [gone] = list.splice(i, 1);
    if (list.length) health.activeWaves[key] = list;
    else delete health.activeWaves[key];
    return { waveKey: key, ...gone };
  }
  return null;
}

// Pop a direct router booking by explicit box-slot ID (Mode 1 --direct picks).
function releaseDirectSlot(health, boxSlot) {
  const list = health.directSlots;
  if (!boxSlot || !Array.isArray(list) || !list.length) return null;
  const i = list.findIndex((s) => s?.id === boxSlot);
  if (i === -1) return null;
  const [gone] = list.splice(i, 1);
  return gone;
}

// report --outcome quota on the run's current Lead: when it failed within 5 minutes of dispatch it did no
// real work, so pick the next Lead now (chooseLead returns its turn credit and records failoverFrom).
// Later than that, only suggest the pick: the Coordinator re-dispatches with the failover note.
async function leadAutoFailover(config, health, { runId, stream, id }) {
  if (!runId) return null;
  const pickKey = waveKeyOf(runId, stream);
  const prior = health.leadPicks[pickKey];
  if (!prior || prior.id !== id) return null;
  const pickCmd = `pick-lead --run ${runId}${stream ? ` --stream ${stream}` : ""} --depth ${prior.depth || config.defaults?.leadDepth || "high"}`;
  if (!(Date.now() - Date.parse(prior.at) < LEAD_AUTO_FAILOVER_MS)) {
    return { automatic: false, failedLead: id, next: `${pickCmd} (records failoverFrom; re-dispatch with the failover note)` };
  }
  prior.failedReason = "quota";
  const depth = prior.depth || config.defaults?.leadDepth || "high";
  const picked = await pickLeadFor(config, health, { depth, runId, stream });
  if (!picked.ok) return { automatic: true, failedLead: id, ok: false, status: "no_healthy_lead", skipped: picked.skipped };
  const { chosen, failoverFrom, refunded } = picked.choice;
  health.leadPicks[pickKey].depth = depth;
  const { target, depthDropped } = buildTarget(config, chosen.lead, depth);
  return {
    automatic: true,
    failedLead: id,
    failoverFrom,
    refunded: Boolean(refunded),
    failoverReason: picked.failoverReason,
    next: { provider: chosen.lead.provider, model: chosen.lead.model, bucket: chosen.bucket, source: chosen.source, depth, target, depthDropped },
    hint: "Dispatch this Lead with lead-brief.md unchanged plus the failover note; `pick-lead --run` now returns it.",
  };
}

// runs/ upkeep for `status`: run ledgers still RUNNING 24 h after their last write, and files that don't
// belong to any run (every run file is <runId>.md or <runId>.<something>).
function runsHygiene(now = Date.now()) {
  const staleRuns = [];
  const strayFiles = [];
  let files = [];
  try { files = fs.readdirSync(RUNS_DIR); } catch { return { staleRuns, strayFiles }; }
  for (const f of files) {
    const runId = f.split(".")[0];
    if (!RUN_ID_RE.test(runId)) {
      strayFiles.push(path.join(RUNS_DIR, f));
      continue;
    }
    if (f !== `${runId}.md`) continue;
    const full = path.join(RUNS_DIR, f);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (now - st.mtimeMs > STALE_RUN_MS && readLedgerStatus(full) === "RUNNING") {
      staleRuns.push({ runId, path: full, updatedAt: st.mtime.toISOString(), ageHours: Math.round((now - st.mtimeMs) / 3_600_000) });
    }
  }
  return { staleRuns, strayFiles };
}

function git(args, opts = {}) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: opts.timeoutMs ?? 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
  } catch {
    return null;
  }
}

// After finish: what's left of the run in git. Local refs only (no network): swarm/<runId>* branches,
// worktrees on them, and origin's remote-tracking branches for them.
function cleanupHints(runId, baseBranch) {
  const hints = [];
  if (git(["rev-parse", "--git-dir"]) === null) return hints;
  const pattern = `swarm/${runId}`;
  const locals = (git(["for-each-ref", "--format=%(refname:short)", `refs/heads/${pattern}`, `refs/heads/${pattern}--*`]) || "").split("\n").filter(Boolean);
  const remotes = (git(["for-each-ref", "--format=%(refname:short)", `refs/remotes/origin/${pattern}`, `refs/remotes/origin/${pattern}--*`]) || "").split("\n").filter(Boolean);
  const worktrees = [];
  let wt = null;
  for (const line of (git(["worktree", "list", "--porcelain"]) || "").split("\n")) {
    if (line.startsWith("worktree ")) wt = line.slice(9);
    if (line.startsWith("branch refs/heads/") && wt && line.slice(18).startsWith(pattern)) worktrees.push({ path: wt, branch: line.slice(18) });
  }
  if (worktrees.length) hints.push(`Remove the run's worktrees once merged: ${worktrees.map((w) => `git worktree remove ${JSON.stringify(w.path)}`).join("; ")}.`);
  if (locals.length) hints.push(`Delete the run's merged local branches: git branch -d ${locals.join(" ")}${baseBranch ? ` (check they're in ${baseBranch} first)` : ""}.`);
  hints.push("Worker worktrees and branches the Lead merged can go too: `git worktree list`, then `git worktree remove <path>` and `git branch -d <branch>` for each merged one.");
  if (remotes.length) hints.push(`origin still has ${remotes.map((r) => r.replace(/^origin\//, "")).join(", ")}: finish ${runId} --delete-remote-branch deletes them once merged (or git push origin --delete <branch>).`);
  return hints;
}

// finish --delete-remote-branch: delete origin's swarm/<runId> (and its workstream branches) only when each
// is already merged into the run's base branch. Reports what it skipped and why.
function deleteRemoteBranches(runId, baseBranch) {
  const deleted = [];
  const skipped = [];
  const listing = git(["ls-remote", "--heads", "origin", `swarm/${runId}`, `swarm/${runId}--*`], { timeoutMs: 20_000 });
  if (listing === null) return { deleted, skipped: [{ branch: `swarm/${runId}`, reason: "couldn't reach origin (git ls-remote failed)" }] };
  const heads = listing.split("\n").filter(Boolean).map((l) => { const [sha, ref] = l.split(/\s+/); return { sha, branch: ref.replace(/^refs\/heads\//, "") }; });
  if (!heads.length) return { deleted, skipped: [{ branch: `swarm/${runId}`, reason: "not on origin (never pushed, or already deleted)" }] };
  if (!baseBranch) return { deleted, skipped: heads.map((h) => ({ branch: h.branch, reason: "the ledger records no Git Base branch to check the merge against" })) };
  git(["fetch", "--quiet", "origin", baseBranch, ...heads.map((h) => h.branch)], { timeoutMs: 60_000 });
  const baseRef = git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}`]) ? `refs/remotes/origin/${baseBranch}` : baseBranch;
  for (const h of heads) {
    const merged = git(["merge-base", "--is-ancestor", h.sha, baseRef]) !== null;
    if (!merged) {
      skipped.push({ branch: h.branch, reason: `not merged into ${baseBranch}` });
      continue;
    }
    if (git(["push", "--quiet", "origin", "--delete", h.branch], { timeoutMs: 60_000 }) === null) skipped.push({ branch: h.branch, reason: "git push --delete failed" });
    else deleted.push(h.branch);
  }
  return { deleted, skipped };
}

// The worker brief, verbatim: every worker task starts with it, then the scoped part. Returned with each
// pick so the delegating agent copies text it just read instead of retyping (and shortening) the file.
// doctor --capabilities <file|->: orchestrator_capabilities output (one result, or a JSON array of results).
// A result made with `search` lists only matches, so wrap it as { "search": "<term>", ...result }: it then only
// confirms models. A model is notAdvertised only when an unsearched result lists its provider's full catalog
// (no omittedModels) without it; otherwise it is `unverified` with the search to run.
function readCapabilities(src) {
  try {
    const raw = src === "-" || src === true ? fs.readFileSync(0, "utf8") : fs.readFileSync(String(src), "utf8");
    const parsed = JSON.parse(raw);
    return { docs: Array.isArray(parsed) ? parsed : [parsed] };
  } catch (err) {
    return { error: `couldn't read orchestrator_capabilities JSON (${err.message})` };
  }
}
function checkCapabilities(config, { docs, error }) {
  if (error) return { error };
  const providersIn = (doc) => (Array.isArray(doc?.providers) ? doc.providers : Array.isArray(doc?.result?.providers) ? doc.result.providers : []);
  const res = { advertised: [], notAdvertised: [], unverified: [], providerUnavailable: [] };
  const seen = new Set();
  for (const { entry } of configuredEntries(config)) {
    const id = entryId(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    const listed = [];
    let complete = false;
    let found = false;
    let hit = false;
    for (const doc of docs) {
      const partial = typeof doc?.search === "string";
      const p = providersIn(doc).find((x) => x?.providerInstanceId === entry.provider);
      if (!p) continue;
      found = true;
      listed.push(p);
      const ids = (p.models || []).map((m) => (typeof m === "string" ? m : m?.id));
      if (ids.includes(entry.model)) hit = true;
      if (!partial && !(Number(p.omittedModels) > 0)) complete = true;
    }
    if (!found) { res.unverified.push({ id, provider: entry.provider, why: "provider not in the capabilities given" }); continue; }
    const cannot = listed.find((p) => p.canRunChildTask === false);
    if (cannot) { res.providerUnavailable.push({ id, provider: entry.provider, why: `can't run child tasks${cannot.constraints?.length ? ` (${cannot.constraints.join("; ")})` : ""}` }); continue; }
    if (hit) res.advertised.push(id);
    else if (complete) res.notAdvertised.push({ id, provider: entry.provider, model: entry.model });
    else res.unverified.push({ id, provider: entry.provider, why: "the provider's list is partial", confirm: `orchestrator_capabilities { search: "${entry.model}" }` });
  }
  return res;
}

function readWorkerBrief() {
  try { return fs.readFileSync(path.join(REFERENCES_DIR, "worker-brief.md"), "utf8").trimEnd() + "\n"; } catch { return null; }
}

function parseSpec(spec, defaultDepth) {
  if (String(spec || "").includes("@")) {
    return { error: `"${spec}": tags are gone. Pick by tier:depth, and use --place local (or --place box / <label>) when the work must run somewhere in particular.` };
  }
  const [rawTier, rawDepth] = String(spec || "").split(":");
  const tier = rawTier?.trim().toLowerCase();
  const depth = rawDepth?.trim().toLowerCase() || defaultDepth || "medium";
  if (!VALID_TIERS.includes(tier)) {
    return { error: `Invalid tier "${tier}". Expected one of: ${VALID_TIERS.join(", ")}` };
  }
  if (!DEPTH_ORDER.includes(depth)) {
    return { error: `Invalid depth "${depth}". Expected one of: ${DEPTH_ORDER.join(", ")}` };
  }
  return { tier, depth };
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];
  cliFlags = flags;

  if (!cmd || cmd === "help" || flags.help) {
    console.log(`t3-swarm router CLI

Commands:
  doctor                                   Validate config, buckets, write access & paths
  status                                   Show leads, resolved buckets, cooldowns & recent runs
  init <slug> [--goal "..."] [--max-parallel n] [--streams a,b]
                                           Create the run ledger; --max-parallel sets this run's local worker cap
                                           (--streams divides it across workstreams)
  goal-check --run <id> [--stream name]     Check the ledger for open tasks or criteria missing evidence
  finish <run-id> [--force] [--delete-remote-branch] [--keep-boxes]
                                           Archive a run (and its workstream ledgers/board) once Status: COMPLETE;
                                           auto-releases t3-box-router leases (unless --keep-boxes) and cleans up
                                           status/watchdog schedules; returns cleanupHints
  pick-lead [--run id] [--stream s] [--depth high] [--inline-brief] [--failover-reason quota|<why> [--reset <dur|ISO>]]
                                           Pick the Lead (heavy pool as fallback) and auto-render its brief to
                                           <run>.lead-brief.md; --run sticks to a run, --stream to a workstream
  render-brief --run <id> [--stream s] [--stdout]
                                           Render/refresh the Lead brief with all placeholders filled in
  draft-config [--capabilities <file|->] [--write]
                                           Auto-draft or refresh config.json from live orchestrator_capabilities
  pick-worker <tier[:depth]> [--avoid b] [--needs tags] [--prefers tags] [--compact] [--no-brief] [--fallback|--strict]
                                           Pick one worker by quota weight (auto-books via box-router if leased)
  pick-workers <spec>... [--avoid b] [--needs tags] [--prefers tags] [--compact] [--no-brief] [--fallback|--strict]
                                           Pick a wave of workers in one call (use --compact on waves to keep JSON tiny)
  dispatched --slot <waveSlot> --thread <childThreadId> [--branch b] [--worktree p] [--task id]
  dispatched [--run <id>] <slot>=<thread>[@<branch>] ...
                                           Record one or a whole wave of dispatched workers for the watchdog
  watchdog [check] --run <id> [--since 30m|ISO] [--stall <min>] [--repo <path>] [--no-fetch] [--tick]
                                           Read-only: what landed since --since, the ledger's ETA and critical
                                           path, which workers are active, slow (live job, no commit for 45+
                                           min), stalled (quiet --stall min, no live job) or unverified; verdict
                                           PROGRESS|WORKING|IDLE|SLOW|STALLED, update lines and a prod for the
                                           Lead. --tick (the Coordinator's check-in only) adds post/postReasons
  watchdog arm|disarm --run <id> [--scheduled-task <id>] [--every-ms <ms>]
                                           The Lead's 15-minute self-wake (schedule_task bound to its thread)
  report --model <provider:model> --outcome done|blocked|quota|unavailable [--run id] [--slot waveSlot]
  report [--run <id>] <slot>=<outcome>[@<provider:model>] ... | --batch <json|->
                                           Record one or a whole wave of outcomes, free wave slots, and
                                           auto-release matching t3-box-router bookings (opt out: --no-router-done)
  doctor [--capabilities <file|->] [--fresh] [--no-capabilities]
                                           Validate config, usage (SWR-cached; --fresh forces live probe), and
                                           live orchestrator_capabilities via ACP bridge when available
  clear-outcomes [<provider:model>]        Reset outcome stats (and the weight decay they cause)
  post <run-id> --from <stream> [--to s|all] [--kind k] [--paths "a,b"] "text"
                                           Post to the run's board: claim|release|contract|ack|ask|answer|note|done.
                                           A claim overlapping another stream's claim is refused until they agree.
                                           A contract needs --owner <stream|all> (who implements it); an ack
                                           names it ("#4 ok"); --replaces <n> supersedes contract #n.
  board <run-id> [--since n] [--for s]     Read the board: posts, who holds which paths, open asks, contracts
  cooldown <key> [duration] [--until t] [--broad] [--reason "..."] [--force]
                                           Put a key in cooldown (default: defaults.cooldownMinutes); a key
                                           that blocks more than one model is refused without --broad. On a
                                           probed provider, a key over an exhausted and a healthy quota group
                                           cools only the exhausted group's models (--force keeps the key)
  clear-cooldown <key|all>                 Clear cooldown(s)
  boxes register|show --run <id> ['<json>']  Record or show a run's boxes (from the user's box skill + T3)
  status-schedule create|update|delete|list|prompt [--run <id>] [--lead <id|s=id,...>] [--every-ms <ms>] [--id <taskId>]
                                           Manage T3 interval status check-ins via the ACP MCP CLI bridge
                                           (fallback when a harness drops the schedule_task MCP tool)

Cooldown keys (scope the cooldown to what actually ran out):
  <provider>:<model>   one model only, e.g. claudeAgent:claude-fable-5-2
  <bucket>             every model billed to that bucket, e.g. codex
  <provider>           every model on that T3 provider
  <model>              that model id on every provider
  globs                quote them, e.g. 'antigravity:claude-*'
Every key but <provider>:<model> and env:<label> usually blocks several models: add --broad to confirm.
Duration: minutes ("90") or "45m", "1h42m", "7d" (1 minute to 7 days).
--until: an ISO time, e.g. 2026-11-24T00:00:00Z (clamped to 7 days).

Options:
  --config <path>    Override config path (default: ~/.t3/swarm/config.json)
  --avoid <b1,b2>    Scale these buckets by weights.leadBucketMultiplier (default 0.5)
  --exclude <k1,k2>  Skip these for this pick (same key forms as cooldowns, e.g. claudeAgent:claude-fable-5-2)
  --direct           Pick or report without inheriting a run from the Git branch (report by model only)
  --force-wave       Bypass the wave cap (the ledger's maxParallel, counted across calls until each pick is reported)
  --read-only        pick-worker(s): a review/research task (forwarded to box-router place when it supports it)
  --reason "..."     Optional note when setting a cooldown
  --broad            cooldown: confirm a key that blocks more than one model (whole account, plan or group)
  --force            finish: archive even if the ledger Status is not COMPLETE
  --run <run-id>     pick-lead: reuse this run's Lead while healthy; otherwise fail over and record it
  --stream <name>    pick-lead: the workstream this Lead owns (or "integrate" for the final merge pass,
                     refused until every workstream is COMPLETE and the board is settled; --force skips that)
  --place <where>    pick-worker(s): "local" (this machine), "box" (any of the run's boxes) or a box label.
                     When the run holds a t3-box-router lease, a pick without --place (or with box/auto) is
                     booked through \`box-router place\`; a specific label is honoured as already placed.
                     In --direct mode, passing --place box|auto|<label> or --needs/--prefers with --base <branch>
                     opts into box-router placement; release the booking via report --direct --model <p:m> --box-slot <slotId>.
  --base <branch>    pick-worker(s) --direct: pushed base branch for remote checkout (required for direct box placement)
  --branch <name>    pick-worker --direct: optional worker branch name for a single remote placement

Boxes: the swarm doesn't start, stop or configure them. The Coordinator gets a run's boxes from the user's own
box skill, asks T3 what each can run (orchestrator_capabilities, t3_project_list), and registers them:
\`boxes register --run <id> '[{ "label": "box-1", "environmentId": "<id>", "providers": ["claudeAgent"],
"projects": { "github.com/owner/repo": "<project id>" } }]'\` (replaces the run's list). Workers spread evenly
over this machine and the run's boxes; --place local | box | <label> pins one. A box is skipped when the
picked provider isn't signed in there, this repo's project isn't there, or it is cooled down
(\`cooldown env:box-1 30m\`). finish lists the run's boxes so the Coordinator releases them.

Viewer (config "viewer"): { enabled: true } (optional "port" for starting port; 0 = OS-assigned) makes init
return the command that starts the live view (scripts/swarm-viz.mjs) for the run; finish stops it. Off by default.

Weights (config "weights"): buckets {bucket: n} sets each quota bucket's share of work (default 1; 0 =
only when nothing else is available); a per-entry "weight" overrides one model in one tier.
leadSelection "priority" (default) | "weighted"; leadBucketMultiplier (default 0.5); maxSessionsPerBucket / maxSessionsByBucket.
A worker reported blocked twice in a row (or blocked on 30%+ of 3+ tasks) has its weight decayed (x0.5 per
streak step up to x0.125, x0.25 for the rate; floor x0.1) until a done resets the streak.
Status updates (config "statusUpdates"): optional { enabled: true, intervalMinutes: 30 } schedules T3
interval progress updates during Mode 2 runs (off by default).
Picks report singleBucket: true when every eligible candidate bills to one quota bucket: Mode 2 can't spread
load then; prefer Mode 1 or solo.
`);
    return;
  }

  if (!KNOWN_COMMANDS.has(cmd)) {
    out({ ok: false, error: `Unknown command "${cmd}". Run with --help.` }, 1);
    return;
  }

  // Direct work can share a checkout with a live run. A --slot report would
  // release a wave entry even without a run ID, so only accept model reports (plus optional --box-slot for direct router bookings).
  if (flags.direct && (!["pick-worker", "pick-workers", "report"].includes(cmd)
      || flags.run || flags.stream || flags.slot || flags.batch
      || (cmd === "report" && positional.length !== 1)
      || (cmd !== "report" && flags["box-slot"]))) {
    out({ ok: false, error: "--direct accepts unscoped worker picks and single reports by --model (with optional --box-slot) only." }, 1);
    return;
  }

  // Cooldown commands work even before full setup, with validation & warnings
  if (cmd === "cooldown") {
    const key = positional[1];
    if (!key) {
      out({ ok: false, error: "Usage: swarm.mjs cooldown <key> [duration] [--until <ISO time>]" }, 1);
      return;
    }
    const loaded = loadConfig(flags.config);
    if (loaded.ok) activeConfig = loaded.config;
    const warnings = [];
    let untilMs;
    let minutes;
    if (flags.until !== undefined) {
      if (positional[2]) {
        out({ ok: false, error: "Pass either a duration or --until, not both." }, 1);
        return;
      }
      const parsedUntil = typeof flags.until === "string" ? Date.parse(flags.until) : NaN;
      if (!Number.isFinite(parsedUntil)) {
        out({ ok: false, error: `Invalid --until "${flags.until}". Use an ISO time such as 2026-11-24T00:00:00Z.` }, 1);
        return;
      }
      if (parsedUntil <= Date.now()) {
        out({ ok: false, error: `--until ${flags.until} has already passed.` }, 1);
        return;
      }
      untilMs = parsedUntil;
      const maxUntil = Date.now() + MAX_COOLDOWN_MINUTES * 60_000;
      if (untilMs > maxUntil) {
        untilMs = maxUntil;
        warnings.push(`--until is more than 7 days away; clamped to ${new Date(untilMs).toISOString()}.`);
      }
      minutes = Math.ceil((untilMs - Date.now()) / 60_000);
    } else {
      const defaultMins = loaded.ok ? loaded.config.defaults?.cooldownMinutes ?? 60 : 60;
      minutes = positional[2] ? parseDurationMinutes(positional[2]) : defaultMins;
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_COOLDOWN_MINUTES) {
        out(
          {
            ok: false,
            error: `Invalid duration "${positional[2]}". Use minutes or e.g. 45m, 1h42m, 7d (1 minute to 7 days).`,
          },
          1
        );
        return;
      }
      untilMs = Date.now() + minutes * 60_000;
    }

    const envMatches = loaded.ok && key.startsWith("env:")
      ? runPlaces().envs.filter((e) => key === envKey(e) || (e.id && key === `env:${e.id}`)).map((e) => ({ environment: e.label, remote: !e.local }))
      : [];
    const affects = envMatches.length ? envMatches : loaded.ok ? entriesMatchingKey(loaded.config, key) : [];
    if (loaded.ok && affects.length === 0) {
      warnings.push(`"${key}" matches no configured lead or worker; cooldown saved anyway.`);
    }
    // A key that blocks several models must be a deliberate choice: one model's error recorded on a whole
    // provider or bucket hides every healthy model on it (and can outlive the real reset by days).
    if (!key.startsWith("env:") && affects.length > 1 && flags.broad !== true) {
      out(
        {
          ok: false,
          error: `"${key}" would block ${affects.length} models. Cool down only what ran out: one model → <provider>:<model>. Add --broad only when several models really share the limit: a quota group (a quoted glob such as 'antigravity:gemini-*') or the whole account (the bucket).`,
          affects,
        },
        1
      );
      return;
    }
    // A manual cooldown on probed models follows the provider's numbers too: an exhausted group is cooled until
    // its real reset, and one with quota left is never held past its next refresh.
    const usagePlan = loaded.ok && !key.startsWith("env:") ? await planManualCooldown(loaded.config, affects, untilMs) : null;
    // Antigravity's Gemini and Claude/GPT groups have separate limits. Without a probe to tell which ran out,
    // a key over both is refused: name the group ('antigravity:gemini-*'), or --force when the owner says so.
    if (!usagePlan && !flags.force && mixesQuotaGroups(affects)) {
      out(
        {
          ok: false,
          status: "spans_quota_groups",
          error: `"${key}" covers Antigravity models in separate quota groups (Gemini; Claude and GPT), and no usage probe says which ran out. Cool down the group that failed: 'antigravity:gemini-*' or 'antigravity:claude-*' (with --broad), or one model. Add --force only when the owner wants every Antigravity model held.`,
          affects,
        },
        1
      );
      return;
    }
    const split = usagePlan?.split && !flags.force ? usagePlan.split : null;
    if (usagePlan) {
      untilMs = usagePlan.untilMs;
      minutes = Math.max(1, Math.ceil((untilMs - Date.now()) / 60_000));
      if (usagePlan.quotaLeft?.length) warnings.push(`${usagePlan.source} shows quota left in ${usagePlan.quotaLeft.join(", ")}, so this cooldown is capped at its next refresh. For a quota error, use report --outcome quota: it re-reads usage and cools the whole group until the real reset.`);
    }
    if (key.startsWith("env:") && activeLease(router(), currentRun())) {
      warnings.push(`This run's boxes are routed by t3-box-router: also record it there (done --slot <id> --outcome unreachable, or report ${key.slice(4)} unreachable), or the router keeps placing work on ${key.slice(4)}.`);
    }
    const reason = typeof flags.reason === "string" && flags.reason.trim() ? flags.reason.trim() : "manual cooldown (no --reason)";
    if (flags.broad === true && !(typeof flags.reason === "string" && flags.reason.trim())) {
      warnings.push("A --broad cooldown without --reason: say why (the quota error, or the owner's instruction). Cooldowns are for quota errors; to keep work off a provider, use --exclude on picks or its weight.");
    }
    if (split) {
      warnings.push(`${usagePlan.source} shows ${split.spared.length} of these models in a quota group with quota left, so "${key}" was not saved: only the ${split.cool.length} model(s) in the exhausted group were cooled down. Add --force to hold every model anyway.`);
    }
    const res = await withHealth(async (health) => {
      const setAt = new Date().toISOString();
      if (split) {
        for (const c of split.cool) {
          health.cooldowns[c.id] = { until: new Date(c.untilMs).toISOString(), minutes: Math.max(1, Math.ceil((c.untilMs - Date.now()) / 60_000)), reason: `${reason} [${c.group} exhausted]`, setAt };
        }
      } else {
        health.cooldowns[key] = {
          until: new Date(untilMs).toISOString(),
          minutes,
          reason,
          setAt,
        };
      }
      let leadCheck = {};
      if (loaded.ok) {
        const depth = loaded.config.defaults?.leadDepth || "high";
        const { healthy } = await rankLeads(loaded.config, health, depth, new Set());
        const fromLeads = healthy.filter((h) => h.source === "leads");
        leadCheck = {
          healthyLeads: fromLeads.length,
          availableLeads: healthy.map((h) => `${entryId(h.lead)}${h.source === "leads" ? "" : " (heavy fallback)"}`),
        };
        if (healthy.length === 0) {
          warnings.push(
            "No Lead can run now. If only one model ran out, clear this key and cool down `<provider>:<model>` instead of the whole bucket."
          );
        } else if (fromLeads.length === 0) {
          warnings.push("Every configured lead is in cooldown; pick-lead will use the heavy worker pool.");
        }
      }
      return {
        save: true,
        payload: {
          ok: true,
          key,
          ...(split
            ? { saved: false, split: { cooled: split.cool.map((c) => ({ key: c.id, group: c.group, until: new Date(c.untilMs).toISOString() })), spared: split.spared } }
            : { cooldown: health.cooldowns[key] }),
          affects,
          ...(usagePlan ? { usage: usagePlan.usage } : {}),
          ...leadCheck,
          ...(warnings.length ? { warnings } : {}),
        },
      };
    });
    out(res, res.ok ? 0 : 1);
    return;
  }

  if (cmd === "clear-cooldown") {
    const key = positional[1];
    if (!key) {
      out({ ok: false, error: "Usage: swarm.mjs clear-cooldown <key|all>" }, 1);
      return;
    }
    const res = await withHealth((health) => {
      const existed = key === "all" || Object.prototype.hasOwnProperty.call(health.cooldowns, key);
      if (key === "all") health.cooldowns = {};
      else delete health.cooldowns[key];
      // One cooldown store for boxes: the router's own cooldown still holds the machine until cleared there.
      const label = key.startsWith("env:") ? key.slice(4) : null;
      const routerUntil = label ? routerCooldown(router(), label) : null;
      return {
        save: true,
        payload: {
          ok: true, cleared: key, existed, activeCooldowns: health.cooldowns,
          ...(routerUntil ? { routerCooldown: { label, until: routerUntil }, warnings: [`t3-box-router still cools ${label} down until ${routerUntil}; picks skip it until you clear it there too (box-router clear-cooldown ${label}).`] } : {}),
        },
      };
    });
    out(res, res.ok ? 0 : 1);
    return;
  }

  // Leads of one run coordinate here. `post` appends under a lock; a claim that overlaps another
  // workstream's active claim is refused (not recorded) so the two Leads have to agree first.
  if (cmd === "post") {
    const runId = positional[1];
    let text = positional.slice(2).join(" ").replace(/\s+/g, " ").trim();
    const kind = typeof flags.kind === "string" ? flags.kind : "note";
    const from = typeof flags.from === "string" ? flags.from : null;
    const to = typeof flags.to === "string" ? flags.to : "all";
    const paths = typeof flags.paths === "string" ? flags.paths.split(",").map((p) => p.trim()).filter(Boolean) : [];
    if (!runId || !from) {
      out({ ok: false, error: 'Usage: swarm.mjs post <run-id> --from <stream> [--to <stream|all|coordinator>] [--kind claim|release|contract|ack|ask|answer|note|done] [--paths "a,b"] [--owner <stream|all> (contract)] [--replaces <n> (contract)] "text"' }, 1);
      return;
    }
    if (!BOARD_KINDS.includes(kind)) {
      out({ ok: false, error: `Unknown --kind "${kind}". Use one of: ${BOARD_KINDS.join(", ")}.` }, 1);
      return;
    }
    const streams = runStreams(runId);
    const known = new Set([...streams, "coordinator", "integrate"]);
    if (!known.has(from) || (to !== "all" && !known.has(to))) {
      out({ ok: false, error: `--from/--to must be one of: ${[...known].join(", ")}${to !== "all" ? ", all" : ""}.` }, 1);
      return;
    }
    if (kind === "claim" && !paths.length) {
      out({ ok: false, error: 'A claim needs --paths "dir/or/file,..." (what you will edit).' }, 1);
      return;
    }
    if ((flags.owner !== undefined || flags.replaces !== undefined) && kind !== "contract") {
      out({ ok: false, error: "--owner and --replaces only go with --kind contract." }, 1);
      return;
    }
    if (kind === "contract") {
      const owner = typeof flags.owner === "string" ? flags.owner : null;
      if (!owner || (owner !== "all" && !streams.includes(owner))) {
        out({ ok: false, error: `A contract needs --owner <stream>: the workstream that implements it (one of: ${streams.join(", ")}), or --owner all when each workstream implements its own side. The owner claims the paths and acks it.` }, 1);
        return;
      }
      const replaces = flags.replaces !== undefined ? Number(String(flags.replaces).replace(/^#/, "")) : null;
      if (replaces !== null && !(Number.isInteger(replaces) && replaces > 0)) {
        out({ ok: false, error: "--replaces needs the number of the contract it supersedes (e.g. --replaces 4)." }, 1);
        return;
      }
      text = `[owner: ${owner}${replaces ? `, replaces #${replaces}` : ""}] ${text}`.trim();
    }
    const file = boardFilePath(runId);
    if (!fs.existsSync(file)) {
      out({ ok: false, error: `No board for ${runId} (it is created by \`init --streams\`).` }, 1);
      return;
    }
    const rows = workstreamRows(runId);
    const result = withFileLock(file, () => {
      const { posts } = readBoard(runId);
      const before = boardState(posts, streams);
      const contractNs = new Set(before.contracts.map((c) => c.n));
      if (kind === "claim") {
        const conflicts = [];
        for (const [owner, held] of activeClaims(posts)) {
          if (owner === from) continue;
          const hit = held.filter((h) => paths.some((p) => claimsOverlap(p, h)));
          if (hit.length) conflicts.push({ owner, paths: hit, ...(rows[owner]?.thread ? { leadThread: rows[owner].thread } : {}) });
        }
        if (conflicts.length) {
          return {
            ok: false,
            status: "conflict",
            conflicts,
            hint: "Not recorded. Ask the owner (post --kind ask --to <owner> --paths <paths>) to release it, split it, or agree a contract where one side owns the shared piece. If it blocks you, also t3_thread_send its leadThread.",
          };
        }
      }
      if (kind === "contract") {
        const r = parseContract({ text }).replaces;
        if (r && !contractNs.has(r)) return { ok: false, error: `#${r} is not a contract on this board; --replaces names the contract this one supersedes.` };
      }
      if (kind === "ack") {
        const refs = [...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
        if (!refs.length || refs.some((r) => !contractNs.has(r))) {
          return { ok: false, error: `An ack names the contract it accepts: post --kind ack "#<n> ok". Contracts on this board: ${[...contractNs].map((x) => "#" + x).join(", ") || "none"}.` };
        }
      }
      const n = (posts.length ? posts[posts.length - 1].n : 0) + 1;
      const at = new Date().toISOString();
      const line = `- #${n} | ${at} | ${from} → ${to} | ${kind} | ${paths.length ? paths.join(", ") : "-"} | ${text}\n`;
      fs.appendFileSync(file, line, "utf8");
      const after = [...posts, { n, at, from, to, kind, paths, text }];
      const res = { ok: true, posted: { n, at, from, to, kind, paths, text }, claims: Object.fromEntries(activeClaims(after)) };
      const warnings = [];
      if (kind === "ask" && to !== "all" && to !== "coordinator" && before.done.has(to)) {
        warnings.push(`${to} has posted done: its Lead has finished and won't read this. Don't t3_thread_send it (that starts a new task); ask the coordinator instead (--to coordinator), and return STATUS: ESCALATE if it blocks you.`);
      }
      if (kind === "done") {
        const issues = unsettled(boardState(after, streams), from);
        if (issues.length) {
          res.unsettled = issues;
          warnings.push("Recorded, but contracts or asks involving you are unsettled (see `unsettled`). List them in your STATUS: COMPLETE; the integration pass won't start until the Coordinator settles them.");
        }
      }
      if (warnings.length) res.warnings = warnings;
      return res;
    });
    out(result, result.ok ? 0 : 1);
    return;
  }

  if (cmd === "board") {
    const runId = positional[1];
    if (!runId) {
      out({ ok: false, error: "Usage: swarm.mjs board <run-id> [--since <n>] [--for <stream>]" }, 1);
      return;
    }
    const board = readBoard(runId);
    if (!board) {
      out({ ok: false, error: `No board for ${runId}.` }, 1);
      return;
    }
    const since = Number(flags.since ?? 0) || 0;
    const forStream = typeof flags.for === "string" ? flags.for : null;
    // Contracts concern everyone, so --for keeps them along with posts to/from that workstream.
    const posts = board.posts.filter((p) => p.n > since && (!forStream || p.to === "all" || p.to === forStream || p.from === forStream || p.kind === "contract"));
    const names = runStreams(runId);
    const state = boardState(board.posts, names);
    const rows = workstreamRows(runId);
    out({
      ok: true,
      runId,
      boardPath: board.file,
      lastN: board.posts.length ? board.posts[board.posts.length - 1].n : 0,
      // Each Lead's thread comes from the run ledger's Workstreams rows, which fill in as Leads start:
      // read it here rather than from your first read of the ledger. A `done` Lead has finished.
      streams: names.map((st) => ({
        name: st,
        status: readLedgerStatus(streamLedgerPath(runId, st)),
        lead: rows[st]?.lead ?? null,
        leadThread: rows[st]?.thread ?? null,
        done: state.done.has(st),
      })),
      claims: state.claims,
      openAsks: state.openAsks,
      contracts: state.contracts,
      posts,
    });
    return;
  }

  if (cmd === "status-schedule") {
    const sub = positional[1];
    if (!sub || !["create", "update", "delete", "list", "prompt"].includes(sub)) {
      out(
        {
          ok: false,
          error:
            "Usage: swarm.mjs status-schedule <create|update|delete|list|prompt> [--run <runId>] [--lead <id|stream=id,...>] [--every-ms <ms>] [--title \"...\"] [--prompt \"...\"] [--id <scheduledTaskId>] [--enabled true|false]",
        },
        1
      );
      return;
    }

    if (sub === "list") {
      const res = callAcpMcp("list_scheduled_tasks", {});
      if (!res.ok) {
        out({ ok: false, code: res.code, error: res.error }, 1);
        return;
      }
      out({ ok: true, tasks: res.result?.tasks ?? [], via: "acp-mcp-call" });
      return;
    }

    const rawRun = typeof flags.run === "string" ? flags.run.trim() : "";
    const runId = rawRun ? path.basename(rawRun.endsWith(".md") ? rawRun.slice(0, -3) : rawRun) : null;
    if (runId && !RUN_ID_RE.test(runId)) {
      out({ ok: false, error: `Invalid --run id "${rawRun}".` }, 1);
      return;
    }

    if (sub === "delete") {
      const existing = runId ? readScheduleMeta(RUNS_DIR, runId) : null;
      const scheduledTaskId =
        (typeof flags.id === "string" && flags.id.trim()) || existing?.scheduledTaskId || null;
      if (!scheduledTaskId) {
        out(
          {
            ok: false,
            error: runId
              ? `No saved scheduledTaskId for run ${runId}; pass --id <scheduledTaskId>.`
              : "Missing --id <scheduledTaskId> or --run <runId>.",
          },
          1
        );
        return;
      }
      const res = callAcpMcp("delete_scheduled_task", { scheduledTaskId });
      if (!res.ok) {
        out({ ok: false, code: res.code, scheduledTaskId, error: res.error }, 1);
        return;
      }
      if (runId) removeScheduleMeta(RUNS_DIR, runId);
      out({ ok: true, scheduledTaskId, deleted: res.result?.deleted ?? true, via: "acp-mcp-call" });
      return;
    }

    const leads = typeof flags.lead === "string" ? parseLeadSpecs(flags.lead) : [];
    const statePath = runId ? path.join(RUNS_DIR, `${runId}.md`) : null;
    const streamLedgers =
      runId && fs.existsSync(statePath)
        ? runStreams(runId).map((name) => ({ name, statePath: streamLedgerPath(runId, name) }))
        : [];

    // The tick prompt alone, for a Coordinator that calls schedule_task itself.
    if (sub === "prompt") {
      const cfgP = loadConfig(flags.config);
      const su = cfgP.ok ? resolveStatusUpdates(cfgP.config) : {};
      const everyMs = Number(flags["every-ms"]) > 0 ? Number(flags["every-ms"]) : su.everyMs || DEFAULT_STATUS_UPDATE_MINUTES * 60_000;
      out({
        ok: true,
        title: `Swarm status: ${runId ? slugFromRunId(runId) : "run"}`,
        everyMs,
        prompt: buildStatusPrompt({ runId, statePath, leads, streamLedgers, scriptPath: SCRIPT_PATH, configPath: cfgP.ok ? cfgP.configPath : null, everyMs }),
      });
      return;
    }

    if (sub === "create") {
      let defaultEveryMs = DEFAULT_STATUS_UPDATE_MINUTES * 60_000;
      const loadedCfg = loadConfig(flags.config);
      if (loadedCfg.ok) {
        const su = resolveStatusUpdates(loadedCfg.config);
        if (su.everyMs) defaultEveryMs = su.everyMs;
      }
      const everyCheck = validateEveryMs(flags["every-ms"] !== undefined ? flags["every-ms"] : defaultEveryMs);
      if (!everyCheck.ok) {
        out({ ok: false, error: everyCheck.error }, 1);
        return;
      }
      const title =
        (typeof flags.title === "string" && flags.title.trim()) ||
        `Swarm status: ${runId ? slugFromRunId(runId) : "run"}`;
      const prompt =
        (typeof flags.prompt === "string" && flags.prompt.trim()) ||
        buildStatusPrompt({
          runId,
          statePath: statePath && fs.existsSync(statePath) ? statePath : statePath,
          leads,
          streamLedgers,
          scriptPath: SCRIPT_PATH,
          configPath: loadedCfg.ok ? loadedCfg.configPath : null,
          everyMs: everyCheck.everyMs,
        });
      const bindToCurrentThread = flags.bind === "false" ? false : true;
      const payload = {
        title,
        prompt,
        bindToCurrentThread,
        schedule: { type: "interval", everyMs: everyCheck.everyMs },
      };
      if (flags.enabled === "false") payload.enabled = false;
      else if (flags.enabled === "true") payload.enabled = true;

      const res = callAcpMcp("schedule_task", payload);
      if (!res.ok) {
        out({ ok: false, code: res.code, error: res.error }, 1);
        return;
      }
      const task = res.result || {};
      const scheduledTaskId = task.scheduledTaskId || task.id || null;
      let metaPath = null;
      if (runId && scheduledTaskId && fs.existsSync(RUNS_DIR)) {
        metaPath = writeScheduleMeta(RUNS_DIR, runId, {
          scheduledTaskId,
          runId,
          title: task.title ?? title,
          everyMs: everyCheck.everyMs,
          leads,
          boundThreadId: task.boundThreadId ?? null,
          createdAt: new Date().toISOString(),
        });
      }
      out({
        ok: true,
        scheduledTaskId,
        title: task.title ?? title,
        everyMs: everyCheck.everyMs,
        boundThreadId: task.boundThreadId ?? null,
        nextRunAt: task.nextRunAt ?? null,
        enabled: task.enabled ?? payload.enabled ?? true,
        ...(metaPath ? { metaPath } : {}),
        via: "acp-mcp-call",
      });
      return;
    }

    // sub === "update"
    const existing = runId ? readScheduleMeta(RUNS_DIR, runId) : null;
    const scheduledTaskId =
      (typeof flags.id === "string" && flags.id.trim()) || existing?.scheduledTaskId || null;
    if (!scheduledTaskId) {
      out(
        {
          ok: false,
          error: runId
            ? `No saved scheduledTaskId for run ${runId}; pass --id <scheduledTaskId>.`
            : "Missing --id <scheduledTaskId> or --run <runId>.",
        },
        1
      );
      return;
    }
    const payload = { scheduledTaskId };
    if (typeof flags.title === "string" && flags.title.trim()) payload.title = flags.title.trim();
    if (typeof flags.prompt === "string" && flags.prompt.trim()) {
      payload.prompt = flags.prompt.trim();
    } else if (leads.length) {
      const updCfg = loadConfig(flags.config);
      payload.prompt = buildStatusPrompt({
        runId: runId || existing?.runId || null,
        statePath,
        leads,
        streamLedgers,
        scriptPath: SCRIPT_PATH,
        configPath: updCfg.ok ? updCfg.configPath : null,
        everyMs: Number(flags["every-ms"]) > 0 ? Number(flags["every-ms"]) : existing?.everyMs || 30 * 60_000,
      });
    }
    if (flags["every-ms"] !== undefined) {
      const everyCheck = validateEveryMs(flags["every-ms"]);
      if (!everyCheck.ok) {
        out({ ok: false, error: everyCheck.error }, 1);
        return;
      }
      payload.schedule = { type: "interval", everyMs: everyCheck.everyMs };
    }
    if (flags.enabled === "false") payload.enabled = false;
    else if (flags.enabled === "true") payload.enabled = true;

    if (Object.keys(payload).length === 1) {
      out({ ok: false, error: "Nothing to update: pass --lead, --prompt, --title, --every-ms, or --enabled." }, 1);
      return;
    }

    const res = callAcpMcp("schedule_task", payload);
    if (!res.ok) {
      out({ ok: false, code: res.code, scheduledTaskId, error: res.error }, 1);
      return;
    }
    const task = res.result || {};
    if (runId && existing) {
      writeScheduleMeta(RUNS_DIR, runId, {
        ...existing,
        ...(payload.title ? { title: payload.title } : {}),
        ...(payload.schedule?.everyMs ? { everyMs: payload.schedule.everyMs } : {}),
        ...(leads.length ? { leads } : {}),
        updatedAt: new Date().toISOString(),
      });
    }
    out({
      ok: true,
      scheduledTaskId,
      title: task.title ?? payload.title ?? existing?.title ?? null,
      nextRunAt: task.nextRunAt ?? null,
      enabled: task.enabled ?? payload.enabled ?? true,
      via: "acp-mcp-call",
    });
    return;
  }

  if (cmd === "goal-check") {
    const run = typeof flags.run === "string" ? path.basename(flags.run, ".md") : null;
    const stream = flags.stream;
    if (!run || (stream !== undefined && !runStreams(run).includes(stream))) {
      out({ ok: false, error: "Usage: swarm.mjs goal-check --run <run-id> [--stream <existing-workstream>]" }, 1);
      return;
    }
    const statePath = scopeLedger(run, stream);
    const ledger = ledgerText(statePath);
    if (!ledger) {
      out({ ok: false, error: `Run ledger not found or empty: ${statePath}` }, 1);
      return;
    }
    const remaining = goalGaps(ledger);
    if (remaining === null) {
      out({ ok: false, status: "missing_checklist", statePath, error: "Add a Completion Checklist to the ledger." }, 1);
      return;
    }
    out({ ok: remaining.length === 0, statePath, remaining }, remaining.length ? 1 : 0);
    return;
  }

  if (cmd === "finish") {
    const runId = positional[1];
    if (!runId) {
      out({ ok: false, error: "Usage: swarm.mjs finish <run-id> [--force]" }, 1);
      return;
    }
    const fileName = runId.endsWith(".md") ? runId : `${runId}.md`;
    const src = path.join(RUNS_DIR, path.basename(fileName));
    if (!fs.existsSync(src)) {
      out({ ok: false, error: `Run file not found: ${src}` }, 1);
      return;
    }
    const runStatus = readLedgerStatus(src);
    const streamStatuses = runStreams(path.basename(fileName, ".md")).map((st) => ({ name: st, status: readLedgerStatus(streamLedgerPath(path.basename(fileName, ".md"), st)) }));
    if (runStatus !== "COMPLETE" && !flags.force) {
      out(
        {
          ok: false,
          status: "not_complete",
          runStatus,
          error:
            `Ledger Status is ${runStatus ?? "missing"}, not COMPLETE. The Lead may still be running: ` +
            "wait for its STATUS: COMPLETE. Pass --force only to archive an abandoned run.",
        },
        1
      );
      return;
    }
    const runIdOf = path.basename(fileName, ".md");
    const runLedger = fs.readFileSync(src, "utf8");
    const remaining = goalGaps(runLedger);
    if (remaining?.length && !flags.force) {
      out({ ok: false, status: "goal_incomplete", remaining, error: "Resolve the outstanding goal checks and tasks before finishing." }, 1);
      return;
    }
    const baseBranch = runLedger.match(/\*\*Git Base:\*\* `([^`@]+)@/)?.[1] || null;
    const viewerStopped = stopViewer(runIdOf);
    const leadWatchdog = readWorkerRecords(RUNS_DIR, runIdOf).leadWatchdog;
    let watchdogDeleted = false;
    if (leadWatchdog?.scheduledTaskId && acpBridgeAvailable()) {
      const del = callAcpMcp("delete_scheduled_task", { scheduledTaskId: leadWatchdog.scheduledTaskId });
      if (del.ok) watchdogDeleted = true;
    }
    const scheduleStop = stopStatusSchedule(runIdOf);
    // The run's boxes, and auto-release any t3-box-router lease unless --keep-boxes is set.
    const runBoxes = readLease(runIdOf)?.machines || [];
    let routerReleaseResult = null;
    if (!flags["keep-boxes"] && activeLease(router(), runIdOf)) {
      const rScript = routerScript(router(), SKILL_DIR);
      if (rScript) routerReleaseResult = routerReleaseRun(rScript, runIdOf, { releaseSlots: true });
    }
    ensureDir(ARCHIVE_DIR);
    const dest = path.join(ARCHIVE_DIR, path.basename(fileName));
    fs.renameSync(src, dest);
    // Companion files (e.g. <run-id>.findings-review.txt, <run-id>.lead-brief.md) move with the ledger.
    const prefix = `${path.basename(fileName, ".md")}.`;
    const companions = fs
      .readdirSync(RUNS_DIR)
      .filter((f) => f.startsWith(prefix))
      .map((f) => {
        const to = path.join(ARCHIVE_DIR, f);
        fs.renameSync(path.join(RUNS_DIR, f), to);
        return to;
      });
    // Forget the run's in-flight waves and Lead picks, and env credits no live run's boxes use any more.
    const finishCfg = loadConfig(flags.config);
    if (finishCfg.ok) activeConfig = finishCfg.config;
    const tidy = await withHealth((health) => {
      const forgotten = [];
      for (const k of Object.keys(health.activeWaves)) if (k === runIdOf || k.startsWith(`${runIdOf}#`)) { delete health.activeWaves[k]; forgotten.push(`activeWaves.${k}`); }
      for (const k of Object.keys(health.leadPicks)) if (k === runIdOf || k.startsWith(`${runIdOf}#`)) { delete health.leadPicks[k]; forgotten.push(`leadPicks.${k}`); }
      const pruned = pruneEnvCredits(health);
      return { save: true, payload: { ok: true, forgotten, prunedEnvCredits: pruned } };
    });
    const hints = cleanupHints(runIdOf, baseBranch);
    const remoteBranches = flags["delete-remote-branch"] ? deleteRemoteBranches(runIdOf, baseBranch) : null;
    const autoReleased = routerReleaseResult?.ok === true;
    out({
      ok: true,
      archivedTo: dest,
      ...(hints.length ? { cleanupHints: hints } : {}),
      ...(remoteBranches ? { remoteBranches } : {}),
      ...(tidy.ok && tidy.prunedEnvCredits.length ? { prunedEnvCredits: tidy.prunedEnvCredits } : {}),
      ...(tidy.ok && tidy.forgotten.length ? { forgotten: tidy.forgotten } : {}),
      ...(companions.length ? { companions } : {}),
      ...(streamStatuses.length ? { streams: streamStatuses } : {}),
      ...(viewerStopped !== null ? { viewerStopped } : {}),
      ...(watchdogDeleted
        ? { watchdogDeleted: true, watchdogScheduledTaskId: leadWatchdog.scheduledTaskId }
        : leadWatchdog?.scheduledTaskId
          ? { pendingWatchdogDelete: { scheduledTaskId: leadWatchdog.scheduledTaskId, hint: "The Lead didn't disarm its watchdog: call delete_scheduled_task with this scheduledTaskId." } }
          : {}),
      ...(scheduleStop?.deleted === true
        ? { scheduleDeleted: true, scheduledTaskId: scheduleStop.scheduledTaskId }
        : scheduleStop
          ? { pendingScheduleDelete: scheduleStop }
          : {}),
      ...(routerReleaseResult ? { routerRelease: routerReleaseResult } : {}),
      ...(runBoxes.length
        ? {
            boxes: runBoxes.map((m) => ({ label: m.label, environmentId: m.environmentId })),
            ...(autoReleased ? {} : { next: `Release these boxes through the box skill that brought them up, for run ${runIdOf}.` }),
          }
        : {}),
      runStatus,
      ...(runStatus !== "COMPLETE" ? { forced: true } : {}),
    });
    return;
  }

  // Background SWR usage refresh worker (spawned detached by prefetchUsage).
  if (cmd === "_refresh-usage") {
    const loadedRef = loadConfig(flags.config);
    if (!loadedRef.ok) return;
    activeConfig = loadedRef.config;
    const requested = typeof flags.providers === "string"
      ? flags.providers.split(",").map((s) => s.trim()).filter(Boolean)
      : probedProviders();
    const valid = requested.filter((p) => probedProviders().includes(p) && probeEnabled(loadedRef.config, p));
    if (valid.length) await readUsage(valid, { cacheFile: USAGE_PATH, ttlMs: 0, force: valid });
    return;
  }

  // draft-config: auto-draft or refresh ~/.t3/swarm/config.json from live orchestrator_capabilities
  // (via ACP MCP bridge or --capabilities <file|->). Works even before config.json exists.
  if (cmd === "draft-config") {
    let caps = null;
    let source = null;
    if (flags.capabilities !== undefined) {
      const read = readCapabilities(flags.capabilities);
      if (read.error) {
        out({ ok: false, error: read.error }, 1);
        return;
      }
      caps = read.docs;
      source = flags.capabilities === "-" ? "stdin" : String(flags.capabilities);
    } else if (acpBridgeAvailable()) {
      const r = callAcpMcp("orchestrator_capabilities", {}, { timeoutMs: 10_000 });
      if (!r.ok) {
        out({ ok: false, error: `Could not read live orchestrator_capabilities via ACP bridge (${r.error}). Pass --capabilities <file|-> instead.` }, 1);
        return;
      }
      caps = [r.result];
      source = "acp-mcp-call";
    } else {
      out({ ok: false, error: "Pass --capabilities <file|-> (saved orchestrator_capabilities JSON) or run inside T3 Code with the ACP bridge." }, 1);
      return;
    }
    const existingLoaded = loadConfig(flags.config);
    const existing = existingLoaded.ok ? existingLoaded.config : null;
    const drafted = draftConfigFromCapabilities(caps, { existing, scriptPath: SCRIPT_PATH });
    if (!drafted.ok) {
      out(drafted, 1);
      return;
    }
    const validation = validateConfig(drafted.draft);
    const targetPath = typeof flags.config === "string" ? path.resolve(flags.config) : DEFAULT_CONFIG_PATH;
    let written = false;
    if (flags.write === true) {
      if (validation.errors.length) {
        out({ ok: false, error: "Drafted config has validation errors; nothing written.", validation, draft: drafted.draft }, 1);
        return;
      }
      atomicWriteJson(targetPath, drafted.draft);
      written = true;
    }
    out({
      ok: validation.errors.length === 0,
      source,
      configPath: targetPath,
      updatedExisting: Boolean(existing),
      written,
      providersDiscovered: drafted.providersDiscovered,
      pruned: drafted.pruned,
      added: drafted.added,
      ...(drafted.skipped?.length ? { skipped: drafted.skipped } : {}),
      validation,
      draft: drafted.draft,
      ...(written ? {} : { next: `Review draft with the user, then pass --write to save to ${targetPath} and run doctor.` }),
    }, validation.errors.length === 0 ? 0 : 1);
    return;
  }

  // Config-backed commands
  const loaded = loadConfig(flags.config);
  if (!loaded.ok) {
    out(
      {
        ok: false,
        status: loaded.status,
        configPath: loaded.configPath,
        configSource: loaded.configSource || "global",
        scriptPath: SCRIPT_PATH,
        referencesDir: REFERENCES_DIR,
        hint: "Run the t3-swarm-setup skill to generate ~/.t3/swarm/config.json from your enabled T3 providers.",
        ...(loaded.error ? { error: loaded.error } : {}),
      },
      cmd === "doctor" ? 0 : 2
    );
    return;
  }

  const { config, configPath, configSource, projectOverridePath } = loaded;
  activeConfig = config;

  // A run's boxes: `register` records the list the Coordinator got from the box skill and T3 (it replaces the
  // run's list; [] clears it), `show` prints it. Starting and stopping boxes is the box skill's job.
  if (cmd === "boxes") {
    const verb = positional[1] || "show";
    if (!["register", "show"].includes(verb)) {
      out({ ok: false, error: "Usage: swarm.mjs boxes register|show --run <runId> ['<json>']. Boxes are started and stopped by the user's box skill, not the swarm." }, 1);
      return;
    }
    const runId = typeof flags.run === "string" ? flags.run : currentRun();
    if (!runId) {
      out({ ok: false, error: "Pass --run <runId> (or run this from the run's swarm/ branch)." }, 1);
      return;
    }
    if (!fs.existsSync(runLedgerPath(runId))) {
      out({ ok: false, error: `Run ${runId} not found in ${RUNS_DIR}: boxes belong to a run that init created.` }, 1);
      return;
    }
    if (verb === "register") {
      const raw = positional[2] !== undefined && positional[2] !== "-" ? positional[2] : fs.readFileSync(0, "utf8");
      const parsed = parseRegisterInput(raw);
      if (parsed.error) {
        out({ ok: false, error: parsed.error }, 1);
        return;
      }
      withFileLock(leasePath(runId), () => {
        if (parsed.machines.length) atomicWriteJson(leasePath(runId), { at: new Date().toISOString(), machines: parsed.machines });
        else try { fs.unlinkSync(leasePath(runId)); } catch {}
      });
    }
    placesMemo = undefined;
    cliFlags = { ...cliFlags, run: runId };
    const boxes = runPlaces().envs.filter((e) => !e.local);
    const repo = currentRepoKey();
    out({
      ok: true,
      run: runId,
      repo,
      machines: boxes.map(boxSummary),
      ...(boxes.length && !boxes.some((e) => e.projectId)
        ? { warning: repo ? `No box of this run has a project for ${repo}: picks from this checkout stay here.` : "This checkout has no origin remote, so no box's project matches it: picks stay here." }
        : {}),
    });
    return;
  }

  if (cmd === "doctor") {
    const { errors, warnings } = validateConfig(config);
    await prefetchUsage(config, { configPath });
    const usage = {};
    for (const [provider, snap] of Object.entries(usageSnapshots)) {
      usage[provider] = summarizeUsage(snap);
      if (!snap.ok) warnings.push(`The ${provider} usage probe failed (${snap.error}): picks can't see its real quota. Sign in to its CLI, or set "usageProbes": { "${provider}": false }.`);
      const unmatched = configuredEntries(config).filter(({ entry }) => entry.provider === provider && snap.ok && !groupsFor(snap, entry.model).length).map(({ entry }) => entry.model);
      if (unmatched.length) warnings.push(`${snap.source} lists no quota group for ${[...new Set(unmatched)].join(", ")}; those models aren't quota-checked.`);
    }
    let capabilityCheck = null;
    if (flags.capabilities !== undefined) {
      capabilityCheck = checkCapabilities(config, readCapabilities(flags.capabilities));
    } else if (flags["no-capabilities"] !== true && acpBridgeAvailable()) {
      const liveCaps = callAcpMcp("orchestrator_capabilities", {}, { timeoutMs: 8_000 });
      if (liveCaps.ok) capabilityCheck = { ...checkCapabilities(config, { docs: [liveCaps.result] }), source: "acp-mcp-call" };
    }
    if (capabilityCheck) {
      if (capabilityCheck.error) warnings.push(`--capabilities: ${capabilityCheck.error}`);
      for (const m of capabilityCheck.notAdvertised || []) warnings.push(`${m.id} is in config but ${m.provider} doesn't advertise it (orchestrator_capabilities): every dispatch to it is refused. Remove or replace it through t3-swarm-setup (or swarm.mjs draft-config --write).`);
      for (const m of capabilityCheck.providerUnavailable || []) warnings.push(`${m.id}: provider ${m.provider} ${m.why}.`);
    }
    const writable = checkWritable(SWARM_HOME);
    if (!writable) {
      errors.push(`SWARM_HOME (${SWARM_HOME}) is not writable. Mode 2 requires auto or full-access runtime mode.`);
    }
    const healthRes = await withHealth((health) => ({
      save: false,
      payload: {
        ok: true,
        activeCooldowns: health.cooldowns,
        outcomeDecay: decayTable(health.outcomes),
        recentQuotaErrors: health.recentQuotaErrors,
        activeWaves: Object.fromEntries(Object.entries(health.activeWaves).map(([k, v]) => [k, { localInFlight: localInFlight(v), total: v.length }])),
        unavailable: health.unavailable,
      },
    }));
    if (!healthRes.ok) {
      out(healthRes, 1);
      return;
    }
    const configuredIds = new Set(configuredEntries(config).map(({ entry }) => entryId(entry)));
    for (const [id, u] of Object.entries(healthRes.unavailable || {})) {
      if (configuredIds.has(id)) warnings.push(`${id} was refused at dispatch ${u.count}x (last ${u.at}: ${u.reason}). It is skipped for ${UNAVAILABLE_HOURS} h after each refusal; remove or replace it in config through t3-swarm-setup.`);
    }
    // A broken hooks.mjs fails open (picks go on), so say so loudly here.
    const hooksPresent = fs.existsSync(HOOKS_PATH);
    if (hooksPresent) await loadHooks();
    if (hookError) warnings.push(`hooks.mjs is present but failed to load (${hookError.message}): checkQuota is NOT running, so the hook can't keep picks off exhausted quotas.`);
    else if (hooksPresent && typeof cachedHooks?.checkQuota !== "function") warnings.push("hooks.mjs loaded but exports no checkQuota function; it has no effect.");

    const resolvedLeads = (config.leads || []).map((l, i) => ({
      priority: i + 1,
      provider: l?.provider,
      model: l?.model,
      bucket: l?.provider && l?.model ? getBucket(config, l) : null,
      weight: l?.provider && l?.model ? baseWeight(config, l) : null,
    }));
    const resolvedWorkers = Object.fromEntries(
      VALID_TIERS.map((t) => [
        t,
        (config.workers?.[t] || []).map((w) => ({
          provider: w?.provider,
          model: w?.model,
          bucket: w?.provider && w?.model ? getBucket(config, w) : null,
          weight: w?.provider && w?.model ? baseWeight(config, w) : null,
        })),
      ])
    );
    const wc = weightsCfg(config);
    const selection = {
      leadSelection: wc.leadSelection === "weighted" ? "weighted" : "priority",
      leadBucketMultiplier: avoidMultiplier(config),
      maxSessionsPerBucket: Number.isInteger(wc.maxSessionsPerBucket) ? wc.maxSessionsPerBucket : null,
      maxSessionsByBucket:
        wc.maxSessionsByBucket && typeof wc.maxSessionsByBucket === "object" && !Array.isArray(wc.maxSessionsByBucket) && Object.keys(wc.maxSessionsByBucket).length
          ? wc.maxSessionsByBucket
          : null,
    };

    out(
      {
        ok: errors.length === 0,
        status: errors.length === 0 ? "ready" : "invalid",
        configPath,
        configSource,
        ...(projectOverridePath ? { projectOverridePath } : {}),
        scriptPath: SCRIPT_PATH,
        referencesDir: REFERENCES_DIR,
        swarmHome: SWARM_HOME,
        writable,
        hooksLoaded: hooksPresent && !hookError,
        ...(hookError ? { hookError } : {}),
        ...(Object.keys(usage).length ? { usage } : {}),
        quotaSkipHours: quotaSkipHours(config),
        outcomeDecay: healthRes.outcomeDecay,
        recentQuotaErrors: healthRes.recentQuotaErrors,
        activeWaves: healthRes.activeWaves,
        ...(Object.keys(healthRes.unavailable || {}).length ? { unavailable: healthRes.unavailable } : {}),
        ...(capabilityCheck ? { capabilityCheck } : {}),
        selection,
        statusUpdates: resolveStatusUpdates(config),
        viewer: resolveViewer(config),
        leads: resolvedLeads,
        workers: resolvedWorkers,
        activeCooldowns: healthRes.activeCooldowns,
        errors,
        warnings,
      },
      errors.length === 0 ? 0 : 1
    );
    return;
  }

  if (cmd === "status") {
    const healthRes = await withHealth((health) => ({
      save: false,
      payload: {
        ok: true,
        activeCooldowns: health.cooldowns,
        credits: health.credits,
        leads: (config.leads || []).map((l, i) => ({
          priority: i + 1,
          provider: l.provider,
          bucket: getBucket(config, l),
          model: l.model,
          cooldownKey: l?.provider && l?.model ? activeCooldownKey(config, health, l) : null,
        })),
      },
    }));
    if (!healthRes.ok) {
      out(healthRes, 1);
      return;
    }

    let recentRuns = [];
    if (fs.existsSync(RUNS_DIR)) {
      recentRuns = fs
        .readdirSync(RUNS_DIR)
        .filter((f) => f.endsWith(".md") && RUN_ID_RE.test(f.slice(0, -3))) // not workstream ledgers or boards
        .sort()
        .reverse()
        .slice(0, 5)
        .map((f) => {
          const fullPath = path.join(RUNS_DIR, f);
          const stat = fs.statSync(fullPath);
          return {
            runId: path.basename(f, ".md"),
            path: fullPath,
            status: readLedgerStatus(fullPath),
            updatedAt: stat.mtime.toISOString(),
            ageMinutes: Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 60_000)),
            ...(() => {
              const streams = runStreams(path.basename(f, ".md"));
              return streams.length ? { streams: streams.map((st) => ({ name: st, status: readLedgerStatus(streamLedgerPath(path.basename(f, ".md"), st)) })) } : {};
            })(),
          };
        });
    }

    const hygiene = runsHygiene();
    out({
      ok: true,
      configPath,
      configSource,
      ...(projectOverridePath ? { projectOverridePath } : {}),
      scriptPath: SCRIPT_PATH,
      referencesDir: REFERENCES_DIR,
      ...(hygiene.staleRuns.length ? { staleRuns: hygiene.staleRuns } : {}),
      ...(hygiene.strayFiles.length ? { strayFiles: hygiene.strayFiles } : {}),
      ...(hygiene.staleRuns.length || hygiene.strayFiles.length ? { hygieneHint: "staleRuns: RUNNING for over 24 h with no ledger write; resume the run or archive it (finish <runId> --force). strayFiles don't belong to any run: move them out of runs/." } : {}),
      leads: healthRes.leads,
      activeCooldowns: healthRes.activeCooldowns,
      credits: healthRes.credits,
      statusUpdates: resolveStatusUpdates(config),
      ...(runPlaces().envs.length
        ? { boxes: { run: runPlaces().run, machines: runPlaces().envs.map((e) => ({ ...boxSummary(e), cooldown: envCooldown({ cooldowns: healthRes.activeCooldowns }, e) })) } }
        : {}),
      recentRuns,
    });
    return;
  }

  if (cmd === "init") {
    const requestedParallel = flags["max-parallel"];
    const parallelOverride = typeof requestedParallel === "string" && /^\d+$/.test(requestedParallel) ? Number(requestedParallel) : NaN;
    if (requestedParallel !== undefined && (!Number.isSafeInteger(parallelOverride) || parallelOverride < 1)) {
      out({ ok: false, error: "--max-parallel must be a positive integer." }, 1);
      return;
    }
    const slug = slugify(positional[1] || "task");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const rand = crypto.randomBytes(2).toString("hex");
    const runId = `${stamp}-${slug}-${rand}`;
    ensureDir(RUNS_DIR);
    const statePath = path.join(RUNS_DIR, `${runId}.md`);
    const goal =
      typeof flags.goal === "string" ? flags.goal : "(Coordinator: fill in 1-2 sentence goal)";
    const git = getGitInfo();
    const integrationBranch = git.isGitRepo ? `swarm/${runId}` : null;
    const leadBriefPath = path.join(REFERENCES_DIR, "lead-brief.md");
    const workerBriefPath = path.join(REFERENCES_DIR, "worker-brief.md");
    const maxWorkerLoops = config.defaults?.maxWorkerLoops ?? 2;
    const maxParallelWorkers = requestedParallel === undefined ? config.defaults?.maxParallelWorkers ?? 4 : parallelOverride;
    const worktreeForParallelEdits = config.defaults?.worktreeForParallelEdits !== false;
    const completionChecklist = `## Completion Checklist
- [ ] (Replace this with one row per required outcome; append | evidence: <reference> when verified)
`;
    const content = `# Swarm Run: ${runId}
- **Status:** RUNNING
- **ETA:** (Lead: when the run should finish) | **Critical path:** (Lead: the longest remaining dependency chain)

## Goal & Boundaries
- **Goal:** ${goal}
- **Done criteria:** (tests/checks required before completion)
- **Verify:** targeted (workers): (narrowest test/lint command per area) | full gate (Lead only, once, on the integration branch): (command)
- **Boundaries:** (out-of-scope or constraints)
- **Config:** \`${configPath}\` (${configSource})
- **Runtime:** \`script: ${SCRIPT_PATH}\` | \`leadBrief: ${leadBriefPath}\` | \`workerBrief: ${workerBriefPath}\` | \`worktreeParallel: ${worktreeForParallelEdits}\` | \`maxLoops: ${maxWorkerLoops}\` | \`maxParallel: ${maxParallelWorkers}\`${
      git.isGitRepo
        ? `\n- **Git Base:** \`${git.branch}@${git.commit}\` (dirty: ${git.dirty}) | **Integration Branch:** \`${integrationBranch}\``
        : ""
    }

${completionChecklist}
## Tasks
- [ ] (Lead fills concise rows: task | tier:depth | taskId:<id> | branch@sha | loops:0 | pending)

## Decisions
- (Append 1-line engineering decisions or resolved blockers here)
`;
    if (flags.streams !== undefined) {
      const parsedStreams = parseStreams(flags.streams, config);
      if (parsedStreams.error) {
        out({ ok: false, error: parsedStreams.error }, 1);
        return;
      }
      const { streams } = parsedStreams;
      const total = requestedParallel === undefined ? config.defaults?.maxParallelWorkersTotal ?? maxParallelWorkers : parallelOverride;
      if (!Number.isSafeInteger(total) || total < streams.length) {
        out({ ok: false, error: `Local worker cap (${total}) must allow at least one worker per workstream (${streams.length}). Use fewer workstreams or set --max-parallel.` }, 1);
        return;
      }
      const perStream = Math.floor(total / streams.length);
      const streamCaps = new Map(streams.map((st, i) => [st, perStream + Number(i < total % streams.length)]));
      const boardPath = boardFilePath(runId);
      const branchOf = (st) => (integrationBranch ? `${integrationBranch}--${st}` : null); // not swarm/<id>/<st>: git can't nest refs under a branch
      const runtime = (extra) =>
        `\`script: ${SCRIPT_PATH}\` | \`leadBrief: ${leadBriefPath}\` | \`workerBrief: ${workerBriefPath}\` | \`worktreeParallel: ${worktreeForParallelEdits}\` | \`maxLoops: ${maxWorkerLoops}\` | \`maxParallel: ${extra.maxParallel}\` | \`board: ${boardPath}\`${extra.stream ? ` | \`stream: ${extra.stream}\`` : ""}`;
      const gitLine = (branch) =>
        git.isGitRepo ? `\n- **Git Base:** \`${git.branch}@${git.commit}\` (dirty: ${git.dirty}) | **Integration Branch:** \`${branch}\`` : "";
      const runContent = `# Swarm Run: ${runId}
- **Status:** RUNNING
- **Workstreams:** ${streams.join(", ")} (one Lead each; the integration pass merges them)

## Goal & Boundaries
- **Goal:** ${goal}
- **Done criteria:** (tests/checks required before completion)
- **Verify:** targeted (workers): (narrowest test/lint command per area) | stream gate (each Lead, once, on its stream branch): (command) | full gate (integration pass only, once, on the integration branch): (command)
- **Boundaries:** (shared by every workstream; split shared limits per workstream, e.g. "1 Android build at a time: android only")
- **Config:** \`${configPath}\` (${configSource})
- **Runtime:** ${runtime({ maxParallel: total })}${gitLine(integrationBranch)}

## Workstreams
${streams.map((st) => `- ${st} | ledger: \`${streamLedgerPath(runId, st)}\` | branch: \`${branchOf(st) ?? "(no git)"}\` | lead: (pending) | thread: (pending) | status: RUNNING`).join("\n")}

## Contracts
- (Shared interfaces every workstream honours, one owner each: API shapes, data/save formats, string keys, events, flags. Changes go through the board.)

${completionChecklist}
## Tasks
- [ ] (Integration pass: merge order, conflicts, full gate result)

## Decisions
- (Append 1-line engineering decisions or resolved blockers here)
`;
      const streamContent = (st) => `# Swarm Run: ${runId} (workstream ${st})
- **Status:** RUNNING
- **Workstream:** \`${st}\` | others: ${streams.filter((x) => x !== st).join(", ")} | run ledger: \`${statePath}\` | board: \`${boardPath}\`

## Goal & Boundaries
- **Goal:** (Coordinator: this workstream's slice of the run goal)
- **Files in scope:** (paths this workstream owns; anything else needs a claim on the board first)
- **Done criteria:** (tests/checks required before this workstream is done)
- **Verify:** targeted (workers): (narrowest test/lint command per area) | stream gate (this Lead, once, on the stream branch): (command); the full gate runs once in the integration pass
- **Boundaries:** the run ledger's boundaries apply here too, plus: (this workstream's share of shared limits)
- **Config:** \`${configPath}\` (${configSource})
- **Runtime:** ${runtime({ maxParallel: streamCaps.get(st), stream: st })}${gitLine(branchOf(st))}

${completionChecklist}
## Tasks
- [ ] (Lead fills concise rows: task | tier:depth | taskId:<id> | branch@sha | loops:0 | pending)

## Decisions
- (Append 1-line engineering decisions or resolved blockers here)
`;
      fs.writeFileSync(statePath, runContent, { encoding: "utf8", flag: "wx" });
      for (const st of streams) fs.writeFileSync(streamLedgerPath(runId, st), streamContent(st), { encoding: "utf8", flag: "wx" });
      fs.writeFileSync(
        boardPath,
        `# Board: ${runId}\n<!-- Leads post with \`swarm.mjs post\` and read with \`swarm.mjs board\`; don't edit by hand. -->\n`,
        { encoding: "utf8", flag: "wx" }
      );
      out({
        ok: true,
        runId,
        statePath,
        boardPath,
        streams: streams.map((st) => ({ name: st, statePath: streamLedgerPath(runId, st), branch: branchOf(st), maxParallel: streamCaps.get(st) })),
        configPath,
        configSource,
        scriptPath: SCRIPT_PATH,
        referencesDir: REFERENCES_DIR,
        leadBriefPath,
        workerBriefPath,
        maxWorkerLoops,
        maxParallelWorkers: total,
        worktreeForParallelEdits,
        statusUpdates: resolveStatusUpdates(config, runId),
        viewer: resolveViewer(config, runId),
        git,
        integrationBranch,
      });
      return;
    }

    fs.writeFileSync(statePath, content, { encoding: "utf8", flag: "wx" });
    out({
      ok: true,
      runId,
      statePath,
      configPath,
      configSource,
      scriptPath: SCRIPT_PATH,
      referencesDir: REFERENCES_DIR,
      leadBriefPath,
      workerBriefPath,
      maxWorkerLoops,
      maxParallelWorkers,
      worktreeForParallelEdits,
      statusUpdates: resolveStatusUpdates(config, runId),
      viewer: resolveViewer(config, runId),
      git,
      integrationBranch,
    });
    return;
  }

  if (cmd === "pick-lead") {
    const depth =
      (typeof flags.depth === "string" ? flags.depth : config.defaults?.leadDepth) || "high";
    if (!DEPTH_ORDER.includes(depth)) {
      out({ ok: false, error: `Invalid depth "${depth}". Expected: ${DEPTH_ORDER.join(", ")}.` }, 1);
      return;
    }
    const excludeSet = parseCsvSet(flags.exclude);
    if (flags.run === true) {
      out({ ok: false, error: "--run needs the run id from `init`." }, 1);
      return;
    }
    const runId = typeof flags.run === "string" ? flags.run : null;
    const stream = typeof flags.stream === "string" ? slugify(flags.stream).slice(0, 24) : null;
    if (flags.stream !== undefined && (!stream || !runId)) {
      out({ ok: false, error: "--stream needs a workstream name and --run <run-id>." }, 1);
      return;
    }
    if (runId && !stream && runStreams(runId).length) {
      // A workstream Lead recovering after compaction must name its workstream, or it would make a fresh
      // pick under the plain run key (charging credits, maybe a different bucket).
      out({ ok: false, status: "stream_required", error: `Run ${runId} has workstreams (${runStreams(runId).join(", ")}). Pass --stream <name>: yours is in STATE.md's Runtime line (\`stream: ...\`); the final merge pass uses --stream integrate.` }, 1);
      return;
    }
    if (stream && stream !== "integrate" && !runStreams(runId).includes(stream)) {
      out({ ok: false, error: `Run ${runId} has no workstream "${stream}". Known: ${runStreams(runId).join(", ") || "none"}.` }, 1);
      return;
    }
    await prefetchUsage(config, { configPath });
    const res = await withHealth(async (health) => {
      // The integration pass merges what the workstreams built, so it waits until the board is settled:
      // every workstream COMPLETE, every contract owned and acked, no open asks. Checked on the first
      // pick only; a failover of the integration Lead goes straight through.
      if (stream === "integrate" && !health.leadPicks[`${runId}#integrate`] && !flags.force) {
        const names = runStreams(runId);
        const board = readBoard(runId);
        const issues = board ? unsettled(boardState(board.posts, names)) : [];
        for (const st of names) {
          const file = streamLedgerPath(runId, st);
          const s = readLedgerStatus(file);
          if (s !== "COMPLETE") issues.unshift({ workstream: st, status: s || "unknown" });
          else {
            const remaining = goalGaps(ledgerText(file));
            if (remaining?.length) issues.unshift({ workstream: st, status: "goal_incomplete", remaining });
          }
        }
        if (issues.length) {
          return {
            save: false,
            payload: {
              ok: false,
              status: "board_unsettled",
              error: `Run ${runId} isn't ready for the integration pass.`,
              issues,
              hint: "Settle each issue first: a workstream not COMPLETE is still running (or needs its Lead's outcome handled); a contract with missing acks needs its owner's confirmation: check the owner's branch and `post <run> --from coordinator --kind ack \"#<n> verified\"`, or re-dispatch that Lead with the question; a contract with no owner gets a replacement (`post --from coordinator --kind contract --owner <stream> --replaces <n>`); answer open asks with `post --from coordinator --kind answer --to <asker>`. Pass --force to integrate anyway.",
            },
          };
        }
      }
      // --failover-reason: the Coordinator is replacing the run's current Lead. quota records the error
      // (cooldown + recent quota error on its bucket); anything else just leaves that Lead out of this pick.
      const failoverReason = typeof flags["failover-reason"] === "string" ? flags["failover-reason"] : null;
      const pickKey = runId && stream ? `${runId}#${stream}` : runId;
      const priorPick = pickKey ? health.leadPicks[pickKey] : null;
      const failoverNotes = [];
      let quotaRecord = null;
      if (failoverReason) {
        if (!priorPick) {
          failoverNotes.push(`--failover-reason ${failoverReason}: ${pickKey || "this pick"} has no current Lead to replace; picked fresh.`);
        } else if (failoverReason === "quota") {
          const reset = parseReset(flags.reset);
          if (reset.error) return { save: false, payload: { ok: false, error: reset.error } };
          quotaRecord = recordQuota(config, health, priorPick.id, { untilMs: reset.untilMs, reason: typeof flags.reason === "string" ? flags.reason : "lead quota" });
          priorPick.failedReason = "quota";
        } else {
          excludeSet.add(priorPick.id);
          priorPick.failedReason = failoverReason;
        }
      }
      const picked = await pickLeadFor(config, health, { depth, excludeSet, runId, stream });
      const { healthy, skipped } = picked;

      if (healthy.length === 0) {
        return {
          save: false,
          payload: {
            ok: false,
            status: "no_healthy_lead",
            error: `No eligible Lead available for depth "${depth}" (configured leads and heavy fallback).`,
            hint:
              "Check `skipped`: if a whole bucket is cooled down for one model's limit, clear it and cool down `<provider>:<model>` instead. Then ask the user in plain text.",
            skipped,
            activeCooldowns: health.cooldowns,
          },
          ...(quotaRecord ? { save: true } : {}),
        };
      }

      const choice = picked.choice;
      const chosen = choice.chosen;
      if (pickKey && !choice.sticky) health.leadPicks[pickKey].depth = depth;
      // Leads always stay on this machine: one router and one health.json route every quota.
      const next = healthy.find((h) => h !== chosen);
      const nextFallback = next
        ? { provider: next.lead.provider, bucket: next.bucket, model: next.lead.model, source: next.source }
        : null;
      const built = buildTarget(config, chosen.lead, depth);
      const { target } = built;
      const { depthDropped } = built;
      const others = runId && stream && stream !== "integrate"
        ? Object.fromEntries(Object.entries(health.leadPicks).filter(([k]) => k.startsWith(`${runId}#`) && k !== `${runId}#${stream}`).map(([k, v]) => [k.slice(runId.length + 1), v.id]))
        : null;

      // Mode 2 only pays off when the Lead and its workers can spread over more than one quota bucket.
      const workerCands = [];
      for (const tier of VALID_TIERS) {
        const { eligible } = await eligibleWorkers(config, health, tier, config.defaults?.workerDepth || "medium", new Set(), {});
        workerCands.push(...weighEligible(config, health, eligible, new Set()));
      }
      const leadCands = healthy.map((h) => ({ bucket: h.bucket, base: h.weight > 0 ? Math.max(1, h.weight) : 0 }));
      const collapse = singleBucketInfo(effectiveBuckets([...leadCands, ...workerCands]), "Lead and worker");

      const renderedBrief =
        runId && fs.existsSync(scopeLedger(runId, stream))
          ? renderLeadBriefFile({ runId, stream, config, configPath, leadBucket: chosen.bucket })
          : null;

      return {
        save: choice.changed || Boolean(quotaRecord) || Boolean(failoverReason),
        payload: withHookWarnings({
          ok: true,
          ...collapse,
          ...(quotaRecord ? { quotaRecorded: quotaRecord } : {}),
          ...(failoverNotes.length ? { notes: failoverNotes } : {}),
          ...(stream ? { stream, statePath: stream === "integrate" ? runLedgerPath(runId) : streamLedgerPath(runId, stream), boardPath: boardFilePath(runId) } : {}),
          ...(others && Object.keys(others).length ? { otherStreamLeads: others } : {}),
          ...(choice.sharedWith ? { sharedWith: choice.sharedWith, note: `No free lead; sharing a model with workstream "${choice.sharedWith}".` } : {}),
          priority: chosen.priority,
          source: chosen.source,
          selection: weightsCfg(config).leadSelection === "weighted" ? "weighted" : "priority",
          weight: chosen.weight,
          ...(runId ? { runId, sticky: choice.sticky } : {}),
          ...(choice.failoverFrom ? { failoverFrom: choice.failoverFrom, refunded: choice.refunded, failoverReason: picked.failoverReason } : {}),
          ...(picked.recentQuotaOnBucket ? { recentQuotaOnBucket: picked.recentQuotaOnBucket } : {}),
          ...(chosen.source === "heavy-fallback"
            ? { note: "Every configured lead is unavailable; using the heavy worker pool as Lead." }
            : {}),
          ...(skipped.length ? { skipped } : {}),
          depth,
          bucket: chosen.bucket,
          target,
          depthDropped,
          fallbackAvailable: Boolean(nextFallback),
          nextFallback,
          configPath,
          configSource,
          scriptPath: SCRIPT_PATH,
          leadBriefPath: path.join(REFERENCES_DIR, "lead-brief.md"),
          ...(renderedBrief ? { renderedLeadBriefPath: renderedBrief.path } : {}),
          ...(renderedBrief && flags["inline-brief"] === true ? { leadBrief: renderedBrief.text } : {}),
          workerBriefPath: path.join(REFERENCES_DIR, "worker-brief.md"),
        }),
      };
    });
    out(res, res.ok ? 0 : 1);
    return;
  }

  if (cmd === "render-brief") {
    const runId = typeof flags.run === "string" ? flags.run : currentRun();
    const stream = typeof flags.stream === "string" ? slugify(flags.stream).slice(0, 24) : currentStream();
    if (!runId || !fs.existsSync(scopeLedger(runId, stream))) {
      out({ ok: false, error: "Usage: swarm.mjs render-brief --run <runId> [--stream <name>] [--bucket <leadBucket>] [--stdout]" }, 1);
      return;
    }
    const health = loadHealthLocked();
    const pickKey = waveKeyOf(runId, stream);
    const priorLead = health.ok ? health.health.leadPicks?.[pickKey] : null;
    let leadBucket = typeof flags.bucket === "string" && flags.bucket.trim() ? flags.bucket.trim() : null;
    if (!leadBucket && priorLead?.id) {
      const colon = priorLead.id.indexOf(":");
      const entry = { provider: priorLead.id.slice(0, colon), model: priorLead.id.slice(colon + 1) };
      leadBucket = getBucket(config, entry);
    }
    const rendered = renderLeadBriefFile({ runId, stream, config, configPath, leadBucket: leadBucket || "<LEAD_BUCKET>" });
    if (!rendered) {
      out({ ok: false, error: "Could not render lead-brief.md." }, 1);
      return;
    }
    if (flags.stdout === true) {
      process.stdout.write(rendered.text);
      return;
    }
    out({ ok: true, run: runId, ...(stream ? { stream } : {}), renderedLeadBriefPath: rendered.path, leadBucket: leadBucket || null });
    return;
  }

  if (cmd === "report") {
    const runId = currentRun();
    const stream = runId ? currentStream() : null;
    const batchItems = parseReportBatch(positional.slice(1), flags);
    if (batchItems?.error) {
      out({ ok: false, error: batchItems.error }, 1);
      return;
    }
    if (batchItems) {
      const results = [];
      let allOk = true;
      for (const item of batchItems) {
        const r = await executeSingleReport(config, {
          model: item.model,
          outcome: item.outcome,
          slot: item.slot,
          runId: item.run || runId,
          stream: item.stream || stream,
          resetRaw: item.reset,
          reason: item.reason,
          boxSlot: item.boxSlot,
          boxOutcome: item.boxOutcome,
          minCooldown: item.minCooldown,
          noRouterDone: flags["no-router-done"] === true || item.noRouterDone === true,
          configPath,
        });
        results.push(r);
        if (!r.ok) allOk = false;
      }
      out({ ok: allOk, count: results.length, results }, allOk ? 0 : 1, { compact: flags.compact === true });
      return;
    }

    const r = await executeSingleReport(config, {
      model: typeof flags.model === "string" ? flags.model.trim() : "",
      outcome: typeof flags.outcome === "string" ? flags.outcome.trim().toLowerCase() : "",
      slot: typeof flags.slot === "string" ? flags.slot.trim() : null,
      runId,
      stream,
      resetRaw: flags.reset,
      reason: typeof flags.reason === "string" ? flags.reason : null,
      boxSlot: typeof flags["box-slot"] === "string" ? flags["box-slot"].trim() : null,
      boxOutcome: typeof flags["box-outcome"] === "string" ? flags["box-outcome"].trim().toLowerCase() : null,
      minCooldown: typeof flags["min-cooldown"] === "string" ? flags["min-cooldown"].trim() : null,
      noRouterDone: flags["no-router-done"] === true,
      configPath,
    });
    out(r, r.ok ? 0 : 1, { compact: flags.compact === true });
    return;
  }

  if (cmd === "clear-outcomes") {
    const id = positional[1] || null;
    const res = await withHealth((health) => {
      const cleared = id ? (Object.prototype.hasOwnProperty.call(health.outcomes, id) ? [id] : []) : Object.keys(health.outcomes);
      for (const k of cleared) delete health.outcomes[k];
      return { save: true, payload: { ok: true, cleared, remaining: Object.keys(health.outcomes) } };
    });
    out(res, res.ok ? 0 : 1);
    return;
  }

  if (cmd === "pick-worker" || cmd === "pick-workers") {
    const specs = cmd === "pick-worker" ? [positional[1] || "balanced"] : positional.slice(1);
    if (specs.length === 0) {
      out({ ok: false, error: "Usage: swarm.mjs pick-workers <tier[:depth]> [tier[:depth]...] [--avoid bucket] [--place local|box|<label>] [--needs tags] [--prefers tags] [--read-only] [--force-wave] [--no-brief] [--compact] [--fallback|--strict]" }, 1);
      return;
    }
    const maxParallel = config.defaults?.maxParallelWorkers ?? 4;
    if (cmd === "pick-workers" && !flags["force-wave"] && specs.length > maxParallel && !currentRun()) {
      out({ ok: false, error: `Requested ${specs.length} parallel workers, exceeding maxParallelWorkers (${maxParallel}). Split into smaller waves or pass --force-wave.` }, 1);
      return;
    }
    await prefetchUsage(config, { configPath });
    const compact = flags.compact === true;
    const omitBrief = compact || flags["no-brief"] === true;
    const res = await withHealth(async (health) => {
      const wave = await pickWave(config, health, specs, {
        avoidSet: parseCsvSet(flags.avoid),
        excludeSet: parseCsvSet(flags.exclude),
        place: typeof flags.place === "string" ? flags.place : null,
        needs: typeof flags.needs === "string" ? flags.needs : null,
        prefers: typeof flags.prefers === "string" ? flags.prefers : null,
        base: typeof flags.base === "string" ? flags.base : null,
        branch: typeof flags.branch === "string" ? flags.branch : null,
        readOnly: flags["read-only"] === true,
        forceWave: flags["force-wave"] === true,
        strict: flags.strict === true,
        fallback: flags.fallback === true,
      });
      if (!wave.ok) return { save: false, payload: withHookWarnings({ ...wave, configSource }) };
      const workerBriefPath = path.join(REFERENCES_DIR, "worker-brief.md");
      const brief = omitBrief ? { workerBriefPath } : { workerBriefPath, workerBrief: readWorkerBrief() };
      const { picks, ...waveInfo } = wave;
      if (flags.direct === true && !flags.place && !flags.needs && !flags.prefers && Object.keys(router().config?.machines ?? {}).length) {
        waveInfo.placementHint = "A box is set up and this pick runs on this machine. Unless the work must stay here, check `box-router advise`, then pick again with --place auto --base <pushed branch>.";
      }
      if (cmd === "pick-worker") {
        const { ok: _ok, ...waveRest } = waveInfo;
        const p0 = compact ? compactPick(picks[0]) : picks[0];
        return { save: true, payload: withHookWarnings({ ...p0, ...waveRest, ...singleBucketInfo(picks[0].eligibleBuckets || [], picks[0].tier), ...(compact ? {} : { configSource }), ...brief }) };
      }
      const outPicks = compact ? picks.map(compactPick) : picks;
      const topUsageBlocked = compact ? dedupeUsageBlocked(picks) : null;
      return {
        save: true,
        payload: withHookWarnings({
          ...waveInfo,
          count: picks.length,
          ...(compact ? {} : { configSource }),
          ...(topUsageBlocked?.length ? { usageBlocked: topUsageBlocked } : {}),
          picks: outPicks,
          ...brief,
        }),
      };
    });
    if (res.ok && res.run) {
      const rec = recordPicks(res.run, cmd === "pick-worker" ? [res] : res.picks);
      if (compact && rec.afterDispatch) {
        const { afterDispatch: _drop, ...recRest } = rec;
        Object.assign(res, recRest);
      } else {
        Object.assign(res, rec);
      }
    }
    out(res, res.ok ? 0 : 1, { compact });
    return;
  }

  // After delegate_task returns: record one worker (--slot ... --thread ...) or a whole wave
  // (`dispatched [--run <runId>] <slot>=<thread>[@<branch>] ...`) so the watchdog can find them.
  if (cmd === "dispatched") {
    const pairs = positional.slice(1);
    const items = [];
    if (pairs.length > 0) {
      for (const raw of pairs) {
        const eq = raw.indexOf("=");
        if (eq <= 0 || eq === raw.length - 1) {
          out({ ok: false, error: `Invalid dispatched entry "${raw}". Use <slot>=<thread> or <slot>=<thread>@<branch>.` }, 1);
          return;
        }
        const slot = raw.slice(0, eq).trim();
        const rhs = raw.slice(eq + 1).trim();
        const atIdx = rhs.lastIndexOf("@");
        const hasBranch = atIdx > 0 && !rhs.slice(atIdx + 1).includes(":");
        items.push({
          slot,
          thread: hasBranch ? rhs.slice(0, atIdx) : rhs,
          branch: hasBranch ? rhs.slice(atIdx + 1) : "",
        });
      }
    } else {
      const slot = typeof flags.slot === "string" ? flags.slot.trim() : "";
      const thread = typeof flags.thread === "string" ? flags.thread.trim() : "";
      if (!slot || !thread) {
        out({ ok: false, error: "Usage: swarm.mjs dispatched --slot <waveSlot> --thread <childThreadId> [--branch <branch>] [--worktree <path>] [--task <taskId>] [--run <runId>]  OR  dispatched [--run <runId>] <slot>=<thread>[@<branch>] ..." }, 1);
        return;
      }
      items.push({
        slot,
        thread,
        branch: typeof flags.branch === "string" ? flags.branch.trim() : "",
        worktree: typeof flags.worktree === "string" ? flags.worktree.trim() : "",
        taskId: typeof flags.task === "string" ? flags.task.trim() : "",
      });
    }
    const runId = currentRun() || findRunForSlot(RUNS_DIR, items[0].slot);
    if (!runId || !fs.existsSync(runLedgerPath(runId))) {
      out({ ok: false, error: `No run found for slot ${items[0].slot}: pass --run <runId>.` }, 1);
      return;
    }
    const health = loadHealthLocked();
    const waveEntries = health.ok ? Object.entries(health.health.activeWaves).flatMap(([k, list]) => (k === runId || k.startsWith(`${runId}#`) ? list : [])) : [];
    const rec = updateWorkerRecords(RUNS_DIR, runId, (r) => {
      const updated = [];
      for (const it of items) {
        const wave = waveEntries.find((w) => w.id === it.slot);
        let w = r.workers.find((x) => x.slot === it.slot);
        if (!w) {
          w = { slot: it.slot, ...(wave ? { model: wave.model, tier: wave.tier, environment: wave.environment, remote: wave.remote, ...(wave.via ? { via: wave.via } : {}), pickedAt: wave.at } : { pickedAt: new Date().toISOString() }) };
          if (w.remote && w.via === "t3-box-router") w.branch = routerWorkerBranch(runId, it.slot);
          r.workers.push(w);
        }
        w.thread = it.thread;
        w.dispatchedAt = new Date().toISOString();
        if (it.branch) w.branch = it.branch;
        if (it.worktree) w.worktree = path.resolve(it.worktree);
        if (it.taskId) w.taskId = it.taskId;
        updated.push({ ...w });
      }
      return { workers: updated, leadWatchdog: r.leadWatchdog };
    });
    if (items.length === 1) {
      const worker = rec.workers[0];
      out({
        ok: true,
        run: runId,
        worker,
        ...(worker.branch ? {} : { hint: "No branch recorded: pass --branch (or --worktree) once you know it, so the watchdog can see the worker's commits." }),
        ...watchdogNudge(runId, rec.leadWatchdog),
      }, 0, { compact: flags.compact === true });
      return;
    }
    out({
      ok: true,
      run: runId,
      count: rec.workers.length,
      workers: rec.workers,
      ...watchdogNudge(runId, rec.leadWatchdog),
    }, 0, { compact: flags.compact === true });
    return;
  }

  if (cmd === "watchdog") {
    const sub = ["arm", "disarm", "check"].includes(positional[1]) ? positional[1] : "check";
    const runId = currentRun();
    if (runId && !fs.existsSync(runLedgerPath(runId)) && fs.existsSync(path.join(ARCHIVE_DIR, `${runId}.md`))) {
      out({ ok: true, run: runId, ledgerStatus: "ARCHIVED", verdict: "FINISHED", update: [`Run ${runId} is finished and archived.`], ...(cliFlags.tick ? { post: true, postReasons: ["finished"] } : {}) });
      return;
    }
    if (!runId || !fs.existsSync(runLedgerPath(runId))) {
      out({ ok: false, error: "Usage: swarm.mjs watchdog [check|arm|disarm] --run <runId> [--since <dur|ISO>] [--stall <minutes>] [--repo <path>] [--no-fetch] [--scheduled-task <id>] [--every-ms <ms>]" }, 1);
      return;
    }
    if (sub === "arm") return out(...armWatchdog(runId, configPath));
    if (sub === "disarm") return out(...disarmWatchdog(runId));
    const res = watchRun(config, runId);
    if (res.ok && cliFlags.tick) {
      // Only the Coordinator's check-in keeps tick state, so the Lead's own watchdog runs don't hide a moved ETA.
      const file = path.join(RUNS_DIR, `${runId}.tick.json`);
      let last = null;
      try { last = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      const t = tickDecision(res, last);
      try { fs.writeFileSync(file, JSON.stringify(t.state, null, 2) + "\n"); } catch {}
      Object.assign(res, { post: t.post, postReasons: t.postReasons, ...(t.repeat ? { repeat: t.repeat } : {}) });
    }
    out(res, res.ok ? 0 : 1);
    return;
  }
}

// ---------------------------------------------------------------------------------------------------
// Watchdog plumbing (logic in swarm-watch.mjs)
// ---------------------------------------------------------------------------------------------------
function watchCfg(config) {
  const w = config?.watchdog && typeof config.watchdog === "object" ? config.watchdog : {};
  const posInt = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    stallMinutes: posInt(cliFlags.stall, posInt(w.stallMinutes, DEFAULT_STALL_MINUTES)),
    landStallMinutes: posInt(w.landStallMinutes, DEFAULT_LAND_STALL_MINUTES),
    slowMinutes: posInt(w.slowMinutes, DEFAULT_SLOW_MINUTES),
    everyMs: posInt(w.everyMs, DEFAULT_WATCHDOG_EVERY_MS),
    boxProbe: w.boxProbe && typeof w.boxProbe === "object" ? w.boxProbe : {},
  };
}

function watchdogNudge(runId, leadWatchdog) {
  if (leadWatchdog?.scheduledTaskId) return {};
  return {
    watchdog: {
      armed: false,
      do: `Nothing else wakes you while workers run. Arm your self-wake now: node "${SCRIPT_PATH}" watchdog arm --run ${runId} (then follow its output).`,
    },
  };
}

// Add each pick to the run's dispatch records; returns fields for the pick output.
function recordPicks(runId, picks) {
  try {
    const rec = updateWorkerRecords(RUNS_DIR, runId, (r) => {
      const at = new Date().toISOString();
      for (const p of picks) {
        if (!p?.waveSlot || r.workers.some((w) => w.slot === p.waveSlot)) continue;
        const remote = Boolean(p.placement?.remote);
        const via = p.placement?.via || null;
        r.workers.push({
          slot: p.waveSlot,
          model: `${p.provider}:${p.model}`,
          tier: `${p.tier}:${p.depth}`,
          environment: p.placement?.environment || "local",
          remote,
          ...(via ? { via } : {}),
          ...(p.readOnly ? { readOnly: true } : {}),
          pickedAt: at,
          ...(remote && via === "t3-box-router" && !p.readOnly ? { branch: routerWorkerBranch(runId, p.waveSlot) } : {}),
        });
      }
      return r.leadWatchdog;
    });
    return {
      afterDispatch: `After each delegate_task: node "${SCRIPT_PATH}" dispatched --slot <waveSlot> --thread <childThreadId> [--branch <its branch>] (the watchdog reads its branch and worktree).`,
      ...watchdogNudge(runId, rec),
    };
  } catch (err) {
    return { warnings: [`couldn't record the pick for the watchdog: ${err.message}`] };
  }
}

// report: close the worker's record (fail soft; a run may predate records).
async function markWorker(runId, slot, fields) {
  if (!slot) return;
  const run = runId || findRunForSlot(RUNS_DIR, slot);
  if (!run || !fs.existsSync(path.join(RUNS_DIR, `${run}.workers.json`))) return;
  try {
    updateWorkerRecords(RUNS_DIR, run, (r) => {
      const w = r.workers.find((x) => x.slot === slot);
      if (w) Object.assign(w, fields);
    });
  } catch {}
}

function armWatchdog(runId, configPath) {
  const { everyMs } = watchCfg(activeConfig);
  const every = Number(cliFlags["every-ms"]) > 0 ? Math.max(60_000, Number(cliFlags["every-ms"])) : everyMs;
  const given = typeof cliFlags["scheduled-task"] === "string" ? cliFlags["scheduled-task"].trim() : "";
  const save = (id, via) => {
    updateWorkerRecords(RUNS_DIR, runId, (r) => { r.leadWatchdog = { scheduledTaskId: id, everyMs: every, armedAt: new Date().toISOString(), via }; });
    return [{ ok: true, armed: true, scheduledTaskId: id, everyMs: every, via, next: `Before you return STATUS: node "${SCRIPT_PATH}" watchdog disarm --run ${runId}` }];
  };
  if (given) return save(given, "recorded");
  const prompt = buildWatchdogPrompt({ runId, scriptPath: SCRIPT_PATH, configPath });
  const payload = { title: `Lead watchdog: ${slugFromRunId(runId)}`, prompt, bindToCurrentThread: true, schedule: { type: "interval", everyMs: every } };
  if (acpBridgeAvailable()) {
    const res = callAcpMcp("schedule_task", payload);
    const id = res.ok ? res.result?.scheduledTaskId || res.result?.id : null;
    if (id) return save(id, "acp-mcp-call");
  }
  return [{
    ok: true,
    armed: false,
    scheduleTask: payload,
    next: `Call schedule_task with scheduleTask exactly (it binds to your own thread), then: node "${SCRIPT_PATH}" watchdog arm --run ${runId} --scheduled-task <scheduledTaskId>. If schedule_task isn't available, say so in the ledger's Decisions.`,
  }];
}

function disarmWatchdog(runId) {
  const rec = readWorkerRecords(RUNS_DIR, runId);
  const id = rec.leadWatchdog?.scheduledTaskId;
  if (!id) return [{ ok: true, disarmed: false, note: "No Lead watchdog recorded for this run." }];
  let deleted = false;
  if (acpBridgeAvailable()) {
    const res = callAcpMcp("delete_scheduled_task", { scheduledTaskId: id });
    deleted = res.ok || /not found|does not exist/i.test(res.error || "");
  }
  updateWorkerRecords(RUNS_DIR, runId, (r) => { r.leadWatchdog = null; });
  return [{ ok: true, disarmed: true, scheduledTaskId: id, ...(deleted ? { deleted: true } : { next: `Call delete_scheduled_task with scheduledTaskId ${id}.` }) }];
}

function gitOk(repo, args) {
  try { execFileSync("git", ["-C", repo, ...args], { stdio: "ignore", timeout: 15_000 }); return true; } catch { return false; }
}

function routerWorktreeRoot(label) {
  const m = router()?.config?.machines?.[label];
  return typeof m?.worktreeRoot === "string" && m.worktreeRoot ? m.worktreeRoot.replace(/\/+$/, "") : "~/work";
}

function parseSince(raw, now) {
  if (raw === undefined) return now - DEFAULT_SINCE_MINUTES * 60_000;
  const m = parseDurationMinutes(String(raw));
  if (Number.isFinite(m) && m >= 1) return now - m * 60_000;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : now - DEFAULT_SINCE_MINUTES * 60_000;
}

function watchRun(config, runId) {
  const now = Date.now();
  const cfg = watchCfg(config);
  const sinceMs = parseSince(cliFlags.since, now);
  const warnings = [];
  const ledger = runLedgerPath(runId);
  const streams = runStreams(runId);
  const ledgerTexts = [ledgerText(ledger), ...streams.map((st) => ledgerText(streamLedgerPath(runId, st)))].join("\n");
  const rows = ledgerRowsBySlot(ledgerTexts);
  const records = readWorkerRecords(RUNS_DIR, runId);

  // In-flight workers: unreported records, plus (for runs that predate records) the run's activeWaves picks.
  const inFlight = records.workers.filter((w) => !w.reportedAt).map((w) => ({ ...w }));
  const health = loadHealthLocked();
  if (health.ok) {
    for (const [k, list] of Object.entries(health.health.activeWaves)) {
      if (k !== runId && !k.startsWith(`${runId}#`)) continue;
      for (const w of list) {
        if (records.workers.some((r) => r.slot === w.id)) continue;
        inFlight.push({ slot: w.id, model: w.model, tier: w.tier, environment: w.environment, remote: w.remote, ...(w.via ? { via: w.via } : {}), pickedAt: w.at, legacy: true, ...(w.remote && w.via === "t3-box-router" ? { branch: routerWorkerBranch(runId, w.id) } : {}) });
      }
    }
  }
  const workers = [];
  for (const w of inFlight) {
    const row = rows.get(w.slot);
    if (row?.done) continue; // the ledger says it returned
    if (!w.branch && row?.branch) w.branch = row.branch;
    if (!w.thread && row?.thread) w.thread = row.thread;
    workers.push(w);
  }

  const repo = typeof cliFlags.repo === "string" ? gitRoot(path.resolve(cliFlags.repo)) : gitRoot(process.cwd());
  let refs = [];
  if (!repo) warnings.push("Not in a git checkout of the run's repo (pass --repo): commits weren't checked.");
  else {
    if (!cliFlags["no-fetch"]) {
      const f = fetchRun(repo, runId, workers.map((w) => w.branch).filter(Boolean));
      if (!f.ok) warnings.push(`git fetch origin failed (${f.error}): using the last fetched refs.`);
      else if (f.warning) warnings.push(f.warning);
    }
    refs = runRefs(repo, runId);
  }
  const wts = repo ? localWorktrees(repo) : {};

  // Evidence per worker. Box probes stop after one failure per box and a total budget, so a tick stays short.
  const localDirs = [];
  const probeFailed = new Set();
  const PROBE_BUDGET_MS = 60_000;
  for (const w of workers) {
    const ev = { jobs: [] };
    if (repo && w.branch) {
      const t = refTimes(repo, [`refs/remotes/origin/${w.branch}`, `refs/heads/${w.branch}`]);
      const vals = Object.values(t);
      if (vals.length) ev.commitAt = Math.max(...vals);
    }
    if (!w.remote) {
      const dir = w.worktree || (w.branch ? wts[w.branch] : null);
      if (dir && dir !== repo) {
        const a = worktreeActivity(dir);
        if (a.ok) {
          Object.assign(ev, { lastChangeAt: a.lastChangeAt, headAt: a.headAt, worktreeReadable: true });
          w.worktree = dir;
          localDirs.push(dir);
        }
      }
    } else if (w.branch && !w.readOnly) {
      const argv = cfg.boxProbe[w.environment] || cfg.boxProbe["*"];
      if (argv && probeFailed.has(w.environment)) warnings.push(`skipped the box probe for ${w.slot}: ${w.environment} didn't answer.`);
      else if (argv && Date.now() - now > PROBE_BUDGET_MS) warnings.push(`skipped the box probe for ${w.slot}: probes used their time budget.`);
      else if (argv) {
        const dir = `${routerWorktreeRoot(w.environment)}/${w.branch}`;
        const p = probeBox(argv, dir, { lookbackMinutes: Math.max(240, Math.ceil((now - Date.parse(w.pickedAt || now)) / 60_000) + 5) });
        if (p.ok) {
          Object.assign(ev, { lastChangeAt: p.lastChangeAt, headAt: p.headAt, jobs: p.jobs, worktreeReadable: true });
          if (p.noDir) w.note = "its worktree doesn't exist on the box yet";
        } else {
          probeFailed.add(w.environment);
          warnings.push(`box probe for ${w.environment} failed (${p.error}): judged ${w.slot} by origin only.`);
        }
      }
    }
    w._ev = ev;
  }
  if (localDirs.length) {
    const jobs = localJobs(localDirs);
    for (const w of workers) if (w.worktree && jobs[w.worktree]?.length) w._ev.jobs = [...new Set(jobs[w.worktree])];
  }
  const judged = workers.map((w) => {
    const { _ev, legacy, ...rest } = w;
    const c = classifyWorker(w, _ev, { now, stallMinutes: cfg.stallMinutes, slowMinutes: cfg.slowMinutes });
    return {
      ...rest,
      ...c,
      ...(_ev.commitAt ? { lastCommitAt: new Date(_ev.commitAt).toISOString() } : {}),
      ...(_ev.lastChangeAt ? { lastChangeAt: new Date(_ev.lastChangeAt).toISOString() } : {}),
      evidence: [w.branch && repo ? "commits" : null, _ev.worktreeReadable ? (w.remote ? "box probe" : "worktree") : null].filter(Boolean),
      ...(legacy ? { recorded: false } : {}),
    };
  });

  // What landed: commits on the run's branches (origin) and on local worker branches since `since`.
  const localRefs = judged.filter((w) => !w.remote && w.branch).map((w) => `refs/heads/${w.branch}`);
  const allRefs = [...new Set([...refs, ...judged.filter((w) => w.branch).map((w) => `refs/remotes/origin/${w.branch}`), ...localRefs])];
  // Only commits made for the run count: anything already on its base (the Git Base commit) is excluded.
  const baseSha = /\*\*Git Base:\*\* `[^`@]+@([0-9a-f]{7,40})`/.exec(ledgerText(ledger))?.[1] || null;
  const base = baseSha && repo && gitOk(repo, ["cat-file", "-e", `${baseSha}^{commit}`]) ? baseSha : null;
  const landed = repo ? landedSince(repo, allRefs, sinceMs, { base }) : [];
  const lastLandedAt = repo ? lastLanded(repo, allRefs, base) : null;
  const eta = parseEta(ledgerText(ledger));
  const judgement = judgeRun({ workers: judged, landed, lastLandedAt, now, sinceMs, landStallMinutes: cfg.landStallMinutes, stallMinutes: cfg.stallMinutes, ...eta });
  const boxWorkers = judged.filter((w) => w.remote && !w.readOnly);
  if (boxWorkers.length && !Object.keys(cfg.boxProbe).length) warnings.push('No watchdog.boxProbe in config: box workers are judged by the commits they push. Set "watchdog": { "boxProbe": { "<box label>": ["<command that runs one shell command on that box>"] } } to see their file changes and live jobs.');

  return {
    ok: true,
    run: runId,
    ledgerStatus: readLedgerStatus(ledger),
    at: new Date(now).toISOString(),
    since: new Date(sinceMs).toISOString(),
    ...eta,
    ...judgement,
    landed,
    workers: judged,
    stalled: judged.filter((w) => w.state === "stalled").map((w) => w.slot),
    slow: judged.filter((w) => w.state === "slow").map((w) => w.slot),
    unverified: judged.filter((w) => w.state === "unverified").map((w) => w.slot),
    leadWatchdog: records.leadWatchdog ? { armed: true, ...records.leadWatchdog } : { armed: false },
    thresholds: { stallMinutes: cfg.stallMinutes, landStallMinutes: cfg.landStallMinutes, slowMinutes: cfg.slowMinutes },
    ...(warnings.length ? { warnings } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------
// Compact picks, auto-rendered Lead briefs, and unified batch/auto-router reporting
// ---------------------------------------------------------------------------------------------------

function compactPick(pick) {
  const { candidates: _c, eligibleBuckets: _e, usageBlocked: _u, depthDropped, ...rest } = pick;
  return {
    ...rest,
    ...(depthDropped ? { depthDropped } : {}),
  };
}

function dedupeUsageBlocked(picks) {
  const seen = new Map();
  for (const p of picks) {
    for (const b of p.usageBlocked || []) {
      const k = `${b.provider || ""}:${b.model || ""}`;
      if (!seen.has(k)) seen.set(k, b);
    }
  }
  return [...seen.values()];
}

function renderLeadBriefFile({ runId, stream, config, configPath, leadBucket }) {
  const tmplPath = path.join(REFERENCES_DIR, "lead-brief.md");
  let tmpl;
  try { tmpl = fs.readFileSync(tmplPath, "utf8"); } catch { return null; }
  const statePath = stream === "integrate" ? runLedgerPath(runId) : scopeLedger(runId, stream);
  const workerBriefPath = path.join(REFERENCES_DIR, "worker-brief.md");
  const maxLoops = config?.defaults?.maxWorkerLoops ?? 2;
  const maxParallel = waveCap(config, runId, stream);
  const worktreeParallel = config?.defaults?.worktreeForParallelEdits !== false;
  const streamLabel = stream && stream !== "integrate" ? stream : "the whole run";
  const vars = {
    STATE_PATH: statePath,
    SCRIPT_PATH: SCRIPT_PATH,
    CONFIG_PATH: configPath,
    WORKER_BRIEF_PATH: workerBriefPath,
    LEAD_BUCKET: leadBucket,
    WORKTREE_PARALLEL: String(worktreeParallel),
    MAX_LOOPS: String(maxLoops),
    MAX_PARALLEL: String(maxParallel),
    RUN_SCOPE_ARGS: `--run ${runId}${stream && stream !== "integrate" ? ` --stream ${stream}` : ""}`,
    STREAM: streamLabel,
  };
  const text = tmpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, key) => (Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : m));
  const outPath = path.join(RUNS_DIR, stream && stream !== "integrate" ? `${runId}.${stream}.lead-brief.md` : `${runId}.lead-brief.md`);
  try {
    ensureDir(RUNS_DIR);
    fs.writeFileSync(outPath, text, "utf8");
    return { path: outPath, text };
  } catch {
    return { path: null, text };
  }
}

function parseReportBatch(positionals, flags) {
  if (flags.batch !== undefined) {
    if (flags.batch === true) return { error: "--batch expects a JSON array string, file path, or '-' for stdin." };
    let raw = String(flags.batch);
    if (raw === "-") raw = fs.readFileSync(0, "utf8");
    else if (fs.existsSync(raw)) raw = fs.readFileSync(raw, "utf8");
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr) || !arr.length) return { error: "--batch must be a non-empty JSON array of report objects." };
      return arr.map((it) => ({
        slot: typeof it?.slot === "string" ? it.slot.trim() : null,
        model: typeof it?.model === "string" ? it.model.trim() : "",
        outcome: typeof it?.outcome === "string" ? it.outcome.trim().toLowerCase() : "",
        run: typeof it?.run === "string" ? it.run.trim() : null,
        stream: typeof it?.stream === "string" ? it.stream.trim() : null,
        reset: it?.reset,
        reason: typeof it?.reason === "string" ? it.reason : null,
        boxSlot: typeof it?.boxSlot === "string" ? it.boxSlot.trim() : null,
        boxOutcome: typeof it?.boxOutcome === "string" ? it.boxOutcome.trim().toLowerCase() : null,
        minCooldown: typeof it?.minCooldown === "string" ? it.minCooldown.trim() : null,
        noRouterDone: it?.noRouterDone === true,
      }));
    } catch (err) {
      return { error: `Invalid --batch JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (!positionals.length) return null;
  const items = [];
  for (const tok of positionals) {
    const eq = tok.indexOf("=");
    if (eq <= 0 || eq === tok.length - 1) {
      return { error: `Invalid report entry "${tok}". Use <slot>=<done|blocked|quota|unavailable>[@<provider:model>].` };
    }
    const slot = tok.slice(0, eq).trim();
    const rhs = tok.slice(eq + 1).trim();
    const at = rhs.indexOf("@");
    const outcome = (at > 0 ? rhs.slice(0, at) : rhs).trim().toLowerCase();
    const model = at > 0 ? rhs.slice(at + 1).trim() : "";
    items.push({ slot, outcome, model });
  }
  return items;
}

function resolveModelForSlot(runId, slot) {
  if (!slot) return null;
  const loaded = loadHealthLocked();
  if (loaded.ok) {
    for (const list of Object.values(loaded.health.activeWaves || {})) {
      const hit = (list || []).find((w) => w.id === slot);
      if (hit?.model) return hit.model;
    }
  }
  const rId = runId || findRunForSlot(RUNS_DIR, slot);
  if (rId) {
    const rec = readWorkerRecords(RUNS_DIR, rId);
    const hit = (rec.workers || []).find((w) => w.slot === slot);
    if (hit?.model) return hit.model;
  }
  return null;
}

function releaseRouterForReport(released, { outcome, boxSlot, boxOutcome, minCooldown, noRouterDone }) {
  const slotId = boxSlot || (released?.via === "t3-box-router" ? released.id : null);
  if (!slotId) return {};
  const mappedOutcome = boxOutcome || (outcome === "done" ? "ok" : "failed");
  if (noRouterDone) {
    return { next: `Release the router booking too: box-router done --slot ${slotId} --outcome ok|failed|unreachable` };
  }
  const script = routerScript(router(), SKILL_DIR);
  if (!script) {
    return { next: `Release the router booking too: box-router done --slot ${slotId} --outcome ${mappedOutcome}` };
  }
  const done = routerDone(script, slotId, { outcome: mappedOutcome, minCooldown });
  if (done?.ok === true) {
    return {
      routerReleased: {
        slot: slotId,
        outcome: mappedOutcome,
        released: done.released === true,
        ...(done.cooldownUntil ? { cooldownUntil: done.cooldownUntil } : {}),
      },
    };
  }
  return {
    routerReleaseError: done?.error || "box-router done failed",
    next: `Release the router booking too: box-router done --slot ${slotId} --outcome ${mappedOutcome}`,
  };
}

async function executeSingleReport(config, { model: rawModel, outcome: rawOutcome, slot, runId, stream, resetRaw, reason, boxSlot, boxOutcome, minCooldown, noRouterDone, configPath }) {
  let id = rawModel || (slot ? resolveModelForSlot(runId, slot) || "" : "");
  let outcome = rawOutcome || "";
  if (!id.includes(":") || !(OUTCOMES.includes(outcome) || outcome === "unavailable")) {
    return { ok: false, error: `Usage: swarm.mjs report --model <provider:model> --outcome ${OUTCOMES.join("|")}|unavailable [--run <runId>] [--stream <name>] [--slot <waveSlot>] [--reset <duration|ISO>] [--reason "..."]  OR  report <slot>=<outcome> ...` };
  }
  // A dispatch T3 refused because the provider doesn't offer the model is not a work outcome: say so once and
  // keep that model out of picks, instead of decaying its weight one "blocked" at a time.
  if (outcome === "blocked" && typeof reason === "string" && NOT_ADVERTISED_RE.test(reason)) outcome = "unavailable";
  const reset = parseReset(resetRaw);
  if (reset.error) return { ok: false, error: reset.error };
  const known = configuredEntries(config).some(({ entry }) => entryId(entry) === id);
  const provider = id.slice(0, id.indexOf(":"));
  const model = id.slice(id.indexOf(":") + 1);
  if (outcome === "quota") await prefetchUsage(config, { force: [provider], configPath });
  const quotaPlan = outcome === "quota" ? planQuotaCooldown(config, { provider, model, id, untilMs: reset.untilMs }) : null;

  if (outcome === "unavailable") {
    let directReleased = null;
    const res = await withHealth((health) => {
      const at = new Date().toISOString();
      const why = reason || "T3 refused the dispatch: the provider doesn't advertise this model";
      const until = new Date(Date.now() + UNAVAILABLE_HOURS * 3_600_000).toISOString();
      health.cooldowns[id] = { until, minutes: UNAVAILABLE_HOURS * 60, reason: `unavailable: ${why}`, setAt: at };
      const prev = health.unavailable[id];
      health.unavailable[id] = { at, reason: why, count: (prev?.count || 0) + 1, firstAt: prev?.firstAt || at };
      const released = releaseWave(health, { run: runId, stream, slot, model: id });
      if (!runId && !slot && boxSlot) directReleased = releaseDirectSlot(health, boxSlot);
      appendHistory(HISTORY_PATH, { at, model: id, outcome, ...(runId ? { run: runId } : {}), ...(stream ? { stream } : {}), ...(slot ? { slot } : {}), reason: why });
      const payload = {
        ok: true,
        model: id,
        outcome,
        cooldown: { key: id, until },
        ...(released ? { waveReleased: released } : {}),
        next: `Pick again: ${id} is skipped for ${UNAVAILABLE_HOURS} h. If the tier has nothing else, bump it (e.g. balanced -> heavy). Tell the Coordinator to remove ${id} from config (t3-swarm-setup); doctor lists it.`,
        ...(!known ? { warnings: [`${id} is not a configured lead or worker; recorded anyway.`] } : {}),
      };
      return { save: true, payload };
    });
    if (res.ok) {
      await markWorker(runId, slot, { reportedAt: new Date().toISOString(), outcome });
      const routerTarget = res.waveReleased || directReleased;
      const rInfo = releaseRouterForReport(routerTarget, { outcome, boxSlot, boxOutcome, minCooldown, noRouterDone });
      if (rInfo.routerReleased) res.routerReleased = rInfo.routerReleased;
      else if (routerTarget?.via === "t3-box-router" || boxSlot) res.release = `box-router done --slot ${boxSlot || routerTarget.id} --outcome failed`;
    }
    return res;
  }

  let directReleased = null;
  const res = await withHealth(async (health) => {
    const at = new Date().toISOString();
    const priorOutcome = health.outcomes[id] ? { ...health.outcomes[id] } : null;
    health.outcomes[id] = applyOutcome(health.outcomes[id], outcome, at);
    const released = releaseWave(health, { run: runId, stream, slot, model: id });
    if (!runId && !slot && boxSlot) directReleased = releaseDirectSlot(health, boxSlot);
    const payload = { ok: true, model: id, outcome, stats: health.outcomes[id] };
    const decay = decayFactor(health.outcomes[id]);
    if (decay.factor < 1) payload.outcomeDecay = decay;
    if (released) payload.waveReleased = released;
    if (!known) payload.warnings = [`${id} is not a configured lead or worker; recorded anyway.`];
    if (outcome === "quota") {
      // A probe only sees the limits its CLI lists. A second quota error on this model while the probe still
      // shows headroom means a limit it doesn't list: keep the reported reset instead of another short one.
      const prior = priorOutcome;
      if (quotaPlan.usage?.transient && prior?.lastOutcome === "quota" && prior.lastAt && Date.now() - Date.parse(prior.lastAt) < quotaSkipMs(config)) {
        quotaPlan.untilMs = reset.untilMs;
        quotaPlan.usage = { ...quotaPlan.usage, transient: false, note: `${quotaPlan.usage.source} shows quota left, but ${id} hit quota again within ${quotaSkipHours(config)} h, so it is a limit the probe doesn't list: kept the reported reset.` };
      }
      payload.quotaRecorded = recordQuota(config, health, id, { untilMs: quotaPlan.untilMs, reason: reason || "quota" });
      if (quotaPlan.usage) {
        payload.usage = quotaPlan.usage;
        for (const sibling of quotaPlan.siblings) recordQuota(config, health, sibling, { untilMs: quotaPlan.untilMs, reason: `${quotaPlan.usage.group} quota exhausted (${quotaPlan.usage.source})` });
      }
      const failover = await leadAutoFailover(config, health, { runId, stream, id });
      if (failover) payload.leadFailover = failover;
    }
    appendHistory(HISTORY_PATH, { at, model: id, outcome, ...(runId ? { run: runId } : {}), ...(stream ? { stream } : {}), ...(slot ? { slot } : {}), ...(reason ? { reason } : {}), ...(payload.quotaRecorded ? { resetAt: payload.quotaRecorded.resetAt } : {}) });
    return { save: true, payload: withHookWarnings(payload) };
  });
  if (res.ok) {
    await markWorker(runId, slot, { reportedAt: new Date().toISOString(), outcome });
    const rInfo = releaseRouterForReport(res.waveReleased || directReleased, { outcome, boxSlot, boxOutcome, minCooldown, noRouterDone });
    Object.assign(res, rInfo);
  }
  return res;
}

main().catch((err) => {
  out({ ok: false, error: err instanceof Error ? err.message : String(err) }, 1);
});
