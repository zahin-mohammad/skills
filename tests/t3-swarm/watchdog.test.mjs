import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { completeLedger, fixture, initRun } from './helpers.mjs';
import { buildStatusPrompt } from '../../skills/t3-swarm/scripts/swarm-schedule.mjs';
import { classifyWorker, judgeRun, parseBoxProbe, ledgerRowsBySlot, routerWorkerBranch, parseEta, tickDecision } from '../../skills/t3-swarm/scripts/swarm-watch.mjs';

const MIN = 60_000;
const ago = (m) => new Date(Date.now() - m * MIN).toISOString();

/** A fixture whose origin is a local bare repo, with the run's integration branch pushed. */
function runFixture(t, opts = {}) {
  const pre = fixture(t, { ...opts, git: false });
  const origin = path.join(pre.dir, 'origin.git');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: pre.env });
  pre.git('init', '-q', '-b', 'main');
  pre.git('config', 'user.name', 'Test');
  pre.git('config', 'user.email', 'test@example.invalid');
  pre.git('commit', '--allow-empty', '-qm', 'fixture');
  pre.git('remote', 'add', 'origin', origin);
  pre.git('push', '-q', 'origin', 'main');
  const runId = initRun(pre);
  pre.git('switch', '-q', '-c', `swarm/${runId}`);
  pre.git('push', '-q', '-u', 'origin', `swarm/${runId}`);
  return { ...pre, origin, runId };
}

