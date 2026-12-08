// Subprocess tests for the Coordinator flow with the real swarm CLI: swarm-setup, acquire --pending-ok, the policy
// line's swarm paths, the shared env: cooldown store, and history.jsonl.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const router = path.join(root, 'skills/t3-box-router/scripts/box-router.mjs');
const swarm = path.join(root, 'skills/t3-swarm/scripts/swarm.mjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-router-swarm-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const boxes = path.join(dir, 'boxes');
  const swarmHome = path.join(dir, 'swarm');
  const bin = path.join(dir, 'bin');
  for (const p of [repo, boxes, swarmHome, bin]) fs.mkdirSync(p);
  fs.writeFileSync(path.join(bin, 't3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = { ...process.env, HOME: dir, T3_BOXES_HOME: boxes, T3_SWARM_HOME: swarmHome, T3_SWARM_USAGE_PROBES: "off", PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  delete env.T3CODE_CLI_PATH;
  delete env.T3_ACP_MCP_NODE;
  delete env.T3_ACP_MCP_ENTRYPOINT;
  delete env.T3_ACP_MCP_CALL;
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }).status, 0);
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '--allow-empty', '-qm', 'fixture');
  git('remote', 'add', 'origin', 'https://github.com/owner/repo.git');
  fs.writeFileSync(path.join(boxes, 'config.json'), JSON.stringify({
    version: 1, local: { tags: ['macos'], maxConcurrent: 2 },
    machines: { 'home-box': { kind: 'always-on', environmentId: 'env-home', tags: ['linux'], priority: 10, maxConcurrent: 2 } },
  }));
  const swarmConfig = path.join(dir, 'swarm-config.json');
  fs.copyFileSync(path.join(root, 'skills/t3-swarm/references/config.example.json'), swarmConfig);
  function call(script, args, input) {
    const p = spawnSync(process.execPath, [script, ...args], { cwd: repo, env, input, encoding: 'utf8', timeout: 30000 });
    assert.ifError(p.error);
    let json;
    try { json = JSON.parse(p.stdout); } catch { assert.fail(`Invalid JSON for ${args.join(' ')}: ${p.stdout}\n${p.stderr}`); }
    if (!Array.isArray(json)) assert.equal(p.status === 0, json.ok === true, `${args.join(' ')}: ${p.stdout} ${p.stderr}`);
    return { json, status: p.status };
  }
  const box = (...args) => call(router, args);
  const sw = (...args) => call(swarm, [...args, '--config', swarmConfig]);
  const observe = () => call(router, ['observe'], JSON.stringify([
    { tool: 't3_environment_links', args: {}, pages: [{ links: [{ environmentId: 'env-home', label: 'home-box', status: 'reachable', access: 'full-access', expiresAt: '2099-01-01T00:00:00Z' }] }] },
    { tool: 'orchestrator_capabilities', args: { environmentId: 'env-home' }, pages: [{ providers: [{ providerInstanceId: 'codex', canRunChildTask: true }] }] },
    { tool: 't3_project_list', args: { environmentId: 'env-home' }, pages: [{ projects: [{ id: 'project-1', repositoryIdentity: { canonicalKey: 'github.com/owner/repo' } }] }] },
  ]));
  const health = path.join(swarmHome, 'health.json');
  const readHealth = () => JSON.parse(fs.readFileSync(health, 'utf8'));
  return { dir, boxes, swarmHome, swarmConfig, health, readHealth, box, sw, observe };
}

test('acquire --pending-ok answers a cold cache with ok and exit 0; plain acquire still exits 1', (t) => {
  const f = fixture(t);
  const plain = f.box('acquire', '--run', 'r1', '--needs', 'linux');
  assert.equal(plain.status, 1);
  assert.equal(plain.json.ok, false);
  assert.ok(Array.isArray(plain.json.pending));
  const warm = f.box('acquire', '--run', 'r1', '--needs', 'linux', '--pending-ok');
  assert.equal(warm.status, 0);
  assert.equal(warm.json.ok, true);
  assert.equal(warm.json.pending, true);
  assert.deepEqual(warm.json.pendingMachines, plain.json.pending);
  assert.deepEqual(warm.json.needsObservation, plain.json.needsObservation);
  // Once facts are fresh, --pending-ok is an ordinary acquire.
  assert.equal(f.observe().json.ok, true);
  const leased = f.box('acquire', '--run', 'r1', '--needs', 'linux', '--pending-ok').json;
  assert.equal(leased.pending, undefined);
  assert.deepEqual(leased.machines, [{ label: 'home-box', environmentId: 'env-home' }]);
});

