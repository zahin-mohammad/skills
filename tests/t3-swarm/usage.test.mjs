import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture, fullUsage, swarmScript, codexLimits, claudeUsageText, claudeResetPhrase } from './helpers.mjs';
import { parseAgyUsage, parseCodexRateLimits, parseClaudeUsage, parseClaudeReset, exhaustion, normalizeModel, readUsage } from '../../skills/t3-swarm/scripts/swarm-usage.mjs';

const geminiModels = ['gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash'];

test('parseAgyUsage reads groups, windows and treats the 1970 reset as none', () => {
  const snap = parseAgyUsage(JSON.stringify({
    status: 'SUCCESS',
    command: { data: { groups: [{ name: 'G', description: 'Models within this group: Gemini 4 Neon, Gemini 3.8 Flash', buckets: [
      { id: 'w', window: 'weekly', remaining_fraction: 0.25, reset_time: '2030-01-01T00:00:00Z' },
      { id: 'h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    ] }] } },
  }));
  assert.deepEqual(snap.groups[0].models, ['Gemini 4 Neon', 'Gemini 3.8 Flash']);
  assert.equal(snap.groups[0].windows[0].resetAt, '2030-01-01T00:00:00.000Z');
  assert.equal(snap.groups[0].windows[1].resetAt, null);
  assert.equal(normalizeModel('Gemini 3.8 Flash'), normalizeModel('gemini-3.8-flash'));
  assert.equal(exhaustion({ ok: true, ...snap }, 'gemini-4-neon', 0.02), null);
  assert.throws(() => parseAgyUsage('{"status":"ERROR"}'), /status ERROR/);
  assert.throws(() => parseAgyUsage('Error: authentication required'), /JSON/);
});

test('an exhausted quota group keeps its models out of picks until the reset; the other group is unaffected', (t) => {
  const f = fixture(t);
  const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
  f.setUsage(fullUsage({ gemini: [0, 0.9], reset }));
  const pick = f.swOk('pick-worker', 'balanced');
  assert.ok(!pick.candidates.some((c) => c.model === 'gemini-4-argon'));
  const skipped = pick.usageBlocked.find((s) => s.model === 'gemini-4-argon');
  assert.match(skipped.reason, /^usage:Gemini Models weekly 0%/);
  assert.match(skipped.reason, new RegExp(reset.slice(0, 16)));
  assert.equal(f.readHealth().cooldowns?.antigravity, undefined, 'a probe never writes a cooldown on its own');

  // Within the TTL the cached snapshot is reused: one probe for several picks.
  f.swOk('pick-worker', 'fast');
  assert.equal(f.agyCalls(), 1);
});

test('report --outcome quota uses the probe: exhausted group → provider reset on every model in it', (t) => {
  const f = fixture(t);
  f.swOk('pick-worker', 'balanced'); // warms the cache with full quota
  const reset = new Date(Date.now() + 26 * 3_600_000).toISOString();
  f.setUsage(fullUsage({ gemini: [0.01, 0.8], reset }));
  const r = f.swOk('report', '--model', 'antigravity:gemini-4-neon', '--outcome', 'quota', '--reset', '7d');
  assert.equal(f.agyCalls(), 2, 'a quota report re-probes instead of trusting the cache');
  assert.equal(r.usage.group, 'Gemini Models');
  assert.equal(Date.parse(r.quotaRecorded.resetAt), Date.parse(reset), 'the guessed 7d reset is replaced by the real one');
  assert.ok(r.usage.replacedReset);
  const cds = f.readHealth().cooldowns;
  for (const m of geminiModels) assert.equal(Date.parse(cds[`antigravity:${m}`].until), Date.parse(reset));
  assert.equal(cds.antigravity, undefined, 'never the whole provider');
});

test('report --outcome quota with quota left is treated as transient: a short cooldown on that model only', (t) => {
  const f = fixture(t);
  const r = f.swOk('report', '--model', 'antigravity:gemini-4-neon', '--outcome', 'quota', '--reset', '7d');
  assert.equal(r.usage.transient, true);
  const minutes = (Date.parse(r.quotaRecorded.resetAt) - Date.now()) / 60_000;
  assert.ok(minutes > 10 && minutes <= 15, `expected about 15 minutes, got ${minutes}`);
  assert.deepEqual(Object.keys(f.readHealth().cooldowns), ['antigravity:gemini-4-neon']);
});

test('a failing probe fails open with a warning, and doctor says why', (t) => {
  const f = fixture(t);
  f.failAgy();
  const pick = f.swOk('pick-worker', 'balanced');
  assert.equal(pick.candidates.length, 4, 'nothing is blocked when the probe fails');
  assert.ok(pick.hookWarnings.some((w) => /antigravity usage probe failed \(Error: authentication required\.\)/.test(w)));
  const r = f.swOk('report', '--model', 'antigravity:gemini-4-neon', '--outcome', 'quota', '--reset', '2h');
  assert.equal(r.usage, undefined);
  assert.ok(Math.abs(Date.parse(r.quotaRecorded.resetAt) - (Date.now() + 2 * 3_600_000)) < 120_000, 'the reporter\'s reset stands');
  const doc = f.sw('doctor').json;
  assert.equal(doc.usage.antigravity.ok, false);
  assert.ok(doc.warnings.some((w) => /usage probe failed/.test(w)));
});

test('doctor shows the probe and warns about configured models no group lists', (t) => {
  const f = fixture(t, { config: (c) => { c.workers.fast.push({ provider: 'antigravity', model: 'gemini-9-unknown' }); } });
  const doc = f.sw('doctor').json;
  assert.equal(doc.usage.antigravity.ok, true);
  assert.deepEqual(doc.usage.antigravity.groups.map((g) => g.name), ['Gemini Models', 'Claude and GPT models']);
  assert.ok(doc.warnings.some((w) => /no quota group for gemini-9-unknown/.test(w)));
});

test('probes can be turned off by env or config', (t) => {
  const f = fixture(t, { config: (c) => { c.usageProbes = { antigravity: false }; } });
  f.setUsage(fullUsage({ gemini: [0, 0] }));
  assert.ok(f.swOk('pick-worker', 'balanced').candidates.some((c) => c.model === 'gemini-4-argon'));
  assert.equal(f.agyCalls(), 0);
  fs.writeFileSync(f.configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(f.configPath, 'utf8')), usageProbes: {} }));
  const off = f.call(swarmScript, ['pick-worker', 'balanced', '--config', f.configPath], '', { T3_SWARM_USAGE_PROBES: 'off' });
  assert.ok(off.json.candidates.some((c) => c.model === 'gemini-4-argon'));
  assert.equal(f.agyCalls(), 0);
});

test('a manual cooldown on probed models follows the probe: real reset when exhausted, capped at the refresh when not', (t) => {
  const f = fixture(t);
  const reset = new Date(Date.now() + 30 * 3_600_000).toISOString();
  f.setUsage(fullUsage({ gemini: [0, 0.8], reset }));
  const out = f.swOk('cooldown', 'antigravity:gemini-*', '7d', '--broad');
  assert.equal(Date.parse(out.cooldown.until), Date.parse(reset));
  assert.equal(out.usage.groups[0].exhausted, true);

  const f2 = fixture(t);
  const refresh = new Date(Date.now() + 5 * 3_600_000).toISOString();
  f2.setUsage(fullUsage({ reset: refresh }));
  const capped = f2.swOk('cooldown', 'antigravity:gemini-*', '7d', '--broad');
  assert.equal(Date.parse(capped.cooldown.until), Date.parse(refresh), 'never longer than the next refresh');
  assert.ok(capped.usage.requestedUntil);
  assert.ok(capped.warnings.some((w) => /report --outcome quota/.test(w)));

  // Keys on providers without a probe keep the requested time.
  const other = f2.swOk('cooldown', 'cline-pass', '7d');
  assert.equal(other.usage, undefined);
  assert.ok(Date.parse(other.cooldown.until) - Date.now() > 6 * 86_400_000);
});

test('a cached exhausted window stops blocking once its reset time has passed', () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const snap = { ok: true, groups: [{ name: 'G', models: ['Gemini 4 Neon'], windows: [{ window: 'weekly', remaining: 0, resetAt: past }] }] };
  assert.equal(exhaustion(snap, 'gemini-4-neon', 0.02), null);
});

test('parseCodexRateLimits: an account-wide limit covers every model; a model-specific one only its slug', () => {
  const snap = { ok: true, ...parseCodexRateLimits({
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1900000000 }, secondary: null },
      spark: { limitId: 'spark', normalModelSlug: 'gpt-6-spark', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1900000000 } },
    },
  }) };
  assert.equal(snap.groups[0].windows[0].window, 'weekly');
  assert.equal(snap.groups[0].windows[0].remaining, 0);
  assert.equal(snap.groups[0].windows[0].resetAt, new Date(1900000000 * 1000).toISOString());
  assert.equal(snap.groups[1].windows[0].window, '5h');
  assert.equal(exhaustion(snap, 'gpt-6.2-sol', 0.02).group, 'codex');
  assert.deepEqual(exhaustion(snap, 'gpt-6-spark', 0.02).groups, ['codex']);
  assert.throws(() => parseCodexRateLimits({}), /no rate limits/);
});