/** Commit on a branch (in a worktree) at a given time and push it. */
function commitAt(f, dir, msg, minutesAgo, { push = true } = {}) {
  const when = ago(minutesAgo);
  const p = spawnSync('git', ['-C', dir, 'commit', '--allow-empty', '-qm', msg], { env: { ...f.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when }, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  if (push) assert.equal(spawnSync('git', ['-C', dir, 'push', '-q', '-u', 'origin', 'HEAD'], { env: f.env, encoding: 'utf8' }).status, 0);
}

const editWorkers = (f, fn) => {
  const file = path.join(f.runsDir, `${f.runId}.workers.json`);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  fn(j);
  fs.writeFileSync(file, JSON.stringify(j, null, 2));
};

test('classifyWorker: live job or recent change is active; quiet with a readable worktree is stalled; origin only is unverified', () => {
  const now = Date.now();
  const w = { dispatchedAt: ago(60) };
  assert.equal(classifyWorker(w, { commitAt: now - 5 * MIN }, { now }).state, 'active');
  assert.equal(classifyWorker(w, { jobs: ['godot'], commitAt: now - 10 * MIN, worktreeReadable: true }, { now }).state, 'active');
  const quiet = classifyWorker(w, { lastChangeAt: now - 40 * MIN, worktreeReadable: true }, { now });
  assert.equal(quiet.state, 'stalled');
  assert.equal(quiet.quietMinutes, 40);
  assert.equal(classifyWorker(w, {}, { now }).state, 'unverified');
  assert.equal(classifyWorker({ dispatchedAt: ago(5) }, {}, { now }).state, 'active', 'a fresh dispatch is not judged yet');
});

test('classifyWorker: a live job with no commit for 45+ min is slow, even while it writes files', () => {
  const now = Date.now();
  const w = { dispatchedAt: ago(66) };
  const slow = classifyWorker(w, { jobs: ['godot', 'python3'], lastChangeAt: now - 1 * MIN, worktreeReadable: true }, { now });
  assert.equal(slow.state, 'slow');
  assert.equal(slow.noCommitMinutes, 66);
  assert.equal(classifyWorker(w, { jobs: ['godot'], commitAt: now - 50 * MIN }, { now }).state, 'slow');
  assert.equal(classifyWorker(w, { jobs: ['godot'], commitAt: now - 50 * MIN }, { now, slowMinutes: 60 }).state, 'active', 'slowMinutes is configurable');
  assert.equal(classifyWorker({ ...w, readOnly: true }, { jobs: ['godot'] }, { now }).state, 'active', 'reviews and gates commit nothing');
  assert.equal(classifyWorker({ dispatchedAt: ago(30) }, { jobs: ['godot'] }, { now }).state, 'active');
});

test('judgeRun: a slow worker makes the verdict SLOW (not STALLED), with a slowProd and no cancel prod', () => {
  const now = Date.now();
  const since = now - 30 * MIN;
  const landed = [{ sha: 'abc', at: ago(3), subject: 'fix the menu', branch: 'swarm/r--w-1' }];
  const slow = { slot: 'slow0001', model: 'p:m', environment: 'box-1', state: 'slow', quietMinutes: 1, noCommitMinutes: 66, jobs: ['godot'], thread: 't-s' };
  for (const j of [
    judgeRun({ workers: [slow], landed, lastLandedAt: now - 3 * MIN, now, sinceMs: since }),
    judgeRun({ workers: [slow], landed: [], lastLandedAt: now - 70 * MIN, now, sinceMs: since }),
  ]) {
    assert.equal(j.verdict, 'SLOW');
    assert.equal(j.prod, undefined, 'a slow worker is alive: never cancelled');
    assert.equal(j.leadCheck, undefined);
    assert.match(j.slowProd, /slow0001.*thread t-s.*no commit for 66 min/);
    assert.equal(j.counts.slow, 1);
    assert.ok(j.update.some((l) => /^SLOW: slow0001 .*no commit for 66 min while running godot/.test(l)), j.update.join('\n'));
  }
});

test('ETA: parsed from the ledger line (placeholders ignored) and put first in update', () => {
  assert.deepEqual(parseEta('- **Status:** RUNNING\n- **ETA:** 03:30Z (~90 min) | **Critical path:** T5a -> I1 -> gate\n'), { eta: '03:30Z (~90 min)', criticalPath: 'T5a -> I1 -> gate' });
  assert.deepEqual(parseEta('- **ETA:** (Lead: when) | **Critical path:** (Lead: chain)'), {});
  assert.deepEqual(parseEta('no line'), {});
  // A Lead's free-form line: a parenthetical first, no critical-path label.
  const live = '- **Status:** RUNNING\n- **ETA:** (updated 05:30Z) #410 + #409 ON MAIN (ca56cbca9). #411 + #412 on main about 06:05Z (was 05:55Z).\n';
  assert.deepEqual(parseEta(live), { eta: '(updated 05:30Z) #410 + #409 ON MAIN (ca56cbca9). #411 + #412 on main about 06:05Z (was 05:55Z).' });
  assert.deepEqual(parseEta('- **ETA:** (about 06:05Z)'), {}, 'a lone parenthetical reads as a placeholder');
  assert.deepEqual(parseEta('- **ETA:** 06:05Z (was 05:55Z) | **Critical path:** (Lead: chain)'), { eta: '06:05Z (was 05:55Z)' });
  const long = judgeRun({ workers: [], landed: [], lastLandedAt: Date.now(), now: Date.now(), sinceMs: Date.now() - 30 * MIN, eta: 'x'.repeat(500) });
  assert.ok(long.update[0].length < 320, 'a long ETA is clipped in update');
  const now = Date.now();
  const j = judgeRun({ workers: [], landed: [], lastLandedAt: now - 5 * MIN, now, sinceMs: now - 30 * MIN, eta: '03:30Z', criticalPath: 'T5a' });
  assert.equal(j.update[0], 'ETA 03:30Z; critical path: T5a.');
});

test('tickDecision: the Coordinator posts on the first tick, a moved ETA, slow, stalled or finished; otherwise stays quiet', () => {
  const base = { ok: true, verdict: 'PROGRESS', ledgerStatus: 'RUNNING', eta: '03:30Z', criticalPath: 'T5a', slow: [], stalled: [] };
  const first = tickDecision(base, null);
  assert.equal(first.post, true);
  assert.deepEqual(first.postReasons, ['first tick']);
  const quiet = tickDecision(base, first.state);
  assert.equal(quiet.post, false, 'commits landing alone is not worth a post');
  assert.deepEqual(tickDecision({ ...base, eta: '04:10Z' }, first.state).postReasons, ['ETA moved']);
  assert.deepEqual(tickDecision({ ...base, criticalPath: 'I1' }, first.state).postReasons, ['ETA moved']);
  const slow = tickDecision({ ...base, verdict: 'SLOW', slow: ['s1'] }, first.state);
  assert.deepEqual(slow.postReasons, ['slow']);
  assert.equal(slow.repeat, undefined);
  assert.deepEqual(tickDecision({ ...base, verdict: 'SLOW', slow: ['s1'] }, slow.state).repeat, ['s1'], 'flagged two ticks running');
  const st = tickDecision({ ...base, verdict: 'STALLED', stalled: ['s2'] }, first.state);
  assert.deepEqual(st.postReasons, ['stalled']);
  assert.deepEqual(tickDecision({ ...base, verdict: 'STALLED', stalled: ['s2'] }, st.state).repeat, ['s2']);
  assert.deepEqual(tickDecision({ ...base, ledgerStatus: 'COMPLETE' }, first.state).postReasons, ['finished']);
});

test('judgeRun: never "no change": it reports what landed, what runs, and a STALLED verdict with a prod', () => {
  const now = Date.now();
  const since = now - 30 * MIN;
  const landed = [{ sha: 'abc', at: ago(3), subject: 'fix the menu', branch: 'swarm/r--w-1' }];
  const active = { slot: 's1', model: 'p:m', environment: 'box-1', state: 'active', quietMinutes: 2, jobs: ['godot'] };
  const stalled = { slot: 's2', model: 'p:m2', environment: 'local', state: 'stalled', quietMinutes: 42, thread: 't-2' };

  const progress = judgeRun({ workers: [active], landed, lastLandedAt: now - 3 * MIN, now, sinceMs: since });
  assert.equal(progress.verdict, 'PROGRESS');
  assert.match(progress.update[0], /Landed in the last 30 min: 1 commit/);
  assert.match(progress.update[1], /running godot/);
  assert.equal(progress.prod, undefined);

  const working = judgeRun({ workers: [active], landed: [], lastLandedAt: now - 50 * MIN, now, sinceMs: since });
  assert.equal(working.verdict, 'WORKING');
  assert.match(working.update[0], /Nothing landed in the last 30 min \(last commit 50 min ago\)/);

  const st = judgeRun({ workers: [active, stalled], landed, lastLandedAt: now, now, sinceMs: since });
  assert.equal(st.verdict, 'STALLED');
  assert.match(st.prod, /s2 .*thread t-2.*quiet 42 min/);
  assert.match(st.prod, /task_cancel/);

  const silent = judgeRun({ workers: [], landed: [], lastLandedAt: now - 60 * MIN, now, sinceMs: since });
  assert.equal(silent.verdict, 'STALLED', 'nothing landed for 45+ min and nothing running is a stall');
  assert.equal(silent.prod, undefined, 'no worker to name: the caller checks the Lead instead');
  assert.equal(silent.leadCheck, true);

  // One dead box worker must not hide behind others' commits.
  const dead = { slot: 'dead0001', model: 'p:m3', environment: 'box-1', state: 'unverified', quietMinutes: 60 };
  const hidden = judgeRun({ workers: [active, dead], landed, lastLandedAt: now - 3 * MIN, now, sinceMs: since });
  assert.equal(hidden.verdict, 'STALLED');
  assert.match(hidden.prod, /dead0001/);
  assert.ok(!hidden.update.some((l) => /nothing landed/i.test(l)), 'commits did land');
  const young = judgeRun({ workers: [active, { ...dead, quietMinutes: 25 }], landed, lastLandedAt: now - 3 * MIN, now, sinceMs: since });
  assert.equal(young.verdict, 'PROGRESS', "the Lead's own 20-minute check handles it first");
  const integrating = judgeRun({ workers: [], landed: [], lastLandedAt: now - 10 * MIN, now, sinceMs: since });
  assert.equal(integrating.verdict, 'IDLE');
  for (const j of [progress, working, st, silent, integrating]) assert.ok(!j.update.some((l) => /no change/i.test(l)));
});

test('parseBoxProbe and ledgerRowsBySlot', () => {
  assert.deepEqual(parseBoxProbe('HEAD 100\nMTIME 200\nJOB godot\nJOB godot\nJOB node'), { ok: true, headAt: 100_000, lastChangeAt: 200_000, jobs: ['godot', 'node'] });
  assert.equal(parseBoxProbe('NODIR').noDir, true);
  assert.equal(parseBoxProbe('HEAD \nMTIME ').lastChangeAt, null);
  assert.equal(parseBoxProbe('garbage').ok, false);

  const rows = ledgerRowsBySlot([
    '- [ ] fix menu | balanced:medium | p:m | place:local | slot:aa11bb22 | taskId:t1 | swarm/x--w-aa11@1234567 | loops:0 | running',
    '- [x] docs | fast:low | p:m | place:local | slot:cc33dd44 | taskId:t2 | branch@sha | loops:0 | done',
  ].join('\n'));
  assert.deepEqual(rows.get('aa11bb22'), { done: false, branch: 'swarm/x--w-aa11', thread: null });
  assert.equal(rows.get('cc33dd44').done, true);
  assert.equal(rows.get('cc33dd44').branch, null);
  assert.equal(routerWorkerBranch('2026-01-01T00-00-00-x-abcd', 'abcdef0123456789'), 'swarm/2026-01-01T00-00-00-x-abcd--w-abcdef012345');
});

test('picks are recorded for the watchdog; dispatched adds the thread; a quiet local worktree is STALLED; a change revives it', (t) => {
  const f = runFixture(t);
  const pick = f.swOk('pick-worker', 'fast:low', '--run', f.runId);
  assert.match(pick.afterDispatch, /dispatched --slot <waveSlot> --thread <childThreadId>/);
  assert.equal(pick.watchdog.armed, false);
  assert.match(pick.watchdog.do, /watchdog arm --run/);
  const rec = JSON.parse(fs.readFileSync(path.join(f.runsDir, `${f.runId}.workers.json`), 'utf8'));
  assert.equal(rec.workers.length, 1);
  assert.equal(rec.workers[0].slot, pick.waveSlot);

  // The worker's own worktree and branch, with one commit an hour ago.
  const branch = 't3/worker-1';
  const wt = path.join(f.dir, 'wt1');
  f.git('worktree', 'add', '-q', '-b', branch, wt);
  commitAt(f, wt, 'wip: start', 60, { push: false });
  const d = f.swOk('dispatched', '--slot', pick.waveSlot, '--thread', 'thread-w1', '--branch', branch, '--run', f.runId);
  assert.equal(d.worker.thread, 'thread-w1');

  let w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'active', 'just dispatched');
  assert.equal(w.leadWatchdog.armed, false);

  // An hour later with nothing changed: stalled.
  editWorkers(f, (j) => { j.workers[0].pickedAt = ago(70); j.workers[0].dispatchedAt = ago(65); });
  const file = path.join(wt, 'edit.txt');
  fs.writeFileSync(file, 'half done');
  const old = new Date(Date.now() - 50 * MIN);
  fs.utimesSync(file, old, old);
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'stalled', JSON.stringify(w.workers[0]));
  assert.deepEqual(w.stalled, [pick.waveSlot]);
  assert.equal(w.verdict, 'STALLED');
  assert.match(w.prod, /thread-w1/);
  assert.ok(w.workers[0].evidence.includes('worktree'));

  // It edits a file again: active.
  fs.writeFileSync(file, 'more');
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'active');
  assert.notEqual(w.verdict, 'STALLED');

  // Reported: no longer in flight.
  f.swOk('report', '--model', `${pick.provider}:${pick.model}`, '--outcome', 'done', '--slot', pick.waveSlot);
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers.length, 0);
});

