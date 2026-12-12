import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, initRun } from './helpers.mjs';

test('every pick carries a ready-made ledgerRow with model, tier and placement', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  const one = f.swOk('pick-worker', 'fast:low', '--run', run);
  assert.match(one.ledgerRow, /^- \[ \] <task> \| fast:low \| [A-Za-z]+:[^ ]+ \| place:local \| slot:[0-9a-f]{8} \| taskId:<taskId> \| branch@sha \| loops:0 \| pending$/);
  assert.ok(one.ledgerRow.includes(`| ${one.provider}:${one.model} |`));
  assert.ok(one.ledgerRow.includes(`slot:${one.waveSlot}`));
  const many = f.swOk('pick-workers', 'balanced', 'heavy:high', '--run', run);
  assert.deepEqual(many.picks.map((p) => p.ledgerRow.split(' | ')[1]), ['balanced:medium', 'heavy:high']);
  // without a run there's no wave, but the row is still there
  const solo = f.swOk('pick-worker', 'balanced');
  assert.match(solo.ledgerRow, /place:local/);
  assert.equal(solo.wave, undefined);
});

test('the wave cap holds across calls until picks are reported; --force-wave overrides it', (t) => {
  const f = fixture(t); // maxParallelWorkers 4
  const run = initRun(f);
  const first = f.swOk('pick-workers', 'balanced', 'balanced', 'fast', '--run', run);
  assert.deepEqual(first.wave, { key: run, cap: 4, localInFlight: 3 });
  f.swOk('pick-worker', 'fast', '--run', run);

  const over = f.sw('pick-worker', 'balanced', '--run', run);
  assert.equal(over.status, 1);
  assert.equal(over.json.status, 'wave_cap');
  assert.equal(over.json.inFlight.length, 4);
  assert.match(over.json.hint, /report --run .* --slot <waveSlot>/);
  assert.match(over.json.hint, /--force-wave/);
  assert.equal(f.readHealth().activeWaves[run].length, 4, 'a refused pick records nothing');

  // reporting by --slot frees exactly that pick
  const done = f.swOk('report', '--run', run, '--slot', first.picks[0].waveSlot, '--model', `${first.picks[0].provider}:${first.picks[0].model}`, '--outcome', 'done');
  assert.equal(done.waveReleased.id, first.picks[0].waveSlot);
  const refill = f.swOk('pick-worker', 'balanced', '--run', run);
  assert.equal(refill.wave.localInFlight, 4);

  // reporting by --model frees that model's oldest pick
  const p = first.picks[1];
  assert.equal(f.swOk('report', '--run', run, '--model', `${p.provider}:${p.model}`, '--outcome', 'blocked').waveReleased.model, `${p.provider}:${p.model}`);

  const forced = f.swOk('pick-workers', 'fast', 'fast', '--run', run, '--force-wave');
  assert.equal(forced.wave.forced, true);
  assert.equal(forced.wave.localInFlight, 5);
});

test('a batch larger than the cap is refused for a run without --force-wave', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  const r = f.sw('pick-workers', 'fast', 'fast', 'fast', 'fast', 'fast', '--run', run);
  assert.equal(r.status, 1);
  assert.equal(r.json.status, 'wave_cap');
  assert.equal(f.swOk('pick-workers', 'fast', 'fast', 'fast', 'fast', 'fast', '--run', run, '--force-wave').count, 5);
  // without a run the old per-call check still applies
  assert.match(f.sw('pick-workers', 'fast', 'fast', 'fast', 'fast', 'fast').json.error, /exceeding maxParallelWorkers/);
});

test('a run can fill a wider worker pool without changing the configured cap', (t) => {
  const f = fixture(t, { config: (config) => { config.defaults.maxParallelWorkers = 2; } });
  const { runId, maxParallelWorkers } = f.swOk('init', 'wide', '--max-parallel', '5');
  assert.equal(maxParallelWorkers, 5);
  const picks = f.swOk('pick-workers', ...Array(4).fill('fast'), '--run', runId);
  assert.equal(picks.wave.cap, 5);
  assert.equal(f.sw('pick-workers', 'fast', 'fast', '--run', runId).json.localAvailable, 1);
  assert.equal(f.swOk('pick-worker', 'fast', '--run', runId).wave.localInFlight, 5);
  assert.equal(f.sw('pick-workers', 'fast', 'fast', 'fast').status, 1);
  assert.match(f.sw('init', 'invalid', '--max-parallel', '2.5').json.error, /positive integer/);
});

