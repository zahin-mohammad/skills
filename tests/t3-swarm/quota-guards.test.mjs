import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, fullUsage } from './helpers.mjs';

// Antigravity carries Gemini models and, in a separate quota group, Claude models.
const withAgyClaude = (c) => {
  c.workers.heavy.push({ provider: 'antigravity', model: 'claude-opus-5-5' });
  c.workers.balanced.push({ provider: 'antigravity', model: 'claude-sonnet-5-5' });
};

test('a whole-provider cooldown over an exhausted and a healthy quota group cools only the exhausted group', (t) => {
  const f = fixture(t, { config: withAgyClaude });
  const reset = new Date(Date.now() + 5 * 86_400_000).toISOString();
  f.setUsage(fullUsage({ gemini: [0, 0.8], reset }));
  const out = f.swOk('cooldown', 'antigravity', '--until', reset, '--broad', '--reason', 'Gemini weekly quota out');
  assert.equal(out.saved, false);
  const cooled = out.split.cooled.map((c) => c.key).sort();
  assert.deepEqual(cooled, ['antigravity:gemini-3.8-flash', 'antigravity:gemini-4-argon', 'antigravity:gemini-4-neon']);
  assert.deepEqual(out.split.spared.map((s) => s.id).sort(), ['antigravity:claude-opus-5-5', 'antigravity:claude-sonnet-5-5']);
  assert.ok(out.warnings.some((w) => /was not saved/.test(w)));
  const cds = f.readHealth().cooldowns;
  assert.equal(cds.antigravity, undefined, 'the bucket-wide key is never written');
  assert.equal(cds['antigravity:claude-opus-5-5'], undefined);
  assert.match(cds['antigravity:gemini-4-neon'].reason, /Gemini weekly quota out/);

  // The Claude group stays pickable.
  const pick = f.swOk('pick-worker', 'heavy:high', '--exclude', 'claudeAgent,codex');
  assert.equal(pick.model, 'claude-opus-5-5');
  assert.equal(pick.provider, 'antigravity');

  // --force keeps the key exactly as asked.
  const forced = f.swOk('cooldown', 'antigravity', '1h', '--broad', '--force', '--reason', 'owner: no Antigravity today');
  assert.ok(forced.cooldown);
  assert.ok(f.readHealth().cooldowns.antigravity);
});

test('without a probe, a key spanning both Antigravity groups is refused unless --force; a group glob is fine', (t) => {
  const f = fixture(t, { config: withAgyClaude });
  f.failAgy();
  const refused = f.sw('cooldown', 'antigravity', '1h', '--broad');
  assert.equal(refused.status, 1);
  assert.equal(refused.json.status, 'spans_quota_groups');
  f.swOk('cooldown', 'antigravity:gemini-*', '1h', '--broad', '--reason', 'Gemini quota');
  f.swOk('cooldown', 'antigravity', '1h', '--broad', '--force', '--reason', 'owner said so');
});

test('a --broad cooldown without --reason is saved with an honest reason and a warning', (t) => {
  const f = fixture(t);
  const out = f.swOk('cooldown', 'codex', '1h', '--broad');
  assert.equal(out.cooldown.reason, 'manual cooldown (no --reason)');
  assert.ok(out.warnings.some((w) => /without --reason/.test(w)));
});

test('report --outcome unavailable (or blocked with a not-advertised reason) keeps that model out for 24 h and doctor flags it', (t) => {
  const f = fixture(t);
  const r = f.swOk('report', '--model', 'antigravity:gemini-4-argon', '--outcome', 'blocked', '--reason', 'Model gemini-4-argon is not advertised by provider antigravity');
  assert.equal(r.outcome, 'unavailable');
  assert.ok(Date.parse(r.cooldown.until) - Date.now() > 23 * 3_600_000);
  assert.equal(f.readHealth().outcomes['antigravity:gemini-4-argon'], undefined, 'not counted as a blocked task');
  for (let i = 0; i < 6; i++) {
    const p = f.swOk('pick-worker', 'balanced:medium');
    assert.notEqual(p.model, 'gemini-4-argon');
  }
  // A blocker that isn't about the model stays a plain blocked outcome.
  const sdk = f.swOk('report', '--model', 'claudeAgent:claude-sonnet-5-5', '--outcome', 'blocked', '--reason', 'the Android SDK is not available on this box');
  assert.equal(sdk.outcome, 'blocked');
  assert.equal(f.readHealth().cooldowns['claudeAgent:claude-sonnet-5-5'], undefined);
  const again = f.swOk('report', '--model', 'antigravity:gemini-4-argon', '--outcome', 'unavailable');
  assert.match(again.next, /t3-swarm-setup/);
  const doc = f.swOk('doctor');
  assert.equal(doc.unavailable['antigravity:gemini-4-argon'].count, 2);
  assert.ok(doc.warnings.some((w) => /gemini-4-argon was refused at dispatch 2x/.test(w)));
});

test('a tier with no eligible worker says how to bump instead of retrying', (t) => {
  const f = fixture(t);
  const r = f.sw('pick-worker', 'fast:low', '--exclude', 'codex,claudeAgent,antigravity');
  assert.equal(r.status, 1);
  assert.match(r.json.hint, /heavy:low|balanced:low/);
});

test('doctor --capabilities flags config models the provider does not advertise', (t) => {
  const f = fixture(t);
  const caps = {
    providers: [
      { providerInstanceId: 'antigravity', canRunChildTask: true, models: [{ id: 'gemini-4-neon' }, { id: 'gemini-3.8-flash' }] },
      { providerInstanceId: 'claudeAgent', canRunChildTask: true, models: [{ id: 'claude-opus-5-5' }], omittedModels: 6 },
      { providerInstanceId: 'codex', canRunChildTask: false, constraints: ['Provider instance is disabled.'], models: [] },
    ],
  };
  const file = path.join(f.dir, 'caps.json');
  fs.writeFileSync(file, JSON.stringify(caps));
  const doc = f.swOk('doctor', '--capabilities', file);
  const c = doc.capabilityCheck;
  assert.deepEqual(c.notAdvertised.map((m) => m.id), ['antigravity:gemini-4-argon']);
  assert.ok(c.advertised.includes('antigravity:gemini-4-neon'));
  assert.ok(c.unverified.some((m) => m.id === 'claudeAgent:claude-sonnet-5-5' && /search/.test(m.confirm)), 'a partial list only asks for a search');
  assert.ok(c.providerUnavailable.some((m) => m.provider === 'codex'));
  assert.ok(doc.warnings.some((w) => /gemini-4-argon is in config but antigravity doesn't advertise it/.test(w)));

  // A search result (wrapped with its term) only confirms models; it never marks one missing.
  fs.writeFileSync(file, JSON.stringify([{ search: 'claude', providers: [{ providerInstanceId: 'antigravity', canRunChildTask: true, models: [{ id: 'claude-opus-5-5' }] }] }]));
  const partial = f.swOk('doctor', '--capabilities', file).capabilityCheck;
  assert.equal(partial.notAdvertised.length, 0);
});