test('watchdog reports commits landed on the run\'s branches since --since, read from origin', (t) => {
  const f = runFixture(t);
  const other = path.join(f.dir, 'clone');
  assert.equal(spawnSync('git', ['clone', '-q', f.origin, other], { env: f.env }).status, 0);
  spawnSync('git', ['-C', other, 'switch', '-q', '-c', `swarm/${f.runId}--w-abc`], { env: f.env });
  spawnSync('git', ['-C', other, 'config', 'user.email', 'x@example.invalid'], { env: f.env });
  spawnSync('git', ['-C', other, 'config', 'user.name', 'X'], { env: f.env });
  commitAt(f, other, 'old work', 90);
  commitAt(f, other, 'feat: new menu', 5);
  const w = f.swOk('watchdog', '--run', f.runId, '--since', '30m');
  assert.equal(w.landed.length, 1);
  assert.equal(w.landed[0].subject, 'feat: new menu');
  assert.equal(w.landed[0].branch, `swarm/${f.runId}--w-abc`);
  assert.equal(w.verdict, 'PROGRESS');
  assert.equal(w.ledgerStatus, 'RUNNING');
});

test('box workers: the configured probe supplies file changes and live jobs; without one they are unverified', (t) => {
  const probe = (dirName, body) => {
    const p = path.join(dirName, 'probe.sh');
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  };
  const f = runFixture(t, { config: (c) => { c.watchdog = { boxProbe: { 'box-1': [] } }; } });
  const busy = probe(f.dir, `echo "HEAD $(($(date +%s) - 600))"; echo "MTIME $(($(date +%s) - 3000))"; echo "JOB godot"`);
  const cfg = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
  cfg.watchdog.boxProbe['box-1'] = [busy];
  fs.writeFileSync(f.configPath, JSON.stringify(cfg));
  fs.writeFileSync(path.join(f.runsDir, `${f.runId}.workers.json`), JSON.stringify({
    workers: [{ slot: 'box11111', model: 'claudeAgent:claude-opus-5-5', environment: 'box-1', remote: true, via: 't3-box-router', pickedAt: ago(90), dispatchedAt: ago(90), branch: routerWorkerBranch(f.runId, 'box11111'), thread: 'thread-box' }],
    leadWatchdog: null,
  }));
  let w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'active');
  assert.deepEqual(w.workers[0].jobs, ['godot']);
  assert.equal(w.verdict, 'WORKING');

  // Same live job, but its last commit is from before dispatch (90 min): slow, not active.
  cfg.watchdog.boxProbe['box-1'] = [probe(f.dir, `echo "HEAD 1"; echo "MTIME $(date +%s)"; echo "JOB godot"`)];
  fs.writeFileSync(f.configPath, JSON.stringify(cfg));
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'slow');
  assert.deepEqual(w.slow, ['box11111']);
  assert.equal(w.verdict, 'SLOW');
  assert.equal(w.thresholds.slowMinutes, 45);

  cfg.watchdog.boxProbe['box-1'] = [probe(f.dir, `echo "HEAD 1"; echo "MTIME $(($(date +%s) - 3000))"`)];
  fs.writeFileSync(f.configPath, JSON.stringify(cfg));
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'stalled');
  assert.equal(w.verdict, 'STALLED');

  delete cfg.watchdog;
  fs.writeFileSync(f.configPath, JSON.stringify(cfg));
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers[0].state, 'unverified');
  assert.ok(w.warnings.some((x) => /boxProbe/.test(x)));
});

