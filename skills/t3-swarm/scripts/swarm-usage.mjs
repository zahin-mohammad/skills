/**
 * t3-swarm usage probes: read a provider's real remaining quota from its own CLI, so picks and quota
 * cooldowns follow the provider's numbers and reset times instead of an agent's guess. None runs a model turn.
 *
 *   antigravity  `agy -p /usage --output-format json`: quota groups (Gemini; Claude and GPT), each with a
 *                weekly and a 5-hour window.
 *   codex        `codex app-server`, JSON-RPC `account/rateLimits/read`: the account's limits (primary and
 *                secondary windows), plus any limit tied to one model.
 *   claudeAgent  `claude -p /usage --output-format json`: "Current session / week (all models) / week (<model>)"
 *                lines with % used and a local reset time.
 *
 * A snapshot is { ok, at, source, groups: [{ name, models, match, windows: [{ window, remaining, resetAt }] }] }.
 * `match` says which models a group covers: { all: true }, { names: [...] } or { contains: [...] } (normalized).
 * A model can sit in several groups (Claude: the all-models week and the Fable week); it is out of quota when
 * any of them is.
 *
 * Snapshots are cached in <swarm home>/usage.json for `ttlMs`, fetched before the health lock is taken, and
 * read synchronously inside it. Every failure (CLI missing, signed out, timeout, unexpected output) fails open:
 * no verdict, plus a warning. Providers without a probe (e.g. Cline) are never blocked by one.
 *
 * Off switch: T3_SWARM_USAGE_PROBES=off, or `"usageProbes": { "<provider>": false }` in config.json.
 * Binary overrides: T3_SWARM_AGY, T3_SWARM_CODEX, T3_SWARM_CLAUDE.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";

const EPOCH_RESET = Date.parse("1970-01-01T00:00:00Z");
const PROBE_TIMEOUT_MS = 30_000;

/** Lowercase alphanumerics only, so "Gemini 3.8 Flash" and "gemini-3.8-flash" compare equal. */
export const normalizeModel = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const windowName = (mins) => (!Number.isFinite(mins) ? "window" : mins >= 10080 ? "weekly" : mins >= 1440 ? `${Math.round(mins / 1440)}d` : `${Math.round(mins / 60)}h`);

// ---------------------------------------------------------------------------------------------------
// Parsers (pure; each throws on output it doesn't recognise)
// ---------------------------------------------------------------------------------------------------

/** `agy -p /usage --output-format json`. */
export function parseAgyUsage(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("agy /usage did not print JSON");
  }
  if (json?.status !== "SUCCESS") throw new Error(`agy /usage status ${json?.status ?? "missing"}`);
  const groups = json?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) throw new Error("agy /usage returned no quota groups");
  return {
    groups: groups.map((g) => {
      const models = String(g?.description || "").replace(/^.*?:\s*/, "").split(",").map((m) => m.trim()).filter(Boolean);
      return {
        name: String(g?.name || "unknown"),
        models,
        match: { names: models.map(normalizeModel) },
        windows: (Array.isArray(g?.buckets) ? g.buckets : []).map((b) => {
          const reset = Date.parse(b?.reset_time);
          return {
            window: String(b?.window || b?.id || "window"),
            remaining: Number.isFinite(Number(b?.remaining_fraction)) ? Number(b.remaining_fraction) : null,
            // 1970-01-01 means the window is untouched, so nothing is waiting to reset.
            resetAt: Number.isFinite(reset) && reset > EPOCH_RESET ? new Date(reset).toISOString() : null,
          };
        }),
      };
    }),
  };
}