test('parseClaudeUsage: all-models and per-model weeks, reset phrases in the named time zone', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const snap = { ok: true, ...parseClaudeUsage(JSON.stringify({ is_error: false, result: 'Current session: 5% used · resets 9:30pm (UTC)\nCurrent week (all models): 87% used · resets Dec 1 at 4pm (America/Toronto)\nCurrent week (Fable): 100% used · resets Dec 1 at 4pm (America/Toronto)\n\nWhat else' }), now) };
  assert.deepEqual(snap.groups.map((g) => g.name), ['Session (all models)', 'Week (all models)', 'Week (Fable)']);
  assert.equal(snap.groups[0].windows[0].resetAt, '2026-11-29T21:30:00.000Z');
  assert.equal(snap.groups[1].windows[0].resetAt, '2026-12-01T21:00:00.000Z'); // EST, UTC-5
  assert.ok(Math.abs(snap.groups[1].windows[0].remaining - 0.13) < 1e-9);
  assert.equal(exhaustion(snap, 'claude-fable-5-2', 0.02, now).group, 'Week (Fable)');
  assert.equal(exhaustion(snap, 'claude-opus-5-5', 0.02, now), null);
  assert.equal(parseClaudeReset('Jul 1 at 4pm (America/Toronto)', now), '2027-07-01T20:00:00.000Z'); // EDT, next year
  assert.equal(parseClaudeReset('9am (UTC)', now), '2026-11-30T09:00:00.000Z'); // already past today
  assert.equal(parseClaudeReset('soon', now), null);
  assert.throws(() => parseClaudeUsage(JSON.stringify({ is_error: false, result: 'You are using an API key' })), /listed no limits/);
});

