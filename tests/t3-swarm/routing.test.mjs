import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';

const count = (picks) => picks.reduce((m, p) => ({ ...m, [p.model]: (m[p.model] || 0) + 1 }), {});
const wave = (n, spec = 'balanced') => Array.from({ length: n }, () => spec);

test('SWRR gives each bucket work in proportion to its weight over one period', (t) => {
  const f = fixture(t);
  // balanced: claudeAgent 10, codex 5, antigravity 1, cline-pass 0.5 -> period of 33 picks
  const res = f.swOk('pick-workers', ...wave(33), '--force-wave');
  assert.deepEqual(count(res.picks), {
    'claude-sonnet-5-5': 20,
    'gpt-6.1-terra': 10,
    'gemini-4-argon': 2,
    'cline-pass/glm-5.3': 1,
  });
  // credits persist across calls: the next call continues the same rotation
  const next = f.swOk('pick-workers', ...wave(33), '--force-wave');
  assert.equal(count(next.picks)['claude-sonnet-5-5'], 20);
});

test('--avoid scales the avoided bucket by leadBucketMultiplier instead of excluding it', (t) => {
  const f = fixture(t);
  // claudeAgent 10 x 0.5 = 5: shares become 5/5/1/0.5 -> period of 23 picks
  const res = f.swOk('pick-workers', ...wave(23), '--force-wave', '--avoid', 'claudeAgent');
  assert.deepEqual(count(res.picks), {
    'claude-sonnet-5-5': 10,
    'gpt-6.1-terra': 10,
    'gemini-4-argon': 2,
    'cline-pass/glm-5.3': 1,
  });
  const sonnet = res.picks.find((p) => p.model === 'claude-sonnet-5-5');
  assert.equal(sonnet.onAvoidedBucket, true);
  assert.equal(sonnet.weight, 5);
});

test('maxDepth caps keep a model out of deeper picks', (t) => {
  const f = fixture(t);
  const medium = f.swOk('pick-worker', 'balanced:medium');
  assert.ok(medium.candidates.some((c) => c.model === 'cline-pass/glm-5.3'));
  const high = f.swOk('pick-worker', 'balanced:high');
  assert.ok(!high.candidates.some((c) => c.model === 'cline-pass/glm-5.3'));
  assert.equal(high.target.options.effort ?? high.target.options.reasoningEffort ?? high.target.options.thought_level, 'high');
});

