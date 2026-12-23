import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireLock, releaseLock, lockOwners } from '../../skills/t3-swarm/scripts/swarm-lock.mjs';
import { fixture, root } from './helpers.mjs';

const lockModule = path.join(root, 'skills/t3-swarm/scripts/swarm-lock.mjs');

function tmpLock(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-swarm-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'health.lock');
}

// A PID that certainly belonged to a process that has exited.
function deadPid() {
  const p = spawnSync(process.execPath, ['-e', '0']);
  return p.pid;
}

// A child that takes the lock, says so, holds it for `ms`, then releases (or is killed first).
function holder(lockPath, ms) {
  const code = `import { acquireLock, releaseLock } from ${JSON.stringify(lockModule)};
const tok = acquireLock(${JSON.stringify(lockPath)});
process.stdout.write('held\\n');
setTimeout(() => { releaseLock(${JSON.stringify(lockPath)}, tok); process.exit(0); }, ${ms});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const ready = new Promise((resolve) => child.stdout.once('data', resolve));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  return { child, ready, exited };
}

test('acquire writes a <pid>.<token> marker; release removes only our own lock', (t) => {
  const lock = tmpLock(t);
  const tok = acquireLock(lock);
  assert.match(tok, new RegExp(`^${process.pid}\\.[0-9a-f]{16}$`));
  assert.deepEqual(lockOwners(lock).map((o) => o.marker), [tok]);
  releaseLock(lock, 'someone-else.token'); // not ours: no effect
  assert.ok(fs.existsSync(lock));
  releaseLock(lock, tok);
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), [], 'no staged directories left behind');
});

test('a live owner is never broken, even when its marker is old', async (t) => {
  const lock = tmpLock(t);
  const h = holder(lock, 1500);
  await h.ready;
  const [owner] = lockOwners(lock);
  assert.equal(owner.pid, h.child.pid);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(lock, owner.marker), old, old);
  assert.throws(() => acquireLock(lock, { timeoutMs: 300 }), /Timed out/);
  await h.exited;
  releaseLock(lock, acquireLock(lock, { timeoutMs: 2000 }));
});

test('an abandoned lock (owner PID gone) is recovered at once', async (t) => {
  const lock = tmpLock(t);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, `${deadPid()}.deadbeefdeadbeef`), '');
  const start = Date.now();
  const tok = acquireLock(lock, { timeoutMs: 2000 });
  assert.ok(Date.now() - start < 1000);
  releaseLock(lock, tok);

  // an owner killed while holding the lock
  const h = holder(lock, 60_000);
  await h.ready;
  h.child.kill('SIGKILL');
  await h.exited;
  releaseLock(lock, acquireLock(lock, { timeoutMs: 2000 }));
});

test('a legacy O_EXCL lock file is honoured while live and fresh, broken when dead or stale', (t) => {
  const lock = tmpLock(t);
  fs.writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n`);
  assert.throws(() => acquireLock(lock, { timeoutMs: 200 }), /Timed out/);
  const old = new Date(Date.now() - 11_000);
  fs.utimesSync(lock, old, old);
  releaseLock(lock, acquireLock(lock, { timeoutMs: 1000 }));

  fs.writeFileSync(lock, `${deadPid()}\n${new Date().toISOString()}\n`);
  const tok = acquireLock(lock, { timeoutMs: 1000 });
  assert.ok(fs.statSync(lock).isDirectory());
  releaseLock(lock, tok);
});

test('concurrent swarm.mjs processes never lose a health.json update', async (t) => {
  const f = fixture(t);
  const n = 12;
  const results = await Promise.all(Array.from({ length: n }, () => f.swAsync('report', '--model', 'claudeAgent:claude-sonnet-5-6', '--outcome', 'done')));
  for (const r of results) assert.equal(r.status, 0, r.stdout);
  assert.equal(f.readHealth().outcomes['claudeAgent:claude-sonnet-5-6'].done, n);
  const history = fs.readFileSync(path.join(f.swarmHome, 'history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(history.length, n);
  assert.equal(fs.existsSync(path.join(f.swarmHome, 'health.lock')), false);

  // picks under contention keep SWRR exact: 33 single picks across processes = one full period
  const picks = await Promise.all(Array.from({ length: 33 }, () => f.swAsync('pick-worker', 'balanced')));
  const models = picks.map((p) => p.json.model).reduce((m, k) => ({ ...m, [k]: (m[k] || 0) + 1 }), {});
  assert.deepEqual(models, { 'claude-sonnet-5-6': 20, 'gpt-6.1-terra': 10, 'gemini-4-argon': 2, 'cline-pass/glm-5.3': 1 });
});

test('swarm.mjs waits for a live holder of health.lock instead of breaking it', async (t) => {
  const f = fixture(t);
  const h = holder(path.join(f.swarmHome, 'health.lock'), 1200);
  await h.ready;
  const start = Date.now();
  const r = await f.swAsync('report', '--model', 'codex:gpt-6.1-terra', '--outcome', 'done');
  assert.equal(r.status, 0, r.stdout);
  assert.ok(Date.now() - start >= 700, 'it waited for the holder');
  await h.exited;
});
