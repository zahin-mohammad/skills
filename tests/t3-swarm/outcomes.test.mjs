import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './helpers.mjs';
import { applyOutcome, decayFactor, decayTable } from '../../skills/t3-swarm/scripts/swarm-outcomes.mjs';

const SONNET = 'claudeAgent:claude-sonnet-5-6';

test('decayFactor: streaks of 2+ blocked halve per step up to 3, block rate >= 30% gives 0.25, floor 0.1', () => {
  let r = null;
  r = applyOutcome(r, 'blocked');
  assert.equal(decayFactor(r).factor, 1);
  r = applyOutcome(r, 'blocked');
  assert.equal(decayFactor(r).factor, 0.25);
  r = applyOutcome(r, 'blocked');
  assert.equal(decayFactor(r).factor, 0.125);
  r = applyOutcome(r, 'blocked');
  assert.equal(decayFactor(r).factor, 0.125, 'capped at 3 steps');
  r = applyOutcome(r, 'done');
  assert.equal(r.streakBlocked, 0);
  // 4 blocked / 5 attempts is still >= 30%
  assert.equal(decayFactor(r).factor, 0.25);
  for (let i = 0; i < 6; i++) r = applyOutcome(r, 'done');
  assert.equal(decayFactor(r).factor, 0.25, '4 blocked of 11 is 36%');
  for (let i = 0; i < 3; i++) r = applyOutcome(r, 'done');
  assert.equal(decayFactor(r).factor, 1, '4 blocked of 14 is under 30%');
  assert.equal(decayFactor(null).factor, 1);
});

test('decayFactor rate rule needs 3 blocked and a 30% rate; quota never counts as blocked', () => {
  const rec = { done: 7, blocked: 3, quota: 5, streakBlocked: 0 };
  assert.equal(decayFactor(rec).factor, 0.25); // 3/10
  assert.equal(decayFactor({ done: 8, blocked: 3 }).factor, 1); // 3/11 < 30%
  assert.equal(decayFactor({ done: 0, blocked: 2, streakBlocked: 0 }).factor, 1);
  let q = applyOutcome(applyOutcome(null, 'blocked'), 'quota');
  q = applyOutcome(q, 'blocked');
  assert.equal(q.streakBlocked, 2, 'quota leaves the streak alone');
  assert.deepEqual(Object.keys(decayTable({ a: q, b: { done: 1 } })), ['a']);
});

test('report records outcomes in health.json and history.jsonl (mode 600)', (t) => {
  const f = fixture(t);
  const a = f.swOk('report', '--model', SONNET, '--outcome', 'done', '--reason', 'tests pass');
  assert.deepEqual({ done: a.stats.done, blocked: a.stats.blocked, streak: a.stats.streakBlocked }, { done: 1, blocked: 0, streak: 0 });
  f.swOk('report', '--model', SONNET, '--outcome', 'blocked');
  const h = f.readHealth().outcomes[SONNET];
  assert.equal(h.lastOutcome, 'blocked');
  assert.equal(h.streakBlocked, 1);

  const history = path.join(f.swarmHome, 'history.jsonl');
  const lines = fs.readFileSync(history, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.model, l.outcome]), [[SONNET, 'done'], [SONNET, 'blocked']]);
  assert.equal(lines[0].reason, 'tests pass');
  assert.equal(fs.statSync(history).mode & 0o777, 0o600);

  const unknown = f.swOk('report', '--model', 'nope:model-x', '--outcome', 'done');
  assert.ok(unknown.warnings.some((w) => /not a configured/.test(w)));
  assert.equal(f.sw('report', '--model', SONNET, '--outcome', 'meh').status, 1);
  assert.equal(f.sw('report', '--outcome', 'done').status, 1);
});

test('consecutive BLOCKED outcomes decay a worker\'s weight; DONE resets the streak', (t) => {
  const f = fixture(t);
  const before = f.swOk('pick-worker', 'balanced');
  assert.equal(before.candidates.find((c) => c.model === 'claude-sonnet-5-6').weight, 10);

  f.swOk('report', '--model', SONNET, '--outcome', 'blocked');
  const two = f.swOk('report', '--model', SONNET, '--outcome', 'blocked');
  assert.equal(two.outcomeDecay.factor, 0.25);

  const after = f.swOk('pick-worker', 'balanced');
  const sonnet = after.candidates.find((c) => c.model === 'claude-sonnet-5-6');
  assert.equal(sonnet.weight, 2.5);
  assert.equal(sonnet.decay, 0.25);
  assert.equal(after.outcomeDecay[SONNET].factor, 0.25);
  assert.deepEqual(f.swOk('doctor').outcomeDecay[SONNET].reasons, ['2 blocked in a row']);

  // a decayed model gets proportionally less work: 2.5 / (2.5 + 5 + 1 + 0.5)
  const wave = f.swOk('pick-workers', ...Array(18).fill('balanced'), '--force-wave');
  const sonnetPicks = wave.picks.filter((p) => p.model === 'claude-sonnet-5-6').length;
  assert.ok(sonnetPicks >= 4 && sonnetPicks <= 6, `sonnet got ${sonnetPicks} of 18`);

  const done = f.swOk('report', '--model', SONNET, '--outcome', 'done');
  assert.equal(done.stats.streakBlocked, 0);
  assert.equal(done.outcomeDecay, undefined);
  assert.equal(f.swOk('pick-worker', 'balanced').candidates.find((c) => c.model === 'claude-sonnet-5-6').weight, 10);
});

test('clear-outcomes resets one model or all of them', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) f.swOk('report', '--model', SONNET, '--outcome', 'blocked');
  f.swOk('report', '--model', 'codex:gpt-6.1-terra', '--outcome', 'done');
  const one = f.swOk('clear-outcomes', SONNET);
  assert.deepEqual(one.cleared, [SONNET]);
  assert.deepEqual(one.remaining, ['codex:gpt-6.1-terra']);
  assert.deepEqual(f.swOk('doctor').outcomeDecay, {});
  assert.deepEqual(f.swOk('clear-outcomes').cleared, ['codex:gpt-6.1-terra']);
  assert.deepEqual(f.readHealth().outcomes, {});
});