test('cooldown keys match provider:model, bare model, bucket and quoted globs', (t) => {
  const f = fixture(t);
  const glob = f.swOk('cooldown', 'claudeAgent:claude-*', '1h', '--broad');
  assert.deepEqual(glob.affects.map((a) => a.model).sort(), ['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  const bare = f.swOk('cooldown', 'gpt-6.1-terra', '30m');
  assert.deepEqual(bare.affects.map((a) => a.model), ['gpt-6.1-terra']);
  const pick = f.swOk('pick-worker', 'balanced');
  assert.ok(!pick.candidates.some((c) => c.model === 'claude-sonnet-5-5' || c.model === 'gpt-6.1-terra'));
  const bucket = f.swOk('cooldown', 'cline-pass', '2h');
  assert.deepEqual(bucket.affects.map((a) => a.model), ['cline-pass/glm-5.3']);
  assert.equal(f.swOk('pick-worker', 'balanced').model, 'gemini-4-argon');
  f.swOk('clear-cooldown', 'all');
  assert.equal(f.swOk('pick-worker', 'balanced').candidates.length, 4);
});

test('--exclude takes the same key forms as cooldowns', (t) => {
  const f = fixture(t);
  const pick = f.swOk('pick-worker', 'balanced', '--exclude', 'claudeAgent,codex:gpt-6.1-terra');
  assert.deepEqual(pick.candidates.map((c) => c.model).sort(), ['cline-pass/glm-5.3', 'gemini-4-argon']);
});

test('singleBucket flags a router collapsed onto one real quota bucket', (t) => {
  const f = fixture(t);
  const healthy = f.swOk('pick-worker', 'balanced');
  assert.equal(healthy.singleBucket, undefined);
  assert.equal(f.swOk('pick-lead').singleBucket, undefined);

  f.swOk('cooldown', 'codex', '1h', '--broad');
  f.swOk('cooldown', 'antigravity', '1h', '--broad');
  // claudeAgent (10) plus cline-pass (0.5): the tiny bucket doesn't count as a second real bucket
  const worker = f.swOk('pick-worker', 'balanced');
  assert.equal(worker.singleBucket, true);
  assert.match(worker.singleBucketWarning, /claudeAgent/);
  assert.match(worker.singleBucketWarning, /--avoid is a no-op/);
  assert.match(worker.singleBucketWarning, /Mode 1 or solo/);

  const workers = f.swOk('pick-workers', 'balanced', 'fast');
  assert.equal(workers.singleBucket, true);
  assert.ok(workers.picks.every((p) => p.singleBucket === true));

  const lead = f.swOk('pick-lead');
  assert.equal(lead.bucket, 'claudeAgent');
  assert.equal(lead.singleBucket, true);
  assert.match(lead.singleBucketWarning, /Lead and worker/);
});

test('singleBucket stays off while a second bucket of weight >= 1 is eligible', (t) => {
  const f = fixture(t);
  f.swOk('cooldown', 'codex', '1h', '--broad');
  const pick = f.swOk('pick-worker', 'balanced'); // claudeAgent 10 + antigravity 1 + cline-pass 0.5
  assert.equal(pick.singleBucket, undefined);
  assert.deepEqual(pick.eligibleBuckets.sort(), ['antigravity', 'claudeAgent']);
});

test('a cooldown key that blocks several models needs --broad', (t) => {
  const f = fixture(t);
  const refused = f.sw('cooldown', 'antigravity', '7d', '--reason', 'Individual quota reached (gemini-4-neon)');
  assert.equal(refused.status, 1);
  assert.equal(refused.json.ok, false);
  assert.match(refused.json.error, /would block \d+ models/);
  assert.ok(refused.json.affects.length > 1);
  assert.equal(f.readHealth().cooldowns?.antigravity, undefined);

  // One model, or an env, needs no flag; the broad key goes through once confirmed.
  f.swOk('cooldown', 'antigravity:gemini-4-argon', '1h');
  f.swOk('cooldown', 'env:box-1', '10m');
  const broad = f.swOk('cooldown', 'antigravity', '1h', '--broad');
  assert.ok(broad.affects.length > 1);
});

test('depth-cap exhaustion (balanced:high) falls back cleanly to heavy:high or balanced:medium unless --strict', (t) => {
  const f = fixture(t);
  // Cool down every high-capable balanced model (leaving only cline-pass/glm-5.3 which has maxDepth: medium)
  f.swOk('cooldown', 'claudeAgent:claude-sonnet-5-5', '1h');
  f.swOk('cooldown', 'codex:gpt-6.1-terra', '1h');
  f.swOk('cooldown', 'antigravity:gemini-4-argon', '1h');

  // Escalates tier to heavy:high instead of crashing
  const escalated = f.swOk('pick-worker', 'balanced:high');
  assert.equal(escalated.requested, 'balanced:high');
  assert.equal(escalated.tier, 'heavy');
  assert.equal(escalated.depth, 'high');
  assert.equal(escalated.fallback.from, 'balanced:high');
  assert.equal(escalated.fallback.to, 'heavy:high');

  // --strict refuses the fallback
  const strict = f.sw('pick-worker', 'balanced:high', '--strict');
  assert.equal(strict.status, 1);
  assert.match(strict.json.error, /No eligible worker for balanced:high/);

  // If heavy is also unavailable, clamps depth to balanced:medium
  f.swOk('cooldown', 'claudeAgent:claude-opus-5-5', '1h');
  f.swOk('cooldown', 'codex:gpt-6.2-sol', '1h');
  f.swOk('cooldown', 'antigravity:gemini-4-neon', '1h');
  const clamped = f.swOk('pick-worker', 'balanced:high');
  assert.equal(clamped.tier, 'balanced');
  assert.equal(clamped.depth, 'medium');
  assert.equal(clamped.model, 'cline-pass/glm-5.3');
  assert.equal(clamped.fallback.to, 'balanced:medium');
});

test('--no-brief and --compact shrink pick-workers output dramatically', (t) => {
  const f = fixture(t);
  const full = f.sw('pick-workers', 'heavy:high', 'balanced:medium', 'fast:low');
  const noBrief = f.sw('pick-workers', 'heavy:high', 'balanced:medium', 'fast:low', '--no-brief');
  const compact = f.sw('pick-workers', 'heavy:high', 'balanced:medium', 'fast:low', '--compact');
  assert.equal(full.status, 0);
  assert.equal(noBrief.status, 0);
  assert.equal(compact.status, 0);
  assert.ok(full.json.workerBrief);
  assert.equal(noBrief.json.workerBrief, undefined);
  assert.ok(noBrief.json.workerBriefPath);
  assert.equal(compact.json.workerBrief, undefined);
  assert.equal(compact.json.picks[0].candidates, undefined);
  assert.ok(compact.stdout.length < full.stdout.length / 2, `expected compact (${compact.stdout.length}B) < half of full (${full.stdout.length}B)`);
});

test('maxSessionsByBucket caps only named buckets without limiting uncapped cloud buckets', (t) => {
  const f = fixture(t, {
    config: (cfg) => {
      cfg.providers.opencode = { bucket: 'local-gpu', depthOption: 'variant', depthMap: { low: 'low', medium: 'medium', high: 'high', deep: 'high' } };
      cfg.workers.balanced = [
        { provider: 'opencode', model: 'strata/qwen4' },
        { provider: 'claudeAgent', model: 'claude-sonnet-5-5' },
      ];
      cfg.weights = {
        buckets: { 'local-gpu': 100, claudeAgent: 10 },
        maxSessionsByBucket: { 'local-gpu': 2 },
      };
    },
  });

  const doc = f.swOk('doctor');
  assert.deepEqual(doc.selection.maxSessionsByBucket, { 'local-gpu': 2 });

  const w = f.swOk('pick-workers', ...wave(5, 'balanced:medium'), '--force-wave');
  const counts = {};
  for (const p of w.picks) counts[p.bucket] = (counts[p.bucket] || 0) + 1;
  assert.equal(counts['local-gpu'], 2, 'local-gpu must stop at its cap of 2');
  assert.equal(counts.claudeAgent, 3, 'claudeAgent (Sonnet) must stay uncapped and take the remaining 3');

  const fBad = fixture(t, {
    config: (cfg) => {
      cfg.weights.maxSessionsByBucket = { typoBucket: 2 };
    },
  });
  const bad = fBad.sw('doctor');
  assert.notEqual(bad.status, 0);
  assert.ok(bad.json.errors.some((e) => e.includes('maxSessionsByBucket.typoBucket')));
});