test('runs that predate dispatch records: the watchdog falls back to the run\'s in-flight wave picks', (t) => {
  const f = runFixture(t);
  f.editHealth((h) => { h.activeWaves = { [f.runId]: [{ id: 'legacy01', at: ago(50), model: 'codex:gpt-6.2-sol', tier: 'heavy:high', environment: 'box-1', remote: true, via: 't3-box-router' }] }; });
  const w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.workers.length, 1);
  assert.equal(w.workers[0].recorded, false);
  assert.equal(w.workers[0].branch, routerWorkerBranch(f.runId, 'legacy01'));
  assert.equal(w.workers[0].state, 'unverified');
});

test('watchdog arm/disarm: without the ACP bridge it hands back the schedule_task call, then records it; finish flags a leftover', (t) => {
  const f = runFixture(t);
  const arm = f.swOk('watchdog', 'arm', '--run', f.runId);
  assert.equal(arm.armed, false);
  assert.equal(arm.scheduleTask.bindToCurrentThread, true);
  assert.equal(arm.scheduleTask.schedule.everyMs, 900000);
  assert.match(arm.scheduleTask.prompt, /watchdog --run/);
  assert.match(arm.scheduleTask.prompt, /\[SWARM ROLE: LEAD\]/);
  const rec = f.swOk('watchdog', 'arm', '--run', f.runId, '--scheduled-task', 'sched-1');
  assert.equal(rec.armed, true);
  assert.equal(f.swOk('watchdog', '--run', f.runId, '--no-fetch').leadWatchdog.scheduledTaskId, 'sched-1');
  assert.equal(f.swOk('pick-worker', 'fast:low', '--run', f.runId).watchdog, undefined, 'no nudge once armed');

  const ledger = path.join(f.runsDir, `${f.runId}.md`);
  completeLedger(ledger);
  const fin = f.swOk('finish', f.runId);
  assert.equal(fin.pendingWatchdogDelete.scheduledTaskId, 'sched-1');
  assert.ok(fin.companions.some((p) => p.endsWith('.workers.json')));
});