test('swarm-setup: needs_observation on a cold cache, then registers and renders the policy line in one call', (t) => {
  const f = fixture(t);
  const run = f.sw('init', 'setup').json.runId;
  const cold = f.box('swarm-setup', '--run', run, '--needs', 'linux', '--swarm-config', f.swarmConfig);
  assert.equal(cold.status, 0);
  assert.equal(cold.json.status, 'needs_observation');
  assert.equal(cold.json.observe, 'box-router observe');
  assert.ok(cold.json.needsObservation.calls.length > 0);
  assert.equal(f.observe().json.ok, true);

  const ready = f.box('swarm-setup', '--run', run, '--needs', 'linux', '--swarm-config', f.swarmConfig);
  assert.equal(ready.status, 0);
  const r = ready.json;
  assert.equal(r.status, 'ready');
  assert.equal(r.run, run);
  assert.deepEqual(r.machines, [{ label: 'home-box', environmentId: 'env-home' }]);
  assert.equal(r.registered.ok, true);
  assert.deepEqual(r.registered.machines.map((m) => m.label), ['home-box']);
  assert.deepEqual(r.errors, []);
  assert.ok(Array.isArray(r.unprofiledBoxes));
  assert.match(r.policyLine, /Place first, then pick/);
  assert.match(r.policyLine, /No unpinned swarm picks/);
  assert.match(r.policyLine, new RegExp(`place --run ${run} --count <n> --base swarm/${run}`));
  assert.ok(r.policyLine.includes(`node ${swarm} pick-workers`), 'absolute swarm path');
  assert.ok(r.policyLine.includes(`--config ${f.swarmConfig}`), 'swarm config path');
  // swarm itself now knows the run's boxes.
  const shown = f.sw('boxes', 'show', '--run', run).json;
  assert.deepEqual(shown.machines.map((m) => m.label), ['home-box']);
  assert.equal(shown.machines[0].projectHere, 'project-1');
  // A placement for the run gets run-derived branches, never placeholders.
  const placed = f.box('place', '--run', run, '--needs', 'linux').json;
  assert.match(placed.briefAddendum, new RegExp(`-b swarm/${run}--w-\\w+ origin/swarm/${run}\\.`));
  assert.doesNotMatch(placed.briefAddendum, /<worker-branch>|<branch>/);
});

test('swarm-setup refuses a missing swarm script before leasing anything', (t) => {
  const f = fixture(t);
  const r = f.box('swarm-setup', '--run', 'r1', '--swarm-script', path.join(f.dir, 'nope.mjs'));
  assert.equal(r.status, 1);
  assert.match(r.json.error, /--swarm-script .* does not exist/);
  assert.deepEqual(f.box('list').json.leases, []);
});

test('policy-line resolves swarm from the swarm home config and renders runnable swarm commands', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.swarmHome, 'config.json'), JSON.stringify({ scriptPath: swarm, defaults: { maxParallelWorkers: 3 } }));
  const text = f.box('policy-line', '--run', 'r1').json.text;
  assert.ok(text.includes(`node ${swarm} cooldown env:<label> 30m --config ${path.join(f.swarmHome, 'config.json')}`), text);
  assert.match(text, /wave cap of 3/);
  assert.match(text, /--read-only/);
});

test("a swarm env: cooldown cools the box for place, list and doctor", (t) => {
  const f = fixture(t);
  assert.equal(f.observe().json.ok, true);
  const until = new Date(Date.now() + 3600_000).toISOString();
  fs.writeFileSync(f.health, JSON.stringify({ cooldowns: { 'env:env-home': { until, minutes: 60 } } }));
  const placed = f.box('place', '--place', 'home-box');
  assert.equal(placed.status, 1);
  assert.match(JSON.stringify(placed.json.skipped), /swarm cooldown env:env-home/);
  const listed = f.box('list').json.machines.find((m) => m.label === 'home-box');
  assert.equal(listed.state, 'cooling');
  assert.equal(listed.cooldownUntil, until);
  assert.equal(f.box('doctor').json.machines.find((m) => m.label === 'home-box').state, 'cooling');
  // Nothing from swarm is copied into the router's own state.
  assert.equal(fs.readFileSync(path.join(f.boxes, 'state.json'), 'utf8').includes('env:env-home'), false);
});

