import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, initRun, setupRouter, routerSlots } from './helpers.mjs';

const NOT_ON_BOX = 'antigravity,acpRegistry_cline'; // providers the test box doesn't have signed in
const box1 = { label: 'box-1', environmentId: 'env-1', projects: { 'github.com/owner/repo': 'proj-1' } };

function writeRouterState(f, state) {
  fs.writeFileSync(path.join(f.boxes, 'state.json'), JSON.stringify({ version: 1, observations: {}, health: {}, leases: {}, slots: {}, ...state }));
}

test('a box the router has cooled down is skipped by swarm placement too (one cooldown store)', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  f.swOk('boxes', 'register', '--run', run, JSON.stringify([box1]));
  const until = new Date(Date.now() + 3_600_000).toISOString();
  writeRouterState(f, { health: { 'box-1': { failures: 1, cooldownUntil: until } } });

  for (let i = 0; i < 4; i++) {
    const pick = f.swOk('pick-worker', 'fast', '--run', run, '--force-wave');
    assert.equal(pick.placement.environment, 'local');
    assert.deepEqual(pick.placement.skipped, [{ environment: 'box-1', reason: 'router-cooldown:box-1' }]);
  }
  const status = f.swOk('status', '--run', run);
  assert.equal(status.boxes.machines.find((m) => m.label === 'box-1').cooldown, 'router-cooldown:box-1');

  const cleared = f.swOk('clear-cooldown', 'env:box-1');
  assert.equal(cleared.routerCooldown.until, until);
  assert.match(cleared.warnings[0], /box-router clear-cooldown box-1/);

  // once the router's cooldown has passed, the box takes work again
  writeRouterState(f, { health: { 'box-1': { failures: 0, cooldownUntil: new Date(Date.now() - 1000).toISOString() } } });
  const envs = new Set();
  for (let i = 0; i < 4; i++) envs.add(f.swOk('pick-worker', 'fast', '--run', run, '--force-wave').placement.environment);
  assert.deepEqual([...envs].sort(), ['box-1', 'local']);
});

test('swarm works with no router home at all', (t) => {
  const f = fixture(t);
  fs.rmSync(f.boxes, { recursive: true, force: true });
  const run = initRun(f);
  f.swOk('boxes', 'register', '--run', run, JSON.stringify([box1]));
  assert.equal(f.swOk('pick-worker', 'fast', '--run', run).ok, true);
  assert.equal(f.swOk('cooldown', 'env:box-1', '10m').ok, true);
  assert.equal(f.swOk('clear-cooldown', 'env:box-1').warnings, undefined);
});

test('stale env credits are pruned to the boxes some run still has', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  f.swOk('boxes', 'register', '--run', run, JSON.stringify([box1]));
  f.editHealth((h) => { h.credits.envs = { local: 0, 'old-box': 5 }; });
  f.swOk('pick-worker', 'fast', '--run', run);
  assert.deepEqual(Object.keys(f.readHealth().credits.envs).sort(), ['box-1', 'local']);
});

test('with a router lease, unpinned picks are booked through box-router place', (t) => {
  const f = fixture(t);
  setupRouter(f);
  const run = initRun(f);
  assert.equal(f.box('acquire', '--run', run, '--count', '1', '--needs', 'linux').json.ok, true);

  const pick = f.swOk('pick-worker', 'balanced', '--run', run, '--exclude', NOT_ON_BOX);
  assert.equal(pick.placedBy, 't3-box-router');
  assert.equal(pick.placement.via, 't3-box-router');
  assert.equal(pick.placement.environment, 'home-box');
  assert.equal(pick.placement.remote, true);
  assert.equal(pick.target.environmentId, 'env-home');
  assert.equal(pick.target.projectId, 'project-1');
  assert.match(pick.briefAddendum, new RegExp(`origin/swarm/${run}`));
  assert.equal(pick.waveSlot, pick.placement.slot.id);
  assert.match(pick.ledgerRow, /place:home-box/);
  const slots = routerSlots(f);
  assert.equal(slots.length, 1);
  assert.equal(slots[0].run, run);
  assert.equal(pick.wave.localInFlight, 0, 'box placements are bounded by router slots, not the local cap');

  // a pinned label is honoured as already placed: no second booking (Level 0 flow)
  const local = f.swOk('pick-worker', 'balanced', '--run', run, '--place', 'local');
  assert.equal(local.placedBy, undefined);
  assert.equal(routerSlots(f).length, 1);

  // report frees the wave entry AND auto-releases the box-router booking by the router slot id
  const rep = f.swOk('report', '--run', run, '--slot', pick.waveSlot, '--model', `${pick.provider}:${pick.model}`, '--outcome', 'done');
  assert.equal(rep.waveReleased.environment, 'home-box');
  assert.equal(rep.routerReleased.slot, pick.waveSlot);
  assert.equal(rep.routerReleased.outcome, 'ok');
  assert.equal(rep.routerReleased.released, true);
  assert.equal(routerSlots(f).length, 0, 'router slot was auto-released by swarm report');

  // --no-router-done keeps the manual box-router done hint instead
  const pick2 = f.swOk('pick-worker', 'balanced', '--run', run, '--exclude', NOT_ON_BOX);
  assert.equal(routerSlots(f).length, 1);
  const rep2 = f.swOk('report', '--run', run, '--slot', pick2.waveSlot, '--outcome', 'done', '--no-router-done');
  assert.equal(rep2.routerReleased, undefined);
  assert.match(rep2.next, new RegExp(`box-router done --slot ${pick2.waveSlot}`));
  assert.equal(routerSlots(f).length, 1);
});