/** The result of `account/rateLimits/read` from `codex app-server`. */
export function parseCodexRateLimits(result) {
  const byId = result?.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === "object" ? Object.values(result.rateLimitsByLimitId) : [];
  const limits = byId.length ? byId : result?.rateLimits ? [result.rateLimits] : [];
  if (!limits.length) throw new Error("codex returned no rate limits");
  const groups = limits.map((l) => {
    const slug = l?.normalModelSlug ? String(l.normalModelSlug) : null;
    const windows = ["primary", "secondary"]
      .map((k) => l?.[k])
      .filter((w) => w && Number.isFinite(Number(w.usedPercent)))
      .map((w) => ({
        window: windowName(Number(w.windowDurationMins)),
        remaining: Math.max(0, 1 - Number(w.usedPercent) / 100),
        resetAt: Number.isFinite(Number(w.resetsAt)) && Number(w.resetsAt) > 0 ? new Date(Number(w.resetsAt) * 1000).toISOString() : null,
      }));
    // Codex can stop the account without a full window ("ordinary usage not allowed", a spend control): treat
    // that as an exhausted window that lasts until the latest listed reset.
    const blocked = l?.spendControlReached === true || (!slug && result?.ordinaryUsageAllowed === false);
    if (blocked && !windows.some((w) => w.remaining === 0)) {
      const resets = windows.map((w) => w.resetAt).filter(Boolean).sort();
      windows.push({ window: l?.spendControlReached ? "spend control" : "account", remaining: 0, resetAt: resets.at(-1) ?? null });
    }
    return {
      name: l?.limitName || l?.limitId || "codex",
      models: slug ? [slug] : ["*"],
      match: slug ? { names: [normalizeModel(slug)] } : { all: true },
      windows,
    };
  });
  return { groups, ...(result?.ordinaryUsageAllowed === false ? { note: "codex reports ordinary usage is not allowed" } : {}) };
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// Offset (ms) of an IANA time zone from UTC at a given instant.
function tzOffsetMs(instant, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
      .formatToParts(new Date(instant))
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)])
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second) - instant;
}

/**
 * A Claude Code reset phrase ("Dec 1 at 4pm (America/Toronto)", "9:30pm (America/Toronto)") as an ISO time,
 * or null. Without a date it is the next such time; with one, this year's unless that is over a day past.
 */
export function parseClaudeReset(phrase, now = Date.now()) {
  const m = /^(?:([A-Za-z]{3})[a-z]*\.? (\d{1,2})(?:,? (\d{4}))?,? at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)\s*$/i.exec(String(phrase || "").trim());
  if (!m) return null;
  const [, mon, day, year, hh, mm, ampm, timeZone] = m;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    return null;
  }
  const hour = (Number(hh) % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
  const today = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date(now)).filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)])
  );
  const toInstant = (y, mo, d) => {
    const wall = Date.UTC(y, mo, d, hour, Number(mm || 0));
    let t = wall - tzOffsetMs(wall, timeZone);
    t = wall - tzOffsetMs(t, timeZone); // settle across a DST change
    return t;
  };
  let t;
  if (mon) {
    const mo = MONTHS[mon.toLowerCase()];
    if (mo === undefined) return null;
    const y = year ? Number(year) : today.year;
    t = toInstant(y, mo, Number(day));
    if (!year && t < now - 86_400_000) t = toInstant(y + 1, mo, Number(day));
  } else {
    t = toInstant(today.year, today.month - 1, today.day);
    if (t < now) t = toInstant(today.year, today.month - 1, today.day + 1);
  }
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** `claude -p /usage --output-format json`. */
export function parseClaudeUsage(text, now = Date.now()) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("claude /usage did not print JSON");
  }
  if (json?.is_error || typeof json?.result !== "string") throw new Error(`claude /usage failed: ${String(json?.result || json?.subtype || "no result").slice(0, 120)}`);
  const groups = [];
  for (const line of json.result.split("\n")) {
    const m = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets (.+))?\s*$/i.exec(line);
    if (!m) continue;
    const [, span, scope, used, reset] = m;
    const all = !scope || /^all models$/i.test(scope.trim());
    groups.push({
      name: `${span === "session" ? "Session" : "Week"} (${all ? "all models" : scope.trim()})`,
      models: all ? ["*"] : [scope.trim()],
      match: all ? { all: true } : { contains: [normalizeModel(scope)] },
      windows: [{ window: span.toLowerCase() === "session" ? "session" : "weekly", remaining: Math.max(0, 1 - Number(used) / 100), resetAt: reset ? parseClaudeReset(reset, now) : null }],
    });
  }
  if (!groups.length) throw new Error("claude /usage listed no limits (not on a subscription?)");
  return { groups };
}

