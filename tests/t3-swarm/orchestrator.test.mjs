import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fixture, root } from './helpers.mjs';
import { decide } from '../../skills/t3-orchestrator/scripts/policy.mjs';
import { summarize } from '../../skills/t3-orchestrator/scripts/usage.mjs';

const route = path.join(root, 'skills/t3-orchestrator/scripts/route.mjs');

test('default ownership, independent review, offload and flat parallel tracks', () => {
  assert.equal(decide().strategy, 'solo');
  assert.equal(decide({ risk: true }).strategy, 'review');
  assert.equal(decide({ offload: true }).strategy, 'direct');
  assert.equal(decide({ ready: 20 }).strategy, 'parallel');
  assert.equal(decide({ ready: 2, risk: true }).review, 'independent');
  assert.equal(decide({ ready: 8, integration: true, coupled: true }).strategy, 'solo');
  assert.equal(decide({ ready: 9, size: 'small', unattended: true }).strategy, 'solo');
});

test('a lead needs integration or recovery and viable independent work', () => {
  const run = { ready: 8, unattended: true, capacity: 3 };
  assert.equal(decide(run).strategy, 'swarm');
  assert.equal(decide(run).workers, 3);
  assert.equal(decide({ ready: 4, integration: true }).strategy, 'swarm');
  assert.equal(decide({ ...run, ready: 3 }).strategy, 'parallel');
  assert.equal(decide({ ...run, singleBucket: true }).strategy, 'parallel');
  for (const limit of [{ capacity: 0 }, { solo: true }, { delegated: true }, { ready: 0 }]) {
    const result = decide({ ...run, ...limit, risk: true, offload: true });
    assert.equal(result.workers, 0);
    assert.equal(result.review, 'self');
  }
});

test('soft budgets scale with scope, shrink waves, and stop optional dispatch', () => {
  assert.ok(decide({ size: 'large' }).tokenBudget > decide({ size: 'small' }).tokenBudget);
  const input = { ready: 6, integration: true, budget: 500000 };
  assert.equal(decide({ ...input, spent: 300000 }).workers, 2);
  assert.equal(decide({ ...input, spent: 500001 }).workers, 0);
  assert.throws(() => decide({ ready: -1 }));
  assert.throws(() => decide({ budget: 0 }));
  assert.throws(() => decide({ size: 'invalid' }));
});

function cli(t) {
  const f = fixture(t, { git: false });
  fs.writeFileSync(path.join(f.swarmHome, 'config.json'), JSON.stringify({ defaults: { maxParallelWorkers: 2 } }));
  const env = { ...process.env, T3CODE_HOME: f.swarmHome, T3_SWARM_HOME: f.swarmHome, T3_BOXES_HOME: f.boxes, T3CODE_THREAD_ID: 'parent' };
  function run(...args) {
    const p = spawnSync(process.execPath, [route, ...args], { env, encoding: 'utf8' });
    const result = JSON.parse(p.stdout);
    assert.equal(p.status, result.ok ? 0 : 1, p.stderr);
    return result;
  }
  return { home: f.swarmHome, boxes: f.boxes, env, run };
}

test('start and check say where helpers should run, and only when a box is set up and helpers are recommended', t => {
  const { home, boxes, run } = cli(t);
  assert.equal('placement' in run('start', '--ready', '2'), false);

  // A stub router that records each call. Its advice changes between the first call and the second.
  const router = path.join(boxes, 'router.mjs'), calls = path.join(boxes, 'calls');
  fs.writeFileSync(router, `import fs from 'node:fs';
    const first = !fs.existsSync(${JSON.stringify(calls)});
    fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');
    console.log(JSON.stringify(first
      ? { ok: true, recommend: 'observe', ready: false, machine: { label: 'local' }, candidate: { label: 'home-box' }, needsObservation: { calls: [] }, next: 'refresh' }
      : { ok: true, recommend: 'delegate', ready: true, machine: { label: 'home-box', tags: [] }, blockers: [], next: 'place' }));`);
  const setUp = config => fs.writeFileSync(path.join(boxes, 'config.json'), JSON.stringify(config));
  setUp({ machines: {}, scriptPath: router });
  assert.equal('placement' in run('start', '--ready', '2'), false);
  setUp({ machines: { 'home-box': {} }, scriptPath: router });
  assert.equal('placement' in run('start'), false);
  assert.equal('placement' in run('plan', '--ready', '2'), false);
  assert.equal(fs.existsSync(calls), false);

  const start = run('start', '--ready', '2');
  assert.deepEqual(start.placement, { recommend: 'observe', ready: false, machine: 'home-box', needsObservation: { calls: [] }, next: 'refresh' });
  assert.deepEqual(run('check', start.id, '--ready', '2').placement, { recommend: 'delegate', ready: true, machine: 'home-box', blockers: [], next: 'place' });
  assert.equal(fs.readFileSync(calls, 'utf8'), 'advise\nadvise\n');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'decisions', start.id + '.json'), 'utf8'));
  assert.deepEqual(saved.routes.map(r => r.placement), [{ recommend: 'observe', machine: 'home-box' }, { recommend: 'delegate', machine: 'home-box' }]);

  // A router that fails never blocks staffing, but the question stays open.
  fs.writeFileSync(router, 'process.exit(1)');
  const broken = run('start', '--ready', '2');
  assert.equal(broken.strategy, 'parallel');
  assert.equal(broken.placement.recommend, 'unknown');
  assert.match(broken.placement.next, /box-router advise/);
});

