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

test('Mode 1 --direct placement is opt-in, requires --base, uses real refs, and disambiguates slots via --box-slot', (t) => {
  const f = fixture(t);
  setupRouter(f);

  // Plain --direct never touches box-router even when a higher-priority box is ready.
  const plain = f.swOk('pick-worker', 'balanced', '--direct', '--exclude', NOT_ON_BOX);
  assert.equal(plain.placement, undefined);
  assert.equal(plain.placedBy, undefined);
  assert.equal(routerSlots(f).length, 0);
  // It does say that a box exists, unless the caller already chose this machine.
  assert.match(plain.placementHint, /box-router advise/);
  assert.match(f.swOk('pick-workers', 'balanced', '--direct', '--read-only', '--compact').placementHint, /--place auto --base/);
  assert.equal(f.swOk('pick-worker', 'balanced', '--direct', '--place', 'local').placementHint, undefined);

  // Forgetting --run without --direct still errors with "No run found", not direct --base.
  const noRun = f.sw('pick-worker', 'balanced', '--place', 'box', '--exclude', NOT_ON_BOX);
  assert.equal(noRun.status, 1);
  assert.match(noRun.json.error, /No run found/);

  // Opt-in without --base is refused before booking.
  const noBase = f.sw('pick-worker', 'balanced', '--direct', '--place', 'box', '--exclude', NOT_ON_BOX);
  assert.equal(noBase.status, 1);
  assert.match(noBase.json.error, /--base/);
  assert.equal(routerSlots(f).length, 0);

  // Opt-in with --place box --base main places remotely without --run and with concrete refs.
  const pick1 = f.swOk('pick-worker', 'balanced', '--direct', '--place', 'box', '--base', 'main', '--exclude', NOT_ON_BOX);
  assert.equal(pick1.placedBy, 't3-box-router');
  assert.equal(pick1.placementHint, undefined);
  assert.equal(pick1.placement.environment, 'home-box');
  assert.equal(pick1.placement.remote, true);
  assert.equal(pick1.target.environmentId, 'env-home');
  assert.equal(pick1.target.projectId, 'project-1');
  assert.match(pick1.briefAddendum, /origin\/main/);
  assert.doesNotMatch(pick1.briefAddendum, /<branch>|<worker-branch>/);
  const model1 = `${pick1.provider}:${pick1.model}`;

  // Second remote pick on the same model (force same provider/model by excluding all others if needed via another direct pick).
  const pick2 = f.swOk('pick-worker', 'balanced', '--direct', '--place', 'box', '--base', 'main', '--exclude', NOT_ON_BOX);
  const slot1 = pick1.placement.slot.id;
  const slot2 = pick2.placement.slot.id;
  assert.notEqual(slot1, slot2);
  assert.equal(routerSlots(f).length, 2);
  assert.ok(f.readHealth().directSlots.every((s) => typeof s.expiresAt === 'string'));

  // A local direct report for the same model (no --box-slot) MUST NOT steal a running remote slot.
  const localRep = f.swOk('report', '--direct', '--model', model1, '--outcome', 'done');
  assert.equal(localRep.waveReleased, undefined);
  assert.equal(localRep.routerReleased, undefined);
  assert.equal(routerSlots(f).length, 2);

  // Reporting with --box-slot releases ONLY that slot (and keeps waveReleased undefined).
  const rep2 = f.swOk('report', '--direct', '--model', `${pick2.provider}:${pick2.model}`, '--box-slot', slot2, '--outcome', 'done');
  assert.equal(rep2.waveReleased, undefined);
  assert.equal(rep2.routerReleased.slot, slot2);
  assert.equal(rep2.routerReleased.outcome, 'ok');
  assert.equal(rep2.routerReleased.released, true);
  const remainingSlotIds = Object.keys(JSON.parse(fs.readFileSync(path.join(f.boxes, 'state.json'), 'utf8')).slots);
  assert.deepEqual(remainingSlotIds, [slot1]);

  // --no-router-done skips box-router done and gives the manual hint; then unavailable/quota also release by --box-slot.
  const noDone = f.swOk('report', '--direct', '--model', model1, '--box-slot', slot1, '--outcome', 'done', '--no-router-done');
  assert.equal(noDone.routerReleased, undefined);
  assert.match(noDone.next, new RegExp(`box-router done --slot ${slot1}`));
  assert.equal(routerSlots(f).length, 1);

  const rep1 = f.swOk('report', '--direct', '--model', model1, '--box-slot', slot1, '--outcome', 'unavailable');
  assert.equal(rep1.routerReleased.slot, slot1);
  assert.equal(rep1.routerReleased.outcome, 'failed');
  assert.equal(routerSlots(f).length, 0);
  assert.deepEqual(f.readHealth().directSlots, []);
});

