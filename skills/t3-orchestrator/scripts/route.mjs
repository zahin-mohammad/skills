import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { decide } from './policy.mjs';
import { usage } from './usage.mjs';

const home = process.env.T3_SWARM_HOME || path.join(os.homedir(), '.t3', 'swarm');
const dir = path.join(home, 'decisions');
const thread = process.env.T3CODE_THREAD_ID;
const owner = thread ? createHash('sha256').update(thread).digest('hex') : null;
const number = (value, fallback) => value === undefined ? fallback : Number(value);
const bool = { type: 'boolean' }, str = { type: 'string' };

function cap() {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    return config.defaults?.maxParallelWorkers ?? 4;
  } catch { return 4; }
}

// The box router's advice on where helpers should run, or null when no box is set up. It books nothing.
function placement() {
  const boxes = process.env.T3_BOXES_HOME || path.join(os.homedir(), '.t3', 'boxes');
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(boxes, 'config.json'), 'utf8')); } catch { return null; }
  if (!Object.keys(config?.machines ?? {}).length) return null;
  const sibling = fileURLToPath(new URL('../../t3-box-router/scripts/box-router.mjs', import.meta.url));
  const script = [config.scriptPath, sibling].find(file => typeof file === 'string' && path.isAbsolute(file) && fs.existsSync(file));
  if (!script) return null;
  try {
    const { recommend, ready, machine, candidate, blockers, higherTierSkipped, needsObservation, next } = JSON.parse(execFileSync(
      process.execPath, [script, 'advise'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] }));
    return { recommend, ready, machine: (candidate ?? machine)?.label, blockers, higherTierSkipped, needsObservation, next };
  } catch {
    return { recommend: 'unknown', next: 'Run box-router advise before the first helper goes out.' };
  }
}

async function main() {
  const { positionals, values: v } = parseArgs({ allowPositionals: true, options: {
    ready: str, capacity: str, size: str, budget: str, retries: str,
    risk: bool, offload: bool, integration: bool, unattended: bool, coupled: bool,
    'single-bucket': bool, solo: bool, delegated: bool,
  } });
  const [cmd, id, outcome] = positionals;
  if (!['plan', 'start', 'check', 'finish', 'refresh'].includes(cmd) ||
      positionals.length !== (cmd === 'finish' ? 3 : ['check', 'refresh'].includes(cmd) ? 2 : 1)) {
    throw new Error('Use plan | start | check <id> | finish <id> verified|blocked|cancelled | refresh <id>');
  }
  if (cmd === 'finish' && !['verified', 'blocked', 'cancelled'].includes(outcome)) {
    throw new Error('Invalid outcome');
  }
  const now = Date.now();
  const workId = id ?? randomBytes(8).toString('hex');
  if (!/^[a-f0-9]{16}$/.test(workId)) throw new Error('Invalid decision ID');
  const file = path.join(dir, workId + '.json');
  const original = id ? fs.readFileSync(file, 'utf8') : null;
  const state = id ? JSON.parse(original) :
    { id: workId, owner, startMs: now, routes: [], retries: 0 };
  if (state.owner !== owner) throw new Error('This decision belongs to another thread');
  if (cmd === 'refresh' && !state.outcome) throw new Error('Only closed decisions can be refreshed');
  if (state.outcome && cmd !== 'refresh') throw new Error('Decision already closed');
  const retries = number(v.retries, state.retries);
  if (!Number.isSafeInteger(retries) || retries < state.retries) throw new Error('Expected cumulative retry count');
  if (cmd === 'refresh' && v.retries !== undefined) throw new Error('Cannot change retries on refresh');
  state.retries = retries;
  let where = null;
  if (id) {
    const end = state.endMs ?? now;
    const snapshot = await usage(state.startMs, end);
    if (!state.usage || (snapshot.tokens ?? -1) >= (state.usage.tokens ?? -1)) state.usage = snapshot;
    state.elapsedMs = end - state.startMs;
  }
  if (cmd === 'finish') {
    state.endMs = now;
    state.outcome = outcome;
    state.accepted = outcome === 'verified';
  } else if (cmd !== 'refresh') {
    const limit = cap();
    const capacity = number(v.capacity, limit);
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new Error('Invalid capacity');
    state.solo ||= Boolean(v.solo || v.delegated);
    const route = decide({
      ...v, solo: state.solo, ready: number(v.ready, 1), capacity: Math.min(capacity, limit),
      singleBucket: v['single-bucket'], budget: number(v.budget, state.tokenBudget),
      spent: state.usage?.tokens ?? 0,
    });
    if (cmd === 'plan') return route;
    state.tokenBudget = route.tokenBudget;
    if (route.workers) where = placement();
    state.routes.push({ at: now, ...route, ...(where ? { placement: { recommend: where.recommend, machine: where.machine } } : {}) });
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The exclusive pending file serializes the compare-and-rename. A check that
  // spent time reading usage must never reopen a decision finished in the interim.
  const pending = file + '.pending';
  const fd = fs.openSync(pending, 'wx', 0o600);
  try {
    try {
      if (id && fs.readFileSync(file, 'utf8') !== original) {
        throw new Error('Decision changed concurrently. Reload before retrying.');
      }
      fs.writeFileSync(fd, JSON.stringify(state) + '\n');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(pending, file);
  } catch (err) {
    fs.rmSync(pending, { force: true });
    throw err;
  }
  return { id: workId, ...state.routes.at(-1), ...(where ? { placement: where } : {}), retries, elapsedMs: state.elapsedMs,
    remaining: Math.max(0, state.tokenBudget - (state.usage?.tokens ?? 0)),
    usage: state.usage, outcome: state.outcome, accepted: state.accepted };
}

try { console.log(JSON.stringify({ ok: true, ...await main() })); }
catch (err) { console.log(JSON.stringify({ ok: false, error: err.message })); process.exitCode = 1; }
