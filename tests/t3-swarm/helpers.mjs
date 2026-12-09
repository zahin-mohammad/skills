// Shared fixture for the t3-swarm CLI tests: an isolated HOME, swarm home and box-router home per test, a
// stub `t3` on PATH (box-router discovery must never reach a real T3), and the example config.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const swarmScript = path.join(root, 'skills/t3-swarm/scripts/swarm.mjs');
export const routerScript = path.join(root, 'skills/t3-box-router/scripts/box-router.mjs');
export const exampleConfig = JSON.parse(fs.readFileSync(path.join(root, 'skills/t3-swarm/references/config.example.json'), 'utf8'));

/**
 * @param {import('node:test').TestContext} t
 * @param {{ config?: (c: object) => object | void, git?: boolean, origin?: string }} [opts]
 */
export function fixture(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-swarm-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const boxes = path.join(dir, 'boxes');
  const swarmHome = path.join(dir, 'swarm');
  const bin = path.join(dir, 'bin');
  for (const p of [repo, boxes, swarmHome, bin]) fs.mkdirSync(p);
  fs.writeFileSync(path.join(bin, 't3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // Stub `agy` (the Antigravity usage probe): never reach a real, signed-in CLI. It prints agy-usage.json, or
  // fails when agy-fail exists, and logs each call to agy-calls.
  const agyUsagePath = path.join(dir, 'agy-usage.json');
  const agyCallsPath = path.join(dir, 'agy-calls');
  const agyFailPath = path.join(dir, 'agy-fail');
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\necho "$*" >> '${agyCallsPath}'\nif [ -f '${agyFailPath}' ]; then echo "Error: authentication required." >&2; exit 1; fi\ncat '${agyUsagePath}'\n`, { mode: 0o755 });
  const setUsage = (groups) => fs.writeFileSync(agyUsagePath, JSON.stringify(agyUsageJson(groups)));
  setUsage(fullUsage());
  const agyCalls = () => (fs.existsSync(agyCallsPath) ? fs.readFileSync(agyCallsPath, 'utf8').trim().split('\n').filter(Boolean).length : 0);
  const failAgy = (on = true) => (on ? fs.writeFileSync(agyFailPath, '') : fs.rmSync(agyFailPath, { force: true }));
  // Stub `codex app-server` and `claude -p /usage` the same way: codex-limits.json is the rateLimits result,
  // claude-usage.txt the /usage text; codex-fail / claude-fail make them fail.
  const stubPath = (name) => path.join(dir, name);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\necho "$*" >> '${stubPath('codex-calls')}'\nif [ -f '${stubPath('codex-fail')}' ]; then echo "Not logged in" >&2; exit 1; fi\necho '{"id":1,"result":{}}'\nprintf '{"id":2,"result":%s}\\n' "$(cat '${stubPath('codex-limits.json')}')"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> '${stubPath('claude-calls')}'\nif [ -f '${stubPath('claude-fail')}' ]; then echo "Not logged in" >&2; exit 1; fi\ncat '${stubPath('claude-usage.json')}'\n`, { mode: 0o755 });
  const setCodexLimits = (result) => fs.writeFileSync(stubPath('codex-limits.json'), JSON.stringify(result));
  const setClaudeUsage = (text) => fs.writeFileSync(stubPath('claude-usage.json'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }));
  setCodexLimits(codexLimits());
  setClaudeUsage(claudeUsageText());
  const calls = (name) => (fs.existsSync(stubPath(`${name}-calls`)) ? fs.readFileSync(stubPath(`${name}-calls`), 'utf8').trim().split('\n').filter(Boolean).length : 0);
  const failStub = (name, on = true) => (on ? fs.writeFileSync(stubPath(`${name}-fail`), '') : fs.rmSync(stubPath(`${name}-fail`), { force: true }));
  const env = {
    ...process.env,
    T3_SWARM_AGY: path.join(bin, 'agy'),
    T3_SWARM_CODEX: path.join(bin, 'codex'),
    T3_SWARM_CLAUDE: path.join(bin, 'claude'),
    HOME: dir,
    T3_BOXES_HOME: boxes,
    T3_SWARM_HOME: swarmHome,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete env.T3_SWARM_LOCK_TIMEOUT_MS;
  delete env.T3_SWARM_USAGE_PROBES;
  delete env.T3_ACP_MCP_NODE;
  delete env.T3_ACP_MCP_ENTRYPOINT;
  delete env.T3_ACP_MCP_CALL;

  const cfg = structuredClone(exampleConfig);
  const edited = opts.config ? opts.config(cfg) : undefined;
  const configPath = path.join(dir, 'swarm-config.json');
  fs.writeFileSync(configPath, JSON.stringify(edited ?? cfg, null, 2));

  function git(...args) {
    const p = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
    return p.stdout.trim();
  }
  if (opts.git !== false) {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('commit', '--allow-empty', '-qm', 'fixture');
    git('remote', 'add', 'origin', opts.origin || 'https://github.com/owner/repo.git');
  }

  function call(script, args, input, extraEnv = {}) {
    const p = spawnSync(process.execPath, [script, ...args], { cwd: repo, env: { ...env, ...extraEnv }, input, encoding: 'utf8', timeout: 30000 });
    assert.ifError(p.error);
    let json;
    try { json = JSON.parse(p.stdout); } catch { assert.fail(`Invalid JSON for ${args.join(' ')}: ${p.stdout}\n${p.stderr}`); }
    return { json, status: p.status, stdout: p.stdout, stderr: p.stderr };
  }
  const sw = (...args) => call(swarmScript, [...args, '--config', configPath]);
  const swOk = (...args) => {
    const r = sw(...args);
    assert.equal(r.status, 0, `${args.join(' ')} -> ${r.stdout}`);
    assert.equal(r.json.ok, true);
    return r.json;
  };
  const box = (...args) => call(routerScript, args);
  /** Run swarm.mjs asynchronously (for concurrency tests). Resolves { status, json, stdout }. */
  function swAsync(...args) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [swarmScript, ...args, '--config', configPath], { cwd: repo, env });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('close', (status) => {
        let json = null;
        try { json = JSON.parse(stdout); } catch {}
        resolve({ status, json, stdout });
      });
    });
  }

  const healthPath = path.join(swarmHome, 'health.json');
  const readHealth = () => (fs.existsSync(healthPath) ? JSON.parse(fs.readFileSync(healthPath, 'utf8')) : {});
  const writeHealth = (h) => fs.writeFileSync(healthPath, JSON.stringify(h, null, 2));
  const editHealth = (fn) => { const h = readHealth(); h.credits ||= { workers: {}, leads: {}, envs: {} }; fn(h); writeHealth(h); };
  const runsDir = path.join(swarmHome, 'runs');

  return { dir, repo, boxes, swarmHome, runsDir, env, configPath, git, call, sw, swOk, swAsync, box, readHealth, writeHealth, editHealth, healthPath, setUsage, agyCalls, failAgy, setCodexLimits, setClaudeUsage, calls, failStub };
}