// ---------------------------------------------------------------------------------------------------
// Runners
// ---------------------------------------------------------------------------------------------------

const lastLine = (s) => String(s || "").trim().split("\n").pop();

function runCli(bin, args, parse, env = process.env) {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd: os.tmpdir(), env, timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 << 20, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err && !stdout) {
        resolve({ ok: false, error: err.code === "ENOENT" ? `${bin} not found` : lastLine(stderr) || err.message });
        return;
      }
      try {
        resolve({ ok: true, ...parse(stdout) });
      } catch (e) {
        resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    });
  });
}

// `codex app-server` speaks JSON-RPC over stdio: initialize, then account/rateLimits/read, then stop it.
function runCodex(bin) {
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    let stderr = "";
    const child = spawn(bin, ["app-server"], { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "codex app-server timed out" }), PROBE_TIMEOUT_MS);
    child.on("error", (err) => finish({ ok: false, error: err.code === "ENOENT" ? `${bin} not found` : err.message }));
    child.on("close", () => finish({ ok: false, error: lastLine(stderr) || "codex app-server exited without rate limits" }));
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.id !== 2) continue;
        if (msg.error) return finish({ ok: false, error: `codex: ${msg.error.message || "rate limits unavailable"}` });
        try {
          return finish({ ok: true, ...parseCodexRateLimits(msg.result) });
        } catch (e) {
          return finish({ ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
    });
    child.stdin.write(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "t3-swarm", version: "1" } } },
        { jsonrpc: "2.0", method: "initialized" },
        { jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" },
      ].map((m) => JSON.stringify(m)).join("\n") + "\n"
    );
  });
}

// An Antigravity ACP harness injects file-token storage flags + an isolated GEMINI_HOME for its own daemon;
// strip those so standalone `agy` reads the user's normal signed-in CLI profile/keychain instead of prompting.
function agyProbeEnv(baseEnv = process.env) {
  if (!baseEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE && !baseEnv.AGY_ACP_FORCE_FILE_STORAGE) return baseEnv;
  const env = { ...baseEnv };
  delete env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  delete env.AGY_ACP_FORCE_FILE_STORAGE;
  delete env.GEMINI_HOME;
  return env;
}

const PROBES = {
  antigravity: {
    source: "agy /usage",
    run: () => runCli(process.env.T3_SWARM_AGY || "agy", ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"], parseAgyUsage, agyProbeEnv()),
  },
  codex: {
    source: "codex account/rateLimits/read",
    run: () => runCodex(process.env.T3_SWARM_CODEX || "codex"),
  },
  claudeAgent: {
    source: "claude /usage",
    // No saved session, MCP servers or hooks: /usage needs none of them.
    run: () => runCli(process.env.T3_SWARM_CLAUDE || "claude", ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--settings", '{"disableAllHooks":true}'], (out) => parseClaudeUsage(out)),
  },
};

export const probedProviders = () => Object.keys(PROBES);
export const probeSource = (provider) => PROBES[provider]?.source || provider;

export function probeEnabled(config, provider) {
  if (!PROBES[provider]) return false;
  if (String(process.env.T3_SWARM_USAGE_PROBES || "").toLowerCase() === "off") return false;
  return config?.usageProbes?.[provider] !== false;
}

// ---------------------------------------------------------------------------------------------------
// Cache and verdicts
// ---------------------------------------------------------------------------------------------------

function readCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    return c && typeof c === "object" && !Array.isArray(c) ? c : {};
  } catch {
    return {};
  }
}

function writeCache(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // A cache we can't write only costs a fresh probe next time.
  }
}

