import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, initRun , claudeUsageText, claudeResetPhrase } from './helpers.mjs';

const weighted = (c) => { c.weights.leadSelection = 'weighted'; };
const leadId = (p) => `${p.target.providerInstanceId}:${p.target.model}`;

test('pick-lead --run sticks to the run while the Lead stays healthy', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  const first = f.swOk('pick-lead', '--run', run);
  assert.equal(first.sticky, false);
  assert.equal(leadId(first), 'codex:gpt-6.2-astra');
  const again = f.swOk('pick-lead', '--run', run);
  assert.equal(again.sticky, true);
  assert.equal(leadId(again), leadId(first));
  assert.equal(again.failoverFrom, undefined);
});

test('failover away from a sticky Lead records failoverFrom and why (cooldown, --exclude)', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  f.swOk('pick-lead', '--run', run);
  f.swOk('cooldown', 'codex:gpt-6.2-astra', '1h');
  const cooled = f.swOk('pick-lead', '--run', run);
  assert.equal(leadId(cooled), 'claudeAgent:claude-fable-5-2');
  assert.equal(cooled.failoverFrom, 'codex:gpt-6.2-astra');
  assert.equal(cooled.failoverReason, 'cooldown:codex:gpt-6.2-astra');
  assert.equal(f.readHealth().leadPicks[run].failoverFrom, 'codex:gpt-6.2-astra');

  const excluded = f.swOk('pick-lead', '--run', run, '--exclude', 'claudeAgent:claude-fable-5-2');
  assert.equal(leadId(excluded), 'claudeAgent:claude-opus-5-5');
  assert.equal(excluded.failoverFrom, 'claudeAgent:claude-fable-5-2');
  assert.equal(excluded.failoverReason, 'excluded');
});

test('a recent quota error steers Lead picks away from that bucket, without a cooldown on the Lead itself', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  assert.equal(leadId(f.swOk('pick-lead', '--run', run)), 'codex:gpt-6.2-astra');
  // a codex *worker* ran out: the codex Lead model has no cooldown, but its bucket just failed
  const rep = f.swOk('report', '--model', 'codex:gpt-6.1-terra', '--outcome', 'quota', '--reset', '30m');
  assert.equal(rep.quotaRecorded.bucket, 'codex');
  assert.equal(f.readHealth().recentQuotaErrors.codex.model, 'codex:gpt-6.1-terra');

  const fresh = f.swOk('pick-lead');
  assert.equal(fresh.bucket, 'claudeAgent');
  assert.ok(fresh.skipped.some((s) => s.model === 'gpt-6.2-astra' && s.reason.startsWith('recent_quota_error:codex')));

  // the run's own Lead is still healthy: a re-check (e.g. after compaction) never moves it
  const sticky = f.swOk('pick-lead', '--run', run);
  assert.equal(sticky.sticky, true);
  assert.equal(leadId(sticky), 'codex:gpt-6.2-astra');
  assert.equal(sticky.failoverFrom, undefined);
  assert.equal(sticky.recentQuotaOnBucket.bucket, 'codex');
  // a real failover still steers off the recently failed bucket
  const failover = f.swOk('pick-lead', '--run', run, '--failover-reason', 'crash');
  assert.equal(failover.bucket, 'claudeAgent');
  assert.equal(failover.failoverFrom, 'codex:gpt-6.2-astra');
  assert.equal(failover.failoverReason, 'crash');

  // only deprioritized: with every other bucket out, the recently failed bucket is still used
  f.swOk('cooldown', 'claudeAgent', '1h', '--broad');
  f.swOk('cooldown', 'antigravity', '1h', '--broad');
  assert.equal(f.swOk('pick-lead').bucket, 'codex');
});

test('recent quota errors expire after defaults.quotaSkipHours', (t) => {
  const f = fixture(t, { config: (c) => { c.defaults.quotaSkipHours = 1; } });
  f.swOk('report', '--model', 'codex:gpt-6.1-terra', '--outcome', 'quota');
  assert.equal(f.swOk('pick-lead').bucket, 'claudeAgent');
  f.editHealth((h) => { h.recentQuotaErrors.codex.at = new Date(Date.now() - 61 * 60_000).toISOString(); });
  assert.equal(f.swOk('pick-lead').bucket, 'codex');
  assert.equal(f.readHealth().recentQuotaErrors.codex, undefined);
});

test('report --outcome quota on a Lead dispatched minutes ago fails over at once and returns its turn credit', (t) => {
  const f = fixture(t, { config: weighted });
  const run = initRun(f);
  const lead = f.swOk('pick-lead', '--run', run);
  const failed = leadId(lead);
  assert.equal(failed, 'claudeAgent:claude-fable-5-2'); // weighted: claudeAgent 10 beats codex 5
  const charged = f.readHealth().credits.leads[failed];

  f.setClaudeUsage(claudeUsageText({ fableUsed: 100, reset: claudeResetPhrase(30) })); // claude /usage confirms the cap
  const rep = f.swOk('report', '--model', failed, '--outcome', 'quota', '--run', run, '--reset', '2h', '--reason', 'weekly cap');
  assert.equal(rep.leadFailover.automatic, true);
  assert.equal(rep.leadFailover.failoverFrom, failed);
  assert.equal(rep.leadFailover.refunded, true);
  assert.equal(rep.leadFailover.failoverReason, 'quota');
  // the whole claudeAgent bucket just hit quota, so the next Lead comes from codex
  assert.equal(rep.leadFailover.next.model, 'gpt-6.2-astra');
  assert.equal(rep.quotaRecorded.cooldownKey, failed);
  assert.ok(Date.parse(rep.quotaRecorded.resetAt) > Date.now() + 119 * 60_000);

  const h = f.readHealth();
  assert.ok(h.credits.leads[failed] > charged, 'the failed Lead got its turn back');
  assert.equal(h.leadPicks[run].id, 'codex:gpt-6.2-astra');
  assert.equal(h.leadPicks[run].failoverFrom, failed);
  // and pick-lead --run now returns the new Lead
  const after = f.swOk('pick-lead', '--run', run);
  assert.equal(after.sticky, true);
  assert.equal(leadId(after), 'codex:gpt-6.2-astra');
});