test('the status check-in prompt is one quiet --tick call: posts only on post:true, ETA first, prods only as a backstop', () => {
  const prompt = buildStatusPrompt({ runId: '2026-12-01T19-57-00-demo-abcd', scriptPath: '/s/swarm.mjs', configPath: '/c.json', everyMs: 30 * MIN, leads: [{ stream: null, threadId: 't-lead' }] });
  assert.match(prompt, /node "\/s\/swarm.mjs" watchdog --run 2026-12-01T19-57-00-demo-abcd --since 30m --tick --config "\/c.json"/);
  assert.match(prompt, /`post: false`: end the turn without writing anything/);
  assert.match(prompt, /ETA and critical-path line first/);
  assert.match(prompt, /STALLED/);
  assert.match(prompt, /`SLOW`/);
  assert.match(prompt, /`prod` in one `t3_thread_send` .* only when `leadWatchdog.armed` is false or the same workers are in `repeat`/);
  assert.match(prompt, /`leadCheck`/);
  assert.match(prompt, /Never `t3_thread_read` a worker thread/);
});

test('watchdog --tick keeps the Coordinator\'s tick state: quiet when nothing moved, posts when the ledger ETA moves', (t) => {
  const f = runFixture(t);
  const ledger = path.join(f.runsDir, `${f.runId}.md`);
  commitAt(f, f.repo, 'feat: integrated', 5); // something landed recently, nothing in flight: not a stall
  assert.match(fs.readFileSync(ledger, 'utf8'), /\*\*ETA:\*\* \(Lead/, 'new ledgers carry the ETA line for the Lead');
  let w = f.swOk('watchdog', '--run', f.runId, '--no-fetch');
  assert.equal(w.post, undefined, 'plain watchdog (the Lead) keeps no tick state');
  assert.equal(w.eta, undefined);
  assert.ok(!fs.existsSync(path.join(f.runsDir, `${f.runId}.tick.json`)));
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch', '--tick');
  assert.equal(w.post, true);
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch', '--tick');
  assert.equal(w.post, false);
  fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8').replace(/- \*\*ETA:\*\*.*\n/, '- **ETA:** 03:30Z | **Critical path:** T2 -> gate\n'));
  w = f.swOk('watchdog', '--run', f.runId, '--no-fetch', '--tick');
  assert.equal(w.eta, '03:30Z');
  assert.equal(w.criticalPath, 'T2 -> gate');
  assert.deepEqual(w.postReasons, ['ETA moved']);
  assert.equal(w.update[0], 'ETA 03:30Z; critical path: T2 -> gate.');
  assert.equal(f.swOk('watchdog', '--run', f.runId, '--no-fetch', '--tick').post, false);
});

test('doctor rejects a malformed watchdog block', (t) => {
  const f = fixture(t, { config: (c) => { c.watchdog = { stallMinutes: -1, boxProbe: { 'box-1': 'ssh box-1' } }; } });
  const doc = f.sw('doctor');
  assert.equal(doc.json.ok, false);
  assert.ok(doc.json.errors.some((e) => /watchdog.stallMinutes/.test(e)));
  assert.ok(doc.json.errors.some((e) => /watchdog.boxProbe.box-1/.test(e)));
});