/** Init a run and return its id. */
export function initRun(f, slug = 'test', ...extra) {
  return f.swOk('init', slug, ...extra).runId;
}

export function completeLedger(file) {
  const ledger = fs.readFileSync(file, 'utf8')
    .replace('**Status:** RUNNING', '**Status:** COMPLETE')
    .replace(/(## Completion Checklist\n)- \[ \] [^\n]+/, '$1- [x] Goal verified | evidence: verified test result')
    .replace(/(## Tasks\n)- \[ \] [^\n]+/, '$1- [x] Implemented and verified');
  fs.writeFileSync(file, ledger);
}

/** Configure box-router with one always-on box and feed it fresh observations (as the integration test does). */
export function setupRouter(f, { maxConcurrent = 2 } = {}) {
  fs.writeFileSync(path.join(f.boxes, 'config.json'), JSON.stringify({
    version: 1, local: { tags: ['macos'], maxConcurrent: 2 },
    machines: { 'home-box': { kind: 'always-on', environmentId: 'env-home', tags: ['linux'], priority: 10, maxConcurrent } },
  }));
  const obs = f.call(routerScript, ['observe'], JSON.stringify([
    { tool: 't3_environment_links', args: {}, pages: [{ links: [{ environmentId: 'env-home', label: 'home-box', status: 'reachable', access: 'full-access', expiresAt: '2099-01-01T00:00:00Z' }] }] },
    { tool: 'orchestrator_capabilities', args: { environmentId: 'env-home' }, pages: [{ providers: [{ providerInstanceId: 'codex', canRunChildTask: true }, { providerInstanceId: 'claudeAgent', canRunChildTask: true }] }] },
    { tool: 't3_project_list', args: { environmentId: 'env-home' }, pages: [{ projects: [{ id: 'project-1', repositoryIdentity: { canonicalKey: 'github.com/owner/repo' } }] }] },
  ]));
  assert.equal(obs.json.ok, true, obs.stdout);
}

export const routerSlots = (f) => {
  try { return Object.values(JSON.parse(fs.readFileSync(path.join(f.boxes, 'state.json'), 'utf8')).slots || {}); } catch { return []; }
};

/** A `agy -p /usage --output-format json` reply. groups: [{ name, models: [display names], windows: [{ id, window, remaining, reset }] }]. */
export function agyUsageJson(groups) {
  return {
    conversation_id: '',
    status: 'SUCCESS',
    response: '',
    command: {
      name: 'usage',
      data: {
        groups: groups.map((g) => ({
          name: g.name,
          description: `Models within this group: ${g.models.join(', ')}`,
          buckets: g.windows.map((w) => ({ id: w.id, name: w.id, window: w.window, remaining_fraction: w.remaining, reset_time: w.reset ?? '1970-01-01T00:00:00Z' })),
        })),
      },
    },
  };
}

/** Both Antigravity groups with quota left; pass overrides to exhaust a window. */
export function fullUsage({ gemini = [0.6, 0.9], thirdParty = [0.5, 1], reset = null } = {}) {
  const at = (h) => reset ?? new Date(Date.now() + h * 3_600_000).toISOString();
  return [
    { name: 'Gemini Models', models: ['Gemini 4 Neon', 'Gemini 4 Argon', 'Gemini 3.8 Flash'], windows: [
      { id: 'gemini-weekly', window: 'weekly', remaining: gemini[0], reset: at(48) },
      { id: 'gemini-5h', window: '5h', remaining: gemini[1], reset: at(2) },
    ] },
    { name: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'], windows: [
      { id: '3p-weekly', window: 'weekly', remaining: thirdParty[0], reset: at(24) },
      { id: '3p-5h', window: '5h', remaining: thirdParty[1] },
    ] },
  ];
}

/** A codex `account/rateLimits/read` result: one account-wide limit (weekly + 5h windows). */
export function codexLimits({ weeklyUsed = 40, shortUsed = 10, reset = null } = {}) {
  const at = (h) => Math.floor((reset ? Date.parse(reset) : Date.now() + h * 3_600_000) / 1000);
  const limit = {
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary: { usedPercent: weeklyUsed, windowDurationMins: 10080, resetsAt: at(72) },
    secondary: { usedPercent: shortUsed, windowDurationMins: 300, resetsAt: at(3) },
  };
  return { ordinaryUsageAllowed: weeklyUsed < 100, rateLimits: limit, rateLimitsByLimitId: { codex: limit } };
}

/** Claude Code `/usage` text. */
export function claudeResetPhrase(hoursAhead) {
  const d = new Date(Date.now() + hoursAhead * 3_600_000);
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const h = d.getUTCHours();
  return `${mon} ${d.getUTCDate()} at ${h % 12 || 12}${h < 12 ? 'am' : 'pm'} (UTC)`;
}

export function claudeUsageText({ allUsed = 30, fableUsed = 20, reset = claudeResetPhrase(72) } = {}) {
  return `You are currently using your subscription to power your Claude Code usage\n\nCurrent week (all models): ${allUsed}% used · resets ${reset}\nCurrent week (Fable): ${fableUsed}% used · resets ${reset}\n`;
}