test('a wave the router can\'t fully place books nothing (earlier slots are rolled back)', (t) => {
  const f = fixture(t);
  setupRouter(f, { maxConcurrent: 1 });
  const run = initRun(f);
  f.box('acquire', '--run', run, '--count', '1', '--needs', 'linux');
  const r = f.sw('pick-workers', 'balanced', 'balanced', '--run', run, '--place', 'box', '--exclude', NOT_ON_BOX);
  assert.equal(r.status, 1);
  assert.equal(r.json.status, 'placement_failed');
  assert.match(r.json.error, /box-router couldn't place/);
  assert.ok(Array.isArray(r.json.skipped));
  assert.equal(routerSlots(f).length, 0, 'the first booking was released');
  assert.equal(f.readHealth().activeWaves?.[run], undefined);
});

test('--read-only is forwarded to box-router and returns a detached no-push handoff', (t) => {
  const f = fixture(t);
  setupRouter(f);
  const run = initRun(f);
  f.box('acquire', '--run', run, '--count', '1', '--needs', 'linux');
  const pick = f.swOk('pick-worker', 'heavy:high', '--run', run, '--read-only', '--exclude', NOT_ON_BOX);
  assert.equal(pick.readOnly, true);
  assert.equal(pick.placedBy, 't3-box-router');
  assert.match(pick.briefAddendum, /--detach/);
  assert.doesNotMatch(pick.briefAddendum, /push your branch/i);
});

test('needsObservation from box-router is surfaced instead of falling back to the even spread', (t) => {
  const f = fixture(t);
  setupRouter(f);
  const run = initRun(f);
  f.box('acquire', '--run', run, '--count', '1', '--needs', 'linux');
  const statePath = path.join(f.boxes, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.observations = {};
  delete state.discovered;
  fs.writeFileSync(statePath, JSON.stringify(state));
  const r = f.sw('pick-worker', 'balanced', '--run', run, '--place', 'box', '--exclude', NOT_ON_BOX);
  assert.equal(r.status, 1);
  assert.equal(r.json.status, 'needs_observation', r.stdout);
  assert.equal(r.json.needsObservation.observe, 'box-router observe');
  assert.ok(r.json.needsObservation.calls.some((c) => c.tool === 't3_environment_links'));
  assert.equal(r.json.placement, undefined);
  assert.equal(routerSlots(f).length, 0);
});

test('pick-workers forwards --needs/--prefers, batch report auto-releases slots, and finish auto-releases the lease', (t) => {
  const f = fixture(t);
  setupRouter(f);
  const run = initRun(f);
  assert.equal(f.box('acquire', '--run', run, '--count', '1', '--needs', 'linux').json.ok, true);

  // --needs macos forces local even when home-box is higher priority; --needs linux lands on home-box
  const localPick = f.swOk('pick-worker', 'balanced', '--run', run, '--needs', 'macos', '--exclude', NOT_ON_BOX);
  assert.equal(localPick.placement.environment, 'local');
  const boxWave = f.swOk('pick-workers', 'balanced', 'fast', '--run', run, '--needs', 'linux', '--compact', '--exclude', NOT_ON_BOX);
  assert.equal(boxWave.picks.length, 2);
  assert.equal(boxWave.workerBrief, undefined, '--compact omits workerBrief');
  assert.equal(boxWave.picks[0].candidates, undefined, '--compact strips candidates');
  assert.ok(boxWave.picks.every((p) => p.placement.environment === 'home-box'));
  assert.equal(routerSlots(f).length, 3);

  // Batch report resolves models from the wave AND auto-releases router bookings
  const [p1, p2] = boxWave.picks;
  const batchRep = f.swOk('report', '--run', run, `${p1.waveSlot}=done`, `${p2.waveSlot}=blocked`);
  assert.equal(batchRep.count, 2);
  assert.equal(batchRep.results[0].routerReleased.outcome, 'ok');
  assert.equal(batchRep.results[1].routerReleased.outcome, 'failed');
  assert.equal(routerSlots(f).length, 1, 'both box slots released; only the local slot remains');

  // finish auto-releases the run's router lease AND leftover slots
  const fin = f.swOk('finish', run, '--force');
  assert.equal(fin.routerRelease.ok, true);
  assert.deepEqual(fin.routerRelease.releasedSlots, [localPick.waveSlot]);
  assert.equal(routerSlots(f).length, 0);
  const st = f.box('status').json;
  assert.equal(st.leases.length, 0);
});