test('planning has no side effects, scope changes reuse one decision and only verified work counts', t => {
  const { home, env, run } = cli(t);
  const dir = path.join(home, 'decisions');
  assert.equal(run('plan', '--ready', '5', '--capacity', '10').workers, 2);
  assert.equal(fs.existsSync(dir), false);
  const solo = run('start', '--solo');
  assert.equal(run('check', solo.id, '--ready', '6', '--integration').strategy, 'solo');
  const start = run('start', '--ready', '2');
  assert.equal(start.strategy, 'parallel');
  assert.equal(run('check', start.id, '--ready', '5', '--unattended').strategy, 'swarm');
  const narrowed = run('check', start.id, '--coupled', '--retries', '1');
  assert.equal(narrowed.strategy, 'solo');
  assert.equal(narrowed.tokenBudget, start.tokenBudget);
  assert.equal(run('check', start.id, '--retries', '0').ok, false);
  assert.equal(run('finish', start.id, 'done').ok, false);
  env.T3CODE_THREAD_ID = 'other';
  assert.equal(run('finish', start.id, 'verified').ok, false);
  env.T3CODE_THREAD_ID = 'parent';
  const end = run('finish', start.id, 'verified');
  assert.equal(end.accepted, true);
  assert.equal(end.retries, 1);
  assert.equal(end.usage.tokens, null);
  assert.equal(run('finish', start.id, 'cancelled').ok, false);
  assert.equal(run('refresh', start.id).elapsedMs, end.elapsedMs);
  assert.equal(run('check', '../escape').ok, false);
  assert.equal(run('start', '--ready', 'junk').ok, false);
  assert.equal(run('finish', run('start').id, 'blocked').accepted, false);
  const file = path.join(dir, start.id + '.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file)).routes.length, 3);
});

const row = [100, 0, 0, 10, 50, 4, 3, 0, 'message', null, null, null, null, 2];
const cache = {
  models: ['model'], sessions: ['active', 'other'],
  files: {
    'session.jsonl': { p: 'claude', r: [row, row, [101, 0, 1, 500], [99, 0, 0, 100], [110, 0, 0, 100]] },
    'active/subagents/child.jsonl': { p: 'claude', r: [[102, 0, 1, 1, 0, 0, 1]] },
  },
};
test('usage deduplicates streamed records, scopes to the session and time, and separates reads from writes', () => {
  const rates = { model: { input_cost_per_token: 1, cache_read_input_token_cost: 0.1,
    cache_creation_input_token_cost: 2, cache_creation_input_token_cost_above_1hr: 3, output_cost_per_token: 4 } };
  const result = summarize(cache, rates, new Set(['active']), 100, 103);
  assert.equal(result.tokens, 19);
  assert.equal(result.cacheReads, 50);
  assert.equal(result.estimatedUsd, 42);
  assert.equal(summarize(cache, {}, new Set(['active']), 100, 103).estimatedUsd, null);
  assert.equal(summarize(cache, {}, new Set(['active']), 200, 300).tokens, null);
});

test('local accounting follows children, labels remote gaps and refreshes delayed usage within the closed window', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('optional node:sqlite unavailable');
  const { home, run } = cli(t);
  const dir = path.join(home, 'userdata');
  fs.mkdirSync(dir);
  const db = new sqlite.DatabaseSync(path.join(dir, 'statev2.sqlite'));
  const start = run('start', '--risk');
  const ts = Date.now();
  db.exec(`
    CREATE TABLE orchestration_v2_projection_subagents(thread_id, child_thread_id, origin, provider, started_at);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json, updated_at, provider_thread_id);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, active_provider_thread_id);
    INSERT INTO orchestration_v2_projection_threads VALUES ('parent','current');
    CREATE TABLE orchestration_v2_projection_run_attempts(thread_id, attempt_ordinal, payload_json);
    INSERT INTO orchestration_v2_projection_subagents VALUES ('parent','child','provider_native','codex','${new Date(ts).toISOString()}'),
      ('child',NULL,'app_owned','codex','${new Date(ts).toISOString()}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('parent','{"nativeThreadRef":{"nativeId":"active"}}','2020-01-01','current'),
      ('child','{"nativeThreadRef":{"nativeId":"other"}}','${new Date(ts).toISOString()}','worker');
    INSERT INTO orchestration_v2_projection_run_attempts VALUES
      ('child',2,'{"startedAt":"${new Date(ts).toISOString()}"}');
  `);
  db.close();
  const end = run('finish', start.id, 'cancelled');
  assert.equal(end.accepted, false);
  assert.equal(end.usage.coverage, 'unavailable');
  fs.writeFileSync(path.join(dir, 'usage-scan-cache-v18.json'), JSON.stringify({
    ...cache, files: { sample: { p: 'codex', r: [[ts, 0, 0, 5], [ts, 0, 1, 10], [ts + 60000, 0, 1, 100]] } },
  }));
  const result = run('refresh', start.id);
  assert.equal(result.usage.coverage, 'partial');
  assert.equal(result.usage.tokens, 15);
  assert.equal(result.usage.providerRetries, 1);
  assert.equal(result.usage.missingThreads, 1);
  assert.equal(result.accepted, false);
});