function hasExpiredExhaustedWindow(snapshot, minRemaining = 0.02, now = Date.now()) {
  if (!snapshot?.ok || !Array.isArray(snapshot.groups)) return false;
  for (const g of snapshot.groups) {
    for (const w of g?.windows || []) {
      if (w.remaining !== null && w.remaining <= minRemaining && w.resetAt && Date.parse(w.resetAt) <= now) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Probe several providers at once (cached when younger than ttlMs, unless listed in `force`).
 * When staleTtlMs > ttlMs and a cached ok snapshot is between ttlMs and staleTtlMs old (with no
 * exhausted window whose reset time has already passed), returns it immediately with `stale: true`
 * and passes those provider names to `onStale(staleProviders)` for a background refresh.
 * Returns { [provider]: snapshot }. Failures are cached too, so a signed-out CLI isn't re-run on every pick.
 */
export async function readUsage(providers, { cacheFile, ttlMs, staleTtlMs = 0, minRemaining = 0.02, force = [], onStale = null }) {
  const cache = readCache(cacheFile);
  const out = {};
  const fresh = {};
  const staleProviders = [];
  const now = Date.now();
  await Promise.all(
    providers.map(async (provider) => {
      const prior = cache[provider];
      const age = prior?.at ? now - Date.parse(prior.at) : Infinity;
      if (!force.includes(provider) && age < ttlMs) {
        out[provider] = { ...prior, cached: true };
        return;
      }
      if (!force.includes(provider) && staleTtlMs > ttlMs && prior?.ok && age < staleTtlMs && !hasExpiredExhaustedWindow(prior, minRemaining, now)) {
        out[provider] = { ...prior, cached: true, stale: true };
        staleProviders.push(provider);
        return;
      }
      const res = await PROBES[provider].run();
      fresh[provider] = { ...res, source: PROBES[provider].source, at: new Date().toISOString() };
      out[provider] = { ...fresh[provider], cached: false };
    })
  );
  if (Object.keys(fresh).length) writeCache(cacheFile, { ...readCache(cacheFile), ...fresh });
  if (staleProviders.length && typeof onStale === "function") {
    try { onStale(staleProviders); } catch {}
  }
  return out;
}

function groupCovers(group, model) {
  const want = normalizeModel(model);
  const m = group?.match || {};
  if (m.all) return true;
  if (Array.isArray(m.names) && m.names.includes(want)) return true;
  return Array.isArray(m.contains) && m.contains.some((c) => c && want.includes(c));
}

/** Every quota group in a snapshot that covers a model (empty when none does, or the probe failed). */
export function groupsFor(snapshot, model) {
  if (!snapshot?.ok || !Array.isArray(snapshot.groups)) return [];
  return snapshot.groups.filter((g) => groupCovers(g, model));
}

/** A group's windows that are at or below minRemaining and haven't reset yet. */
export function exhaustedWindows(group, minRemaining, now = Date.now()) {
  // A window whose reset has passed has refreshed, even if the cached snapshot still says 0%.
  return (group?.windows || []).filter((w) => w.remaining !== null && w.remaining <= minRemaining && !(w.resetAt && Date.parse(w.resetAt) <= now));
}

/**
 * Whether a model is out of quota: { group, groups, exhausted: [...windows with their group], resetAt } when any
 * window of any group covering it is at or below minRemaining (resetAt is when the last of them refreshes,
 * null if unknown), else null.
 */
export function exhaustion(snapshot, model, minRemaining, now = Date.now()) {
  const exhausted = [];
  for (const g of groupsFor(snapshot, model)) for (const w of exhaustedWindows(g, minRemaining, now)) exhausted.push({ ...w, group: g.name });
  if (!exhausted.length) return null;
  const groups = [...new Set(exhausted.map((w) => w.group))];
  const resets = exhausted.map((w) => w.resetAt);
  return { group: groups.join(" + "), groups, exhausted, resetAt: resets.includes(null) ? null : resets.sort().at(-1) };
}

/** A short summary for doctor. */
export function summarize(snapshot) {
  if (!snapshot) return null;
  const ageMinutes = snapshot.at ? Math.round((Date.now() - Date.parse(snapshot.at)) / 60_000) : null;
  if (!snapshot.ok) return { ok: false, source: snapshot.source, at: snapshot.at, ageMinutes, error: snapshot.error };
  return {
    ok: true,
    source: snapshot.source,
    at: snapshot.at,
    ageMinutes,
    ...(snapshot.note ? { note: snapshot.note } : {}),
    groups: snapshot.groups.map((g) => ({
      name: g.name,
      models: g.models,
      windows: g.windows.map((w) => ({ window: w.window, remainingPct: w.remaining === null ? null : Math.round(w.remaining * 1000) / 10, resetAt: w.resetAt })),
    })),
  };
}