test('report, done unreachable, cooldown and clear-cooldown keep swarm env: cooldowns in step', (t) => {
  const f = fixture(t);
  assert.equal(f.observe().json.ok, true);
  // Without a swarm health store, nothing is synced.
  assert.match(f.box('report', 'home-box', 'unreachable').json.swarmSync.skipped, /No swarm health store/);
  assert.equal(fs.existsSync(f.health), false);
  assert.equal(f.box('clear-cooldown', 'home-box').json.cleared, true);

  fs.writeFileSync(f.health, JSON.stringify({ cooldowns: {} }));
  const reported = f.box('report', 'home-box', 'unreachable', '--min-cooldown', '2h').json;
  assert.deepEqual(reported.swarmSync, { ok: true, set: ['env:home-box'], until: reported.cooldownUntil });
  assert.equal(f.readHealth().cooldowns['env:home-box'].until, reported.cooldownUntil);

  fs.writeFileSync(f.health, JSON.stringify({ cooldowns: { 'env:home-box': { until: reported.cooldownUntil }, 'env:env-home': { until: reported.cooldownUntil } } }));
  const cleared = f.box('clear-cooldown', 'home-box').json;
  assert.deepEqual(cleared.swarmSync, { ok: true, cleared: ['env:home-box', 'env:env-home'] });
  assert.deepEqual(f.readHealth().cooldowns, {});
  assert.equal(f.box('place', '--place', 'home-box').json.placement.label, 'home-box');

  const slot = f.box('place', '--place', 'home-box').json.placement.slot.id;
  const lost = f.box('done', '--slot', slot, '--outcome', 'unreachable').json;
  assert.equal(lost.swarmSync.ok, true);
  assert.equal(f.readHealth().cooldowns['env:home-box'].until, lost.cooldownUntil);

  f.box('clear-cooldown', 'home-box');
  const manual = f.box('cooldown', 'home-box', '45m').json;
  assert.equal(manual.swarmSync.ok, true);
  assert.equal(f.readHealth().cooldowns['env:home-box'].until, manual.cooldownUntil);
});

test('done appends one private history line per released slot', (t) => {
  const f = fixture(t);
  assert.equal(f.observe().json.ok, true);
  const before = Date.now();
  const placed = f.box('place', '--place', 'home-box').json;
  const slot = placed.placement.slot.id;
  assert.equal(f.box('done', '--slot', slot, '--outcome', 'ok').json.released, true);
  assert.equal(f.box('done', '--slot', slot, '--outcome', 'ok').json.released, false, 'a second done releases nothing');
  const local = f.box('place', '--place', 'local').json.placement.slot.id;
  assert.equal(f.box('done', '--slot', local, '--outcome', 'failed').json.released, true);

  const file = path.join(f.boxes, 'history.jsonl');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(Object.keys(lines[0]), ['slot', 'label', 'environmentId', 'run', 'outcome', 'placedAt', 'doneAt', 'durationMs']);
  assert.deepEqual({ ...lines[0], placedAt: null, doneAt: null, durationMs: null }, {
    slot, label: 'home-box', environmentId: 'env-home', run: null, outcome: 'ok', placedAt: null, doneAt: null, durationMs: null,
  });
  assert.ok(Date.parse(lines[0].placedAt) >= before - 1000);
  assert.equal(lines[0].durationMs, Date.parse(lines[0].doneAt) - Date.parse(lines[0].placedAt));
  assert.deepEqual([lines[1].label, lines[1].environmentId, lines[1].outcome], ['local', null, 'failed']);
});

test('status aliases list, observe accepts result/single object, and release --release-slots frees run slots', (t) => {
  const f = fixture(t);
  // Bare single record with `result` instead of `pages`
  const obs1 = f.box('observe');
  assert.equal(obs1.status, 1);
  const single = JSON.stringify({
    tool: 't3_environment_links',
    args: {},
    result: { links: [{ environmentId: 'env-home', label: 'home-box', status: 'reachable', access: 'full-access', expiresAt: '2099-01-01T00:00:00Z' }] },
  });
  const obsOk = spawnSync(process.execPath, [router, 'observe'], {
    cwd: path.join(f.dir, 'repo'),
    env: { ...process.env, HOME: f.dir, T3_BOXES_HOME: f.boxes, T3_SWARM_HOME: f.swarmHome, T3_BOXES_ACP_OBSERVE: 'off', PATH: `${path.join(f.dir, 'bin')}${path.delimiter}${process.env.PATH}` },
    input: single,
    encoding: 'utf8',
  });
  assert.equal(obsOk.status, 0, obsOk.stdout);
  assert.equal(JSON.parse(obsOk.stdout).ok, true);

  // status matches list
  const st = f.box('status').json;
  const ls = f.box('list').json;
  assert.equal(st.ok, true);
  assert.deepEqual(st.machines.map((m) => m.label), ls.machines.map((m) => m.label));

  // release --release-slots drops only that run's active slots
  assert.equal(f.observe().json.ok, true);
  const r1 = '2026-12-08T12-00-00-one-1111';
  const r2 = '2026-12-08T12-00-00-two-2222';
  assert.equal(f.box('acquire', '--run', r1, '--count', '1', '--needs', 'linux').json.ok, true);
  assert.equal(f.box('acquire', '--run', r2, '--count', '1', '--needs', 'linux').json.ok, true);
  const s1 = f.box('place', '--run', r1, '--place', 'home-box').json.placement.slot.id;
  const s2 = f.box('place', '--run', r2, '--place', 'home-box').json.placement.slot.id;
  const rel = f.box('release', '--run', r1, '--release-slots').json;
  assert.equal(rel.ok, true);
  assert.deepEqual(rel.releasedSlots, [s1]);
  const remainingSlots = f.box('status').json.slots.map((s) => s.id);
  assert.deepEqual(remainingSlots, [s2]);
});