test('Mode 1 --direct hard constraints fail cleanly, soft --place auto falls back without leaks, and directSlots expire', (t) => {
  const f = fixture(t);
  setupRouter(f, { maxConcurrent: 1 });

  // Hard constraints fail cleanly with nothing booked: unmet --needs, unknown label, invalid --base, multi-worker --branch.
  for (const args of [
    ['pick-worker', 'balanced', '--direct', '--needs', 'nonexistent-tag', '--base', 'main', '--exclude', NOT_ON_BOX],
    ['pick-worker', 'balanced', '--direct', '--place', 'no-such-box', '--base', 'main', '--exclude', NOT_ON_BOX],
    ['pick-worker', 'balanced', '--direct', '--place', 'box', '--base', 'bad..ref', '--exclude', NOT_ON_BOX],
    ['pick-workers', 'balanced', 'fast', '--direct', '--place', 'box', '--base', 'main', '--branch', 'one-branch', '--exclude', NOT_ON_BOX],
  ]) {
    const r = f.sw(...args);
    assert.equal(r.status, 1, `expected failure for ${args.join(' ')}: ${r.stdout}`);
    assert.equal(routerSlots(f).length, 0);
  }

  // Multi-spec rollback: 1-slot box fails on 2nd spec under hard --place box and rolls back the 1st slot.
  const rollbackRes = f.sw('pick-workers', 'balanced', 'balanced', '--direct', '--place', 'box', '--base', 'main', '--exclude', NOT_ON_BOX);
  assert.equal(rollbackRes.status, 1);
  assert.equal(rollbackRes.json.status, 'placement_failed');
  assert.equal(routerSlots(f).length, 0);

  // Fill the single box slot, then hard --place box fails while soft --place auto falls back to local cleanly.
  const booked = f.swOk('pick-worker', 'balanced', '--direct', '--place', 'box', '--base', 'main', '--exclude', NOT_ON_BOX);
  assert.equal(routerSlots(f).length, 1);
  assert.equal(f.sw('pick-worker', 'balanced', '--direct', '--place', 'box', '--base', 'main', '--exclude', NOT_ON_BOX).status, 1);

  const softAuto = f.swOk('pick-worker', 'balanced', '--direct', '--place', 'auto', '--base', 'main', '--exclude', NOT_ON_BOX);
  assert.equal(softAuto.placement, undefined);
  assert.ok(softAuto.placementFallback);
  assert.equal(routerSlots(f).length, 1, 'local fallback slot must be released immediately');

  // --read-only with --needs (not pinned) stays local; pinned --place box with --read-only works once slot frees.
  const roLocal = f.swOk('pick-worker', 'heavy:high', '--direct', '--read-only', '--needs', 'linux', '--exclude', NOT_ON_BOX);
  assert.equal(roLocal.placement, undefined);
  assert.equal(roLocal.readOnly, true);

  // Quota report with --box-slot releases the router slot too.
  const qRep = f.swOk('report', '--direct', '--model', `${booked.provider}:${booked.model}`, '--box-slot', booked.placement.slot.id, '--outcome', 'quota', '--reset', '10m');
  assert.equal(qRep.routerReleased.slot, booked.placement.slot.id);
  assert.equal(routerSlots(f).length, 0);

  const roBox = f.swOk('pick-worker', 'heavy:high', '--direct', '--read-only', '--place', 'box', '--base', 'main', '--exclude', NOT_ON_BOX);
  assert.equal(roBox.placement.environment, 'home-box');
  assert.match(roBox.briefAddendum, /--detach/);

  // Expired directSlots entries are pruned by expiresAt.
  f.editHealth((h) => {
    for (const s of h.directSlots) s.expiresAt = new Date(Date.now() - 1000).toISOString();
  });
  f.swOk('report', '--direct', '--model', `${roBox.provider}:${roBox.model}`, '--box-slot', roBox.placement.slot.id, '--outcome', 'done');
  assert.deepEqual(f.readHealth().directSlots, []);
  assert.equal(routerSlots(f).length, 0);

  // Soft --place auto on needsObservation falls back to local instead of hard-failing.
  const statePath = path.join(f.boxes, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.observations = {};
  delete state.discovered;
  fs.writeFileSync(statePath, JSON.stringify(state));
  const obsFallback = f.swOk('pick-worker', 'balanced', '--direct', '--place', 'auto', '--base', 'main', '--exclude', NOT_ON_BOX);
  assert.equal(obsFallback.placement, undefined);
  assert.ok(obsFallback.placementFallback?.needsObservation);
  assert.equal(routerSlots(f).length, 0);
});