test('codex and claude probes: one run each per TTL, exhausted limits block only what they cover', (t) => {
  const f = fixture(t);
  const reset = new Date(Date.now() + 40 * 3_600_000).toISOString();
  f.setCodexLimits(codexLimits({ weeklyUsed: 100, reset }));
  f.setClaudeUsage(claudeUsageText({ fableUsed: 100, reset: claudeResetPhrase(20) }));
  const heavy = f.swOk('pick-worker', 'heavy');
  assert.ok(!heavy.candidates.some((c) => c.bucket === 'codex'));
  assert.ok(heavy.candidates.some((c) => c.model === 'claude-opus-5-5'), 'the Fable cap leaves Opus alone');
  assert.match(heavy.usageBlocked.find((b) => b.model === 'gpt-6.2-sol').reason, /^usage:codex weekly 0%/);
  const lead = f.swOk('pick-lead');
  assert.notEqual(lead.target.model ?? lead.model, 'claude-fable-5-2');
  f.swOk('pick-worker', 'fast');
  assert.equal(f.calls('codex'), 1);
  assert.equal(f.calls('claude'), 1);

  // A codex quota report cools every configured codex model until the real reset.
  const r = f.swOk('report', '--model', 'codex:gpt-6.2-sol', '--outcome', 'quota');
  assert.equal(Date.parse(r.quotaRecorded.resetAt), Math.floor(Date.parse(reset) / 1000) * 1000); // codex reports whole seconds
  assert.ok(r.usage.alsoCooled.includes('codex:gpt-6-luna'));
  assert.equal(r.usage.source, 'codex account/rateLimits/read');
});