test('rolling refills count existing picks against the soft provider session limit', (t) => {
  const f = fixture(t, { config: (config) => { config.weights.maxSessionsPerBucket = 1; } });
  const run = initRun(f);
  const first = f.swOk('pick-worker', 'fast', '--run', run);
  assert.equal(first.bucket, 'claudeAgent');
  const refill = f.swOk('pick-worker', 'fast', '--run', run);
  assert.equal(refill.bucket, 'codex');
  assert.ok(!refill.candidates.some((candidate) => candidate.bucket === first.bucket));
});

test('workstreams use all of the run cap without exceeding it', (t) => {
  const f = fixture(t);
  const { streams } = f.swOk('init', 'split', '--max-parallel', '5', '--streams', 'ios,android');
  assert.deepEqual(streams.map(({ maxParallel }) => maxParallel), [3, 2]);
  const invalid = f.sw('init', 'split', '--max-parallel', '1', '--streams', 'ios,android');
  assert.match(invalid.json.error, /at least one worker per workstream/);
});

test('workstream waves use the stream ledger\'s maxParallel and their own key', (t) => {
  const f = fixture(t);
  const run = initRun(f, 'streams', '--streams', 'ios,android'); // 4 total -> 2 per stream
  const ios = f.swOk('pick-workers', 'fast', 'fast', '--run', run, '--stream', 'ios');
  assert.deepEqual(ios.wave, { key: `${run}#ios`, cap: 2, localInFlight: 2 });
  assert.equal(f.sw('pick-worker', 'fast', '--run', run, '--stream', 'ios').json.status, 'wave_cap');
  assert.equal(f.swOk('pick-worker', 'fast', '--run', run, '--stream', 'android').wave.localInFlight, 1);
  // --slot ids are unique: a report with --run only still finds the workstream's pick
  const rel = f.swOk('report', '--run', run, '--slot', ios.picks[0].waveSlot, '--model', `${ios.picks[0].provider}:${ios.picks[0].model}`, '--outcome', 'done');
  assert.equal(rel.waveReleased.waveKey, `${run}#ios`);
  assert.equal(f.readHealth().activeWaves[`${run}#ios`].length, 1);
  f.swOk('pick-worker', 'fast', '--run', run, '--stream', 'ios');
  // the stream is also found from the swarm/<run>--<stream> branch
  f.git('switch', '-q', '-c', `swarm/${run}--android`);
  const fromBranch = f.swOk('pick-worker', 'fast');
  assert.equal(fromBranch.wave.key, `${run}#android`);
  assert.equal(fromBranch.wave.localInFlight, 2);
});

test('in-flight wave picks expire after 2 hours', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  f.swOk('pick-workers', 'fast', 'fast', 'fast', 'fast', '--run', run);
  f.editHealth((h) => { for (const w of h.activeWaves[run]) w.at = new Date(Date.now() - 121 * 60_000).toISOString(); });
  assert.equal(f.swOk('pick-worker', 'fast', '--run', run).wave.localInFlight, 1);
});

test('direct picks and reports leave a live run on the same branch untouched', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  f.git('switch', '-qc', 'swarm/' + run);
  const original = f.swOk('pick-worker', 'balanced');
  assert.equal(original.run, run);
  const model = original.provider + ':' + original.model;
  const direct = f.swOk('pick-workers', '--direct', 'balanced', 'fast', '--compact');
  assert.equal(direct.run, undefined);
  assert.equal(direct.wave, undefined);
  assert.equal(direct.picks.length, 2);
  const report = f.swOk('report', '--direct', '--model', model, '--outcome', 'done');
  assert.equal(report.waveReleased, undefined);
  assert.equal(report.stats.done, 1);
  for (const args of [['--slot', original.waveSlot], [original.waveSlot + '=done'], ['--batch', '[]']]) {
    assert.equal(f.sw('report', '--direct', ...args).status, 1);
  }
  assert.equal(f.sw('pick-worker', '--direct', '--run', run).status, 1);
  assert.deepEqual(f.readHealth().activeWaves[run].map(w => w.id), [original.waveSlot]);
});
