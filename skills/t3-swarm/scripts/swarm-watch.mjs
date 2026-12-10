/**
 * t3-swarm watchdog: who is working, what landed, and which worker has gone quiet.
 *
 * T3 wakes a Lead only when a worker returns, so a worker that hangs or dies quietly is noticed only when
 * something looks. `swarm.mjs watchdog` is that look, run by the Lead's own self-wake and by the Coordinator's
 * status tick. It judges progress by output (commits on the run's branches, file changes in a worker's
 * worktree, live processes there), never by the ledger, which changes only when a worker returns.
 *
 * Dispatch records live in runs/<runId>.workers.json (archived with the ledger by `finish`):
 *   { workers: [{ slot, model, tier, environment, remote, via, readOnly, pickedAt, branch, thread, taskId,
 *                 worktree, dispatchedAt, reportedAt, outcome }],
 *     leadWatchdog: { scheduledTaskId, everyMs, armedAt } | null }
 * Picks add a record, `dispatched` fills in the thread and branch, `report` closes it. Runs that predate the
 * file fall back to health.activeWaves and the ledger's Tasks rows.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { withLockSync } from "./swarm-lock.mjs";

export const DEFAULT_STALL_MINUTES = 20;
export const DEFAULT_LAND_STALL_MINUTES = 45;
export const DEFAULT_SLOW_MINUTES = 45;
export const DEFAULT_SINCE_MINUTES = 30;
export const DEFAULT_WATCHDOG_EVERY_MS = 15 * 60_000;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish", "login", "sshd", "tmux", "screen", "sudo"]);

// ---------------------------------------------------------------------------------------------------
// Dispatch records
// ---------------------------------------------------------------------------------------------------
export const workersFile = (runsDir, runId) => path.join(runsDir, `${runId}.workers.json`);

export function readWorkerRecords(runsDir, runId) {
  try {
    const j = JSON.parse(fs.readFileSync(workersFile(runsDir, runId), "utf8"));
    return { workers: Array.isArray(j?.workers) ? j.workers : [], leadWatchdog: j?.leadWatchdog || null };
  } catch {
    return { workers: [], leadWatchdog: null };
  }
}

/** Read-modify-write the run's records under a lock. fn(records) mutates; returns fn's value. */
export function updateWorkerRecords(runsDir, runId, fn) {
  const file = workersFile(runsDir, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLockSync(`${file}.lock`, () => {
    const rec = readWorkerRecords(runsDir, runId);
    const value = fn(rec);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
    fs.renameSync(tmp, file);
    return value;
  }, { timeoutMs: 10_000 });
}

/** The run a slot was picked in, by searching every run's records (a Lead may report with --slot only). */
export function findRunForSlot(runsDir, slot) {
  let files = [];
  try { files = fs.readdirSync(runsDir).filter((f) => f.endsWith(".workers.json")); } catch { return null; }
  for (const f of files) {
    const runId = f.slice(0, -".workers.json".length);
    if (readWorkerRecords(runsDir, runId).workers.some((w) => w.slot === slot)) return runId;
  }
  return null;
}

/** The branch t3-box-router hands a remote worker of this run (engine.mjs runWorkerBranch). */
export const routerWorkerBranch = (runId, slot) => `swarm/${runId}--w-${String(slot).slice(0, 12)}`;

// Tasks rows carry `slot:<id>`, and the Lead fills `branch@sha` and (newer rows) `thread:<id>`.
export function ledgerRowsBySlot(text) {
  const rows = new Map();
  for (const line of String(text || "").split("\n")) {
    const slot = /\bslot:([A-Za-z0-9_-]+)/.exec(line)?.[1];
    if (!slot) continue;
    const done = /^\s*-\s*\[x\]/i.test(line);
    const branch = /`?([A-Za-z0-9._/-]+)@[0-9a-f]{7,40}`?/.exec(line)?.[1] || null;
    const thread = /\bthread:([^\s|`]+)/.exec(line)?.[1] || null;
    rows.set(slot, { done, branch: branch && !/^branch$/.test(branch) ? branch : null, thread: thread && thread !== "<childThreadId>" ? thread : null });
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------------
// Evidence: git, local worktrees, box probes
// ---------------------------------------------------------------------------------------------------
function run(cmd, args, opts = {}) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 16 * 1024 * 1024, ...opts }).trim() };
  } catch (err) {
    return { ok: false, error: String(err.stderr || err.message || err).trim().split("\n")[0].slice(0, 300) };
  }
}
const git = (repo, args, opts) => run("git", ["-C", repo, ...args], opts);

export function gitRoot(dir) {
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  return r.ok ? r.out : null;
}

/** Fetch the run's branches (and any recorded worker branches) from origin. Fails soft. */
export function fetchRun(repo, runId, branches = []) {
  const specs = [`+refs/heads/swarm/${runId}*:refs/remotes/origin/swarm/${runId}*`];
  for (const b of new Set(branches)) if (b && !b.startsWith(`swarm/${runId}`)) specs.push(`+refs/heads/${b}:refs/remotes/origin/${b}`);
  const r = git(repo, ["fetch", "--quiet", "--no-tags", "origin", ...specs]);
  if (r.ok) return { ok: true };
  // One missing branch fails the whole fetch: retry with the run's branches alone.
  const again = specs.length > 1 ? git(repo, ["fetch", "--quiet", "--no-tags", "origin", specs[0]]) : r;
  return again.ok ? { ok: true, warning: `fetch of worker branches failed: ${r.error}` } : { ok: false, error: again.error };
}

/** Tip commit time (ms) of each ref that exists: { ref: ms }. */
export function refTimes(repo, refs) {
  const res = {};
  for (const ref of refs) {
    const r = git(repo, ["log", "-1", "--format=%ct", ref, "--"]);
    if (r.ok && r.out) res[ref] = Number(r.out) * 1000;
  }
  return res;
}

/** Newest commit time (ms) on these refs that isn't on the run's base, or null. */
export function lastLanded(repo, refs, base = null) {
  let best = null;
  for (const ref of refs) {
    const r = git(repo, ["log", "-1", "--format=%ct", ref, ...(base ? ["--not", base] : []), "--"]);
    if (r.ok && r.out) best = Math.max(best ?? 0, Number(r.out) * 1000);
  }
  return best;
}

/** Origin refs of this run: refs/remotes/origin/swarm/<runId>*. */
export function runRefs(repo, runId) {
  const r = git(repo, ["for-each-ref", "--format=%(refname)", `refs/remotes/origin/swarm/${runId}*`]);
  return r.ok && r.out ? r.out.split("\n").filter(Boolean) : [];
}

/** Commits on these refs newer than sinceMs, newest first, deduped: [{ sha, at, subject, branch }]. */
export function landedSince(repo, refs, sinceMs, { base = null, limit = 40 } = {}) {
  const seen = new Map();
  const not = base ? ["--not", base] : [];
  for (const ref of refs) {
    const r = git(repo, ["log", `--since=@${Math.floor(sinceMs / 1000)}`, "-n", "25", "--format=%H%x09%ct%x09%s", ref, ...not, "--"]);
    if (!r.ok || !r.out) continue;
    for (const line of r.out.split("\n")) {
      const [sha, ct, ...subj] = line.split("\t");
      if (!sha || seen.has(sha)) continue;
      const at = Number(ct) * 1000;
      if (at < sinceMs) continue;
      seen.set(sha, { sha: sha.slice(0, 10), at: new Date(at).toISOString(), subject: subj.join("\t").slice(0, 100), branch: ref.replace(/^refs\/remotes\/origin\//, "").replace(/^refs\/heads\//, "") });
    }
  }
  return [...seen.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}

/** Local worktrees by branch: { branch: path }. */
export function localWorktrees(repo) {
  const r = git(repo, ["worktree", "list", "--porcelain"]);
  const map = {};
  if (!r.ok) return map;
  let wt = null;
  for (const line of r.out.split("\n")) {
    if (line.startsWith("worktree ")) wt = line.slice(9);
    else if (line.startsWith("branch ") && wt) map[line.slice(7).replace(/^refs\/heads\//, "")] = wt;
  }
  return map;
}

/** Last change in a local worktree: newest mtime of its changed files and its HEAD commit time. */
export function worktreeActivity(dir) {
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: "no such worktree" };
  const st = git(dir, ["status", "--porcelain", "--untracked-files=all"]);
  if (!st.ok) return { ok: false, error: st.error };
  let newest = 0;
  const files = st.out ? st.out.split("\n").slice(0, 400) : [];
  for (const line of files) {
    const rel = line.slice(3).split(" -> ").pop();
    try { newest = Math.max(newest, fs.statSync(path.join(dir, rel)).mtimeMs); } catch {}
  }
  const head = git(dir, ["log", "-1", "--format=%ct"]);
  return { ok: true, lastChangeAt: newest || null, headAt: head.ok && head.out ? Number(head.out) * 1000 : null, dirtyFiles: files.length };
}

/** Processes (not shells) whose working directory is inside one of these dirs: { dir: [comm...] }. */
export function localJobs(dirs, { runner = run } = {}) {
  const res = Object.fromEntries(dirs.map((d) => [d, []]));
  if (!dirs.length) return res;
  const r = runner("lsof", ["-n", "-P", "-d", "cwd", "-Fpcn"], { timeout: 15_000 });
  if (!r.ok && !r.out) return res;
  let comm = null;
  for (const line of String(r.out || "").split("\n")) {
    if (line.startsWith("p")) comm = null;
    else if (line.startsWith("c")) comm = line.slice(1);
    else if (line.startsWith("n") && comm && !SHELLS.has(comm)) {
      const cwd = line.slice(1);
      for (const d of dirs) if (cwd === d || cwd.startsWith(`${d}/`)) res[d].push(comm);
    }
  }
  return res;
}

/**
 * The shell command a box probe runs on the box: prints `HEAD <epoch>`, `MTIME <epoch>` (newest file change in
 * the worktree within `lookbackMinutes`) and one `JOB <name>` per non-shell process whose cwd is inside it.
 * Linux (GNU find, /proc); a box without them prints nothing for that line, which reads as unknown.
 */
export function boxProbeScript(dir, lookbackMinutes = 240) {
  const d = dir.startsWith("~/") ? `$HOME/${dir.slice(2)}` : dir;
  const q = d.replace(/["\\`]/g, "");
  return [
    `d="${q}"`,
    `if [ ! -d "$d" ]; then echo NODIR; exit 0; fi`,
    `echo "HEAD $(git -C "$d" log -1 --format=%ct 2>/dev/null)"`,
    `m=$(find "$d" \\( -name .git -o -name node_modules \\) -prune -o -type f -mmin -${Math.max(1, Math.floor(lookbackMinutes))} -printf '%T@\\n' 2>/dev/null | sort -n | tail -1)`,
    `echo "MTIME \${m%.*}"`,
    `for p in /proc/[0-9]*; do c=$(readlink "$p/cwd" 2>/dev/null) || continue; case "$c" in "$d"|"$d"/*) n=$(cat "$p/comm" 2>/dev/null); case "$n" in ${[...SHELLS].join("|")}) ;; *) echo "JOB $n";; esac;; esac; done`,
  ].join("\n");
}

export function parseBoxProbe(text) {
  const lines = String(text || "").split("\n").map((l) => l.trim());
  if (lines.includes("NODIR")) return { ok: true, noDir: true, jobs: [] };
  const num = (tag) => {
    const v = lines.find((l) => l.startsWith(`${tag} `))?.slice(tag.length + 1).trim();
    return v && /^\d+$/.test(v) ? Number(v) * 1000 : null;
  };
  const sawHead = lines.some((l) => l.startsWith("HEAD"));
  if (!sawHead) return { ok: false, error: "probe printed no HEAD line" };
  return { ok: true, headAt: num("HEAD"), lastChangeAt: num("MTIME"), jobs: [...new Set(lines.filter((l) => l.startsWith("JOB ")).map((l) => l.slice(4)))] };
}

/**
 * Run the configured box probe: argv prefix (e.g. a wrapper that runs one shell command on the box over ssh)
 * plus the probe script as its last argument. Fails open with { ok: false }.
 */
export function probeBox(argv, dir, { lookbackMinutes, runner = run, timeoutMs = 30_000 } = {}) {
  if (!Array.isArray(argv) || !argv.length || typeof argv[0] !== "string") return { ok: false, error: "no probe configured" };
  const r = runner(argv[0], [...argv.slice(1), boxProbeScript(dir, lookbackMinutes)], { timeout: timeoutMs });
  if (!r.ok) return { ok: false, error: r.error };
  return parseBoxProbe(r.out);
}

// ---------------------------------------------------------------------------------------------------
// Judgement (pure)
// ---------------------------------------------------------------------------------------------------
const mins = (ms) => Math.max(0, Math.round(ms / 60_000));

/**
 * One worker's state from its evidence.
 *   active     a live job, or a commit / file change within stallMinutes
 *   slow       an edit worker with a live job but no commit for slowMinutes (long test or balance runs must
 *              still commit WIP; file writes don't count, since those runs write files all the time)
 *   stalled    quiet for stallMinutes with a readable worktree (local or box probe) and no live job
 *   unverified quiet for stallMinutes, but only origin is readable: read its thread's activity to decide
 */
export function classifyWorker(w, ev, { now = Date.now(), stallMinutes = DEFAULT_STALL_MINUTES, slowMinutes = DEFAULT_SLOW_MINUTES } = {}) {
  const startedAt = Date.parse(w.dispatchedAt || w.pickedAt || "") || now;
  const times = [startedAt, ev.commitAt, ev.lastChangeAt, ev.headAt].filter((x) => Number.isFinite(x));
  const lastProgressAt = Math.max(...times);
  const quietMinutes = mins(now - lastProgressAt);
  const commitQuiet = mins(now - Math.max(...[startedAt, ev.commitAt, ev.headAt].filter((x) => Number.isFinite(x))));
  const jobs = ev.jobs || [];
  let state;
  if (jobs.length) state = !w.readOnly && commitQuiet >= slowMinutes ? "slow" : "active";
  else if (quietMinutes < stallMinutes) state = "active";
  else if (ev.worktreeReadable) state = "stalled";
  else state = "unverified";
  return { state, quietMinutes, ...(state === "slow" ? { noCommitMinutes: commitQuiet } : {}), lastProgressAt: new Date(lastProgressAt).toISOString(), ...(jobs.length ? { jobs } : {}) };
}

/** The Lead's `- **ETA:** <when> | **Critical path:** <chain>` ledger line; placeholders read as absent. */
export function parseEta(text) {
  const val = (label) => {
    const v = new RegExp(`\\*\\*${label}:\\*\\*\\s*([^|\\n]+)`, "i").exec(String(text || ""))?.[1].trim().replace(/^`|`$/g, "");
    // Template placeholders are one parenthetical ("(Lead: ...)"); "(updated 05:30Z) on main by 06:05Z" is real.
    return v && !/^\([^)]*\)$/.test(v) && !/^\(Lead\b/i.test(v) ? v : null;
  };
  const eta = val("ETA");
  const criticalPath = val("Critical path");
  return { ...(eta ? { eta } : {}), ...(criticalPath ? { criticalPath } : {}) };
}

/**
 * The Coordinator's quiet tick: post only when the ETA or critical path moved, a worker is slow or stalled,
 * or the run finished. `last` is the previous tick's saved state (null on the first tick, which posts).
 */
export function tickDecision(res, last) {
  const state = { eta: res.eta || null, criticalPath: res.criticalPath || null, slow: res.slow || [], stalled: [...(res.stalled || []), ...(res.unverifiedLong || [])], at: res.at || new Date().toISOString() };
  const reasons = [];
  if (["COMPLETE", "ESCALATE", "ARCHIVED"].includes(res.ledgerStatus) || res.verdict === "FINISHED") reasons.push("finished");
  if (!last) reasons.push("first tick");
  else if (state.eta !== last.eta || state.criticalPath !== last.criticalPath) reasons.push("ETA moved");
  if (state.slow.length) reasons.push("slow");
  if (res.verdict === "STALLED") reasons.push("stalled");
  const repeat = last ? state.stalled.filter((s) => (last.stalled || []).includes(s)).concat(state.slow.filter((s) => (last.slow || []).includes(s))) : [];
  return { post: reasons.length > 0, postReasons: reasons, ...(repeat.length ? { repeat } : {}), state };
}

/**
 * The run's verdict and the lines a check-in posts.
 *   PROGRESS  something landed since `since` and nothing is stalled
 *   WORKING   nothing landed since `since`, but a worker is active (live job or recent change)
 *   IDLE      no worker in flight and the run's branches moved within landStallMinutes (the Lead is integrating)
 *   STALLED   a worker is stalled, or nothing landed for landStallMinutes and nothing is provably active
 */
export function judgeRun({ workers, landed, lastLandedAt, now = Date.now(), sinceMs, landStallMinutes = DEFAULT_LAND_STALL_MINUTES, stallMinutes = DEFAULT_STALL_MINUTES, eta = null, criticalPath = null }) {
  const by = (s) => workers.filter((w) => w.state === s);
  const active = by("active");
  const slow = by("slow");
  const stalled = by("stalled");
  const unverified = by("unverified");
  const sinceLanding = lastLandedAt ? mins(now - lastLandedAt) : null;
  const landQuiet = sinceLanding === null || sinceLanding >= landStallMinutes;
  // One dead worker hides behind others' commits, so an unverified worker quiet this long stalls the run too.
  const longQuiet = unverified.filter((w) => w.quietMinutes >= landStallMinutes);
  let verdict;
  if (stalled.length || longQuiet.length) verdict = "STALLED";
  else if (slow.length) verdict = "SLOW";
  else if (landed.length) verdict = "PROGRESS";
  else if (active.length) verdict = "WORKING";
  else if (landQuiet) verdict = "STALLED";
  else verdict = workers.length ? "WORKING" : "IDLE";

  const sinceMin = mins(now - sinceMs);
  const name = (w) => `${w.slot} (${w.model}${w.environment && w.environment !== "local" ? ` on ${w.environment}` : ""})`;
  const update = [];
  const clip = (x) => (x.length > 300 ? `${x.slice(0, 297)}...` : x);
  if (eta || criticalPath) update.push(`ETA ${clip(eta || "?")}${criticalPath ? `; critical path: ${clip(criticalPath)}` : ""}.`);
  if (landed.length) {
    const branches = [...new Set(landed.map((c) => c.branch))];
    update.push(`Landed in the last ${sinceMin} min: ${landed.length} commit(s) on ${branches.length} branch(es): ${[...new Set(landed.map((c) => c.subject))].slice(0, 4).map((x) => `"${x}"`).join(", ")}${new Set(landed.map((c) => c.subject)).size > 4 ? ", ..." : ""}.`);
  } else {
    update.push(`Nothing landed in the last ${sinceMin} min${sinceLanding !== null ? ` (last commit ${sinceLanding} min ago)` : ""}.`);
  }
  if (active.length) update.push(`Working: ${active.map((w) => `${name(w)}${w.jobs?.length ? ` running ${w.jobs.slice(0, 3).join(", ")}` : `, last change ${w.quietMinutes} min ago`}`).join("; ")}.`);
  if (slow.length) update.push(`SLOW: ${slow.map((w) => `${name(w)} no commit for ${w.noCommitMinutes ?? w.quietMinutes} min${w.jobs?.length ? ` while running ${w.jobs.slice(0, 3).join(", ")}` : ""}`).join("; ")}.`);
  if (stalled.length) update.push(`STALLED: ${stalled.map((w) => `${name(w)} quiet ${w.quietMinutes} min, no live job`).join("; ")}.`);
  if (unverified.length) update.push(`Unverified (no commit or readable change for ${stallMinutes}+ min): ${unverified.map((w) => `${name(w)} ${w.quietMinutes} min`).join("; ")}.`);
  if (!workers.length) update.push("No worker in flight.");
  if (longQuiet.length) update.push(`STALLED: ${longQuiet.map((w) => `${name(w)} quiet ${w.quietMinutes} min with nothing readable`).join("; ")}.`);
  else if (verdict === "STALLED" && !stalled.length) update.push(`STALLED: nothing landed for ${sinceLanding ?? "?"}+ min and nothing is provably running.`);

  const suspects = [...stalled, ...unverified];
  // Prod only about workers: with none in flight, a quiet run may be the Lead running a long gate itself, so
  // the caller checks the Lead's own activity instead (leadCheck).
  const prod = verdict === "STALLED" && suspects.length
    ? `Watchdog: ${suspects.map((w) => `worker ${name(w)}${w.thread ? ` [thread ${w.thread}]` : ""} has been quiet ${w.quietMinutes} min`).join("; ")}. Read each quiet worker's thread (t3_thread_read, view "activity", limit 5). No tool call in ${stallMinutes} min means it is stuck: task_cancel it, salvage its branch (it pushes WIP), report it blocked with --slot, and re-dispatch a finishing pass. Then fill any free wave slot. Reply here in one line with what you did.`
    : null;
  const leadCheck = verdict === "STALLED" && !suspects.length;
  // Slow workers are alive: steer them to commit (or split the task), never cancel them.
  const slowProd = slow.length
    ? `Watchdog: ${slow.map((w) => `worker ${name(w)}${w.thread ? ` [thread ${w.thread}]` : ""} has made no commit for ${w.noCommitMinutes ?? w.quietMinutes} min`).join("; ")}. t3_thread_send each one (mode "auto"): commit and push WIP now, run long jobs in chunks of 25 min or less, and return BLOCKED with what is left if past its time budget. If it is on the critical path, consider splitting it. Update the ledger's ETA line.`
    : null;
  return { verdict, update, ...(prod ? { prod } : {}), ...(slowProd ? { slowProd } : {}), ...(leadCheck ? { leadCheck: true } : {}), counts: { active: active.length, slow: slow.length, stalled: stalled.length, unverified: unverified.length, landed: landed.length }, ...(sinceLanding !== null ? { minutesSinceLastLanding: sinceLanding } : {}), ...(longQuiet.length ? { unverifiedLong: longQuiet.map((w) => w.slot) } : {}) };
}

/** The prompt of the Lead's own 15-minute self-wake (bound to the Lead's thread). */
export function buildWatchdogPrompt({ runId, scriptPath, configPath = null }) {
  const cfg = configPath ? ` --config "${configPath}"` : "";
  return [
    `Lead watchdog tick for t3-swarm run \`${runId}\` (you are this run's Lead; [SWARM ROLE: LEAD]).`,
    `1. Run \`node "${scriptPath}" watchdog --run ${runId}${cfg}\`.`,
    "2. For each worker under `stalled` or `unverified`: `t3_thread_read` its thread (`view: \"activity\"`, `limit: 5`). No tool call in the last 20 min means it is stuck: `task_cancel` it, salvage its branch (`git fetch origin`; it pushes WIP), `report --outcome blocked --slot <slot>`, and re-dispatch a finishing pass from its last commit. Never read a thread whose worker already returned.",
    "3. For each worker under `slow` (a live job but no commit for 45+ min), do what `slowProd` says. Never cancel a slow worker.",
    "4. Read the ledger. Reconcile returned workers, refill free slots with ready tasks (critical path first), update the `**ETA:**` line, and act on any goal criterion you can move forward while others run.",
    "5. Continue from the next unmet criterion if the run is idle and has an available next step. Finish only after verifying the Completion Checklist and running `goal-check` as your brief says. If waiting on active workers, end silently without a `STATUS:` line.",
  ].join("\n");
}