test('live accounting replaces stale rows, ignores repeated totals and keeps the final streamed Claude usage', async t => {
  const { updateLive } = await import('../../skills/t3-orchestrator/scripts/live.mjs');
  const { home } = cli(t);
  const ids = ['a'.repeat(36), 'b'.repeat(36)];
  const codex = path.join(home, '.codex/sessions/2026/01/01', 'rollout-' + ids[0] + '.jsonl');
  const claude = path.join(home, '.claude/projects/example', ids[1] + '.jsonl');
  function write(file, events) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n{"partial":');
  }
  const timestamp = new Date(100).toISOString();
  const count = total => ({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: total },
    last_token_usage: { input_tokens: 9, cached_input_tokens: 4, output_tokens: 1 },
  } } });
  const streamed = n => ({ timestamp, type: 'assistant', message: { id: 'stream', model: 'test',
    usage: { input_tokens: 1, output_tokens: n, cache_creation_input_tokens: 2 } } });
  write(codex, [{ timestamp, type: 'turn_context', payload: { model: 'test' } }, count(10), count(10), count(20)]);
  write(claude, [streamed(1), streamed(5)]);
  const data = { files: { [codex]: { s: 1, r: [[100, 0, 0, 99]] } }, sessions: [...ids], models: [] };
  await updateLive(data, new Set(ids), 50, 150, home);
  const usage = summarize(data, {}, new Set(ids), 50, 150);
  assert.equal(usage.tokens, 20);
  assert.equal(usage.cacheReads, 8);
  assert.equal(usage.coveredSessions, 2);
});

test('two concurrent finishes cannot both accept or replace a decision', async t => {
  const { run, env, home } = cli(t);
  const { id } = run('start');
  const finish = outcome => new Promise((resolve, reject) => {
    execFile(process.execPath, [route, 'finish', id, outcome], { env }, (error, stdout) => {
      if (!stdout) return reject(error);
      resolve(JSON.parse(stdout));
    });
  });
  const results = await Promise.all([finish('verified'), finish('blocked')]);
  const winners = results.filter(result => result.ok);
  assert.equal(winners.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(home, 'decisions', id + '.json')));
  assert.equal(state.outcome, winners[0].outcome);
  assert.equal(run('check', id).ok, false);
});