test('codex and claude probes fail open', (t) => {
  const f = fixture(t);
  f.failStub('codex');
  f.failStub('claude');
  const pick = f.swOk('pick-worker', 'heavy');
  assert.equal(pick.candidates.length, 3);
  assert.ok(pick.hookWarnings.some((w) => /codex usage probe failed/.test(w)));
  assert.ok(pick.hookWarnings.some((w) => /claudeAgent usage probe failed/.test(w)));
  const doc = f.sw('doctor').json;
  assert.equal(doc.usage.codex.ok, false);
  assert.equal(doc.usage.claudeAgent.ok, false);
  assert.equal(doc.usage.antigravity.ok, true);
});

test('a second quota error while the probe still shows headroom keeps the reported reset', (t) => {
  const f = fixture(t);
  const first = f.swOk('report', '--model', 'claudeAgent:claude-sonnet-5-5', '--outcome', 'quota', '--reset', '2d');
  assert.equal(first.usage.transient, true);
  const second = f.swOk('report', '--model', 'claudeAgent:claude-sonnet-5-5', '--outcome', 'quota', '--reset', '2d');
  assert.equal(second.usage.transient, false);
  assert.match(second.usage.note, /limit the probe doesn't list/);
  assert.ok(Date.parse(second.quotaRecorded.resetAt) - Date.now() > 47 * 3_600_000);
});

test('codex "ordinary usage not allowed" counts as an exhausted account limit', () => {
  const snap = { ok: true, ...parseCodexRateLimits({ ordinaryUsageAllowed: false, rateLimits: { limitId: 'codex', primary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1900000000 } } }) };
  const ex = exhaustion(snap, 'gpt-6.2-sol', 0.02);
  assert.equal(ex.exhausted[0].window, 'account');
  assert.equal(ex.resetAt, new Date(1900000000 * 1000).toISOString());
});

test('antigravity probe strips ACP harness file-token env overrides while preserving standalone GEMINI_HOME', (t) => {
  const f = fixture(t);
  const envLog = `${f.dir}/agy-env.log`;
  fs.writeFileSync(
    f.env.T3_SWARM_AGY,
    `#!/bin/sh\nprintf '%s|%s|%s\\n' "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "$AGY_ACP_FORCE_FILE_TOKEN_STORAGE" "$GEMINI_HOME" >> '${envLog}'\ncat '${f.dir}/agy-usage.json'\n`,
    { mode: 0o755 }
  );

  // Inside an Antigravity ACP harness: all three overrides are stripped.
  const harnessed = f.call(swarmScript, ['doctor', '--config', f.configPath], '', {
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    GEMINI_HOME: '/tmp/isolated-acp-userdata',
  });
  assert.equal(harnessed.json.usage.antigravity.ok, true);

  // Outside ACP (no file-token flags): an explicit GEMINI_HOME is preserved.
  fs.rmSync(`${f.swarmHome}/usage.json`, { force: true });
  const standalone = f.call(swarmScript, ['doctor', '--config', f.configPath], '', {
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '',
    AGY_ACP_FORCE_FILE_STORAGE: '',
    GEMINI_HOME: '/tmp/custom-gemini-home',
  });
  assert.equal(standalone.json.usage.antigravity.ok, true);

  const lines = fs.readFileSync(envLog, 'utf8').trim().split('\n');
  assert.deepEqual(lines, ['||', '||/tmp/custom-gemini-home']);
});

test('readUsage SWR serves stale cached ok snapshots immediately and signals background refresh', async (t) => {
  const f = fixture(t);
  const cacheFile = `${f.swarmHome}/usage.json`;
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  const futureReset = new Date(Date.now() + 3_600_000).toISOString();
  fs.writeFileSync(cacheFile, JSON.stringify({
    antigravity: {
      ok: true,
      source: 'agy /usage',
      at: tenMinAgo,
      groups: [{ name: 'Gemini Models', models: ['Gemini 4 Neon'], match: { names: ['gemini4neon'] }, windows: [{ window: 'weekly', remaining: 0.8, resetAt: futureReset }] }],
    },
  }));
  const stale = [];
  const snaps = await readUsage(['antigravity'], {
    cacheFile,
    ttlMs: 5 * 60_000,
    staleTtlMs: 30 * 60_000,
    onStale: (ps) => stale.push(...ps),
  });
  assert.equal(snaps.antigravity.ok, true);
  assert.equal(snaps.antigravity.cached, true);
  assert.equal(snaps.antigravity.stale, true);
  assert.deepEqual(stale, ['antigravity']);
  assert.equal(f.agyCalls(), 0, 'did not block on live probe while inside staleTtlMs');
});