test('report --outcome quota on a Lead that ran a while only suggests the next pick', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  const lead = leadId(f.swOk('pick-lead', '--run', run));
  f.editHealth((h) => { h.leadPicks[run].at = new Date(Date.now() - 10 * 60_000).toISOString(); });
  const rep = f.swOk('report', '--model', lead, '--outcome', 'quota', '--run', run);
  assert.equal(rep.leadFailover.automatic, false);
  assert.match(rep.leadFailover.next, new RegExp(`pick-lead --run ${run}`));
  assert.equal(f.readHealth().leadPicks[run].id, lead, 'no pick was made');
});

test('pick-lead --failover-reason quota records the error and a cooldown until --reset', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  const first = leadId(f.swOk('pick-lead', '--run', run));
  const res = f.swOk('pick-lead', '--run', run, '--failover-reason', 'quota', '--reset', '2h');
  assert.equal(res.quotaRecorded.cooldownKey, first);
  assert.equal(res.failoverFrom, first);
  assert.equal(res.failoverReason, 'quota');
  assert.notEqual(leadId(res), first);
  const h = f.readHealth();
  assert.ok(Date.parse(h.cooldowns[first].until) > Date.now() + 119 * 60_000);
  assert.equal(h.recentQuotaErrors.codex.model, first);

  // a non-quota reason leaves the Lead out of this pick only
  const now = leadId(res);
  const crash = f.swOk('pick-lead', '--run', run, '--failover-reason', 'crash');
  assert.equal(crash.failoverFrom, now);
  assert.equal(crash.failoverReason, 'crash');
  assert.equal(f.readHealth().cooldowns[now], undefined);
});

test('checkQuota hook failures fail open but are reported, never silent', (t) => {
  const f = fixture(t);
  const hooks = path.join(f.swarmHome, 'hooks.mjs');

  fs.writeFileSync(hooks, 'export async function checkQuota() { throw new Error("quota api down"); }\n');
  const pick = f.swOk('pick-worker', 'balanced');
  assert.ok(pick.hookWarnings.some((w) => /quota api down/.test(w)));
  const lead = f.swOk('pick-lead');
  assert.ok(lead.hookWarnings.length > 0);

  fs.writeFileSync(hooks, 'export async function checkQuota( {\n');
  const doctor = f.swOk('doctor');
  assert.equal(doctor.hooksLoaded, false);
  assert.equal(doctor.hookError.phase, 'load');
  assert.ok(doctor.warnings.some((w) => /hooks\.mjs is present but failed to load/.test(w)));
  const broken = f.swOk('pick-worker', 'balanced');
  assert.ok(broken.hookWarnings.some((w) => /failed to load/.test(w)));

  fs.writeFileSync(hooks, 'export async function checkQuota(p, m) { return m === "claude-sonnet-5-5" ? { available: false, reason: "hook says no" } : { available: true }; }\n');
  const ok = f.swOk('pick-worker', 'balanced');
  assert.equal(ok.hookWarnings, undefined);
  assert.ok(!ok.candidates.some((c) => c.model === 'claude-sonnet-5-5'));
  assert.equal(f.swOk('doctor').hooksLoaded, true);
});

test('pick-lead --run auto-renders the substituted Lead brief and companion .md files never confuse runStreams', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  fs.writeFileSync(path.join(f.runsDir, `${run}.spec.md`), '# Spec\nDetails\n');
  const lead = f.swOk('pick-lead', '--run', run);
  assert.ok(lead.renderedLeadBriefPath);
  assert.ok(fs.existsSync(lead.renderedLeadBriefPath));
  const text = fs.readFileSync(lead.renderedLeadBriefPath, 'utf8');
  assert.ok(text.startsWith('[SWARM ROLE: LEAD]'));
  assert.ok(!/\{\{[A-Z0-9_]+\}\}/.test(text), 'every placeholder is substituted');
  assert.ok(text.includes(run));
  assert.ok(text.includes(lead.bucket));

  // Sticky re-pick succeeds (not blocked by stream_required!)
  const again = f.swOk('pick-lead', '--run', run);
  assert.equal(again.sticky, true);

  // render-brief works standalone too
  const rb = f.swOk('render-brief', '--run', run);
  assert.equal(rb.renderedLeadBriefPath, lead.renderedLeadBriefPath);
  assert.equal(rb.leadBucket, lead.bucket);
});
