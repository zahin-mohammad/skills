import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') ?? {};
const viewer = fileURLToPath(new URL('../../skills/t3-swarm/scripts/swarm-viz.mjs', import.meta.url));

test('viewer resolves models for existing remote workers and picks up execution reports', { skip: !DatabaseSync, timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-viewer-'));
  const dbPath = join(dir, 'state.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id, title, default_provider, created_at, updated_at, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs (thread_id, ordinal, status, requested_at, completed_at, payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id, thread_id, type, status, ordinal, updated_at, payload_json);
    INSERT INTO orchestration_v2_projection_threads VALUES ('root', 'Coordinator', 'codex', NULL, NULL, NULL, '{"modelSelection":{"model":"thread-default"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('root', 1, 'running', NULL, NULL, '{"modelSelection":{"model":"run-model"}}');
  `);

  let ordinal = 0;
  const stamp = new Date().toISOString();
  const insertItem = db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)');
  function addItem(type, status, payload) {
    ordinal++;
    insertItem.run(`item-${ordinal}`, 'root', type, status, ordinal, stamp, JSON.stringify(payload));
  }
  function addWorker(taskId) {
    addItem('subagent', 'running', {
      title: taskId, subagentId: taskId, providerInstanceId: 'claudeAgent',
      remoteChild: { environmentId: 'env', threadId: taskId },
    });
  }

  addWorker('direct'); // The child can appear before its dispatch result is recorded.
  addItem('dynamic_tool', 'completed', {
    toolName: 't3-code-direct.delegate_task', input: { target: { model: 'requested-model' } },
    output: { taskId: 'direct', model: 'selected-model' },
  });
  addItem('dynamic_tool', 'completed', {
    toolName: 't3-code.delegate_task', input: { target: { model: 'legacy-model' } },
    output: JSON.stringify({ taskId: 'legacy' }),
  });
  addWorker('legacy');
  addWorker('unknown');

  const server = spawn(process.execPath, [viewer, '--db', dbPath, '--root', 'root', '--port', '0', '--interval', '250'], {
    env: { ...process.env, T3_SWARM_HOME: dir }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(server, 'exit');
  t.after(async () => { server.kill(); await exited; });
  const url = await Promise.race([
    once(server.stdout, 'data').then(([data]) => /http:\/\/\S+/.exec(String(data))?.[0]),
    exited.then(([code]) => { throw new Error(`Viewer exited with code ${code}`); }),
  ]);
  assert.ok(url);
  async function readNodes() {
    const response = await fetch(`${url}/v2/state`, { signal: AbortSignal.timeout(2_000) });
    assert.ok(response.ok);
    return new Map((await response.json()).nodes.map((node) => [node.title, node]));
  }
  let nodes = await readNodes();
  assert.equal(nodes.get('Coordinator').model, 'run-model');
  assert.equal(nodes.get('direct').model, 'selected-model');
  assert.equal(nodes.get('direct').modelSelected, true);
  assert.equal(nodes.get('legacy').model, 'legacy-model');
  assert.equal(nodes.get('unknown').model, null);
  assert.equal(nodes.get('unknown').provider, 'claudeAgent');

  addItem('dynamic_tool', 'completed', {
    toolName: 'mcp__t3-code__task_status',
    output: { structuredContent: { taskId: 'direct', model: 'selected-model', executedModel: 'executed-model' } },
  });
  for (let attempt = 0; attempt < 20 && nodes.get('direct').model !== 'executed-model'; attempt++) {
    await delay(100);
    nodes = await readNodes();
  }
  assert.equal(nodes.get('direct').model, 'executed-model');
  assert.equal(nodes.get('direct').modelSelected, false);
});

function createMinimalViewerDb(dir, name = 'state.sqlite') {
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, name);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id, title, default_provider, created_at, updated_at, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs (thread_id, ordinal, status, requested_at, completed_at, payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id, thread_id, type, status, ordinal, updated_at, payload_json);
    INSERT INTO orchestration_v2_projection_threads VALUES ('root', 'Coordinator', 'codex', NULL, NULL, NULL, '{"modelSelection":{"model":"thread-default"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('root', 1, 'running', NULL, NULL, '{"modelSelection":{"model":"run-model"}}');
  `);
  db.close();
  return dbPath;
}

function readProcessEnv(pid) {
  if (process.platform === 'linux') {
    return readFileSync(`/proc/${pid}/environ`, 'utf8');
  }
  if (process.platform === 'darwin') {
    return execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  }
  return '';
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await delay(50);
  }
  return !isAlive(pid);
}

for (const mode of [
  { name: 'native detach', extraEnv: {} },
  { name: 'double-fork fallback', extraEnv: { T3_SWARM_VIZ_NO_LAUNCHCTL: '1', T3_SWARM_VIZ_NO_SYSTEMD: '1' } },
]) {
  test(`viewer --detach (${mode.name}) escapes agent env/tree, survives SIGHUP & dropped SSE, and cleans up on SIGTERM`, { skip: !DatabaseSync || process.platform === 'win32', timeout: 15_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-viewer-detach-'));
    const runsDir = join(dir, 'runs');
    mkdirSync(runsDir, { recursive: true });
    const runId = '2026-12-10T00-00-00-detach-test-abcd';
    writeFileSync(join(runsDir, `${runId}.md`), '# Swarm Run\n- **Status:** RUNNING\n');
    const dbPath = createMinimalViewerDb(dir);

    let pid = null;
    let launchdLabel = null;
    t.after(async () => {
      if (pid && isAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      if (launchdLabel && process.platform === 'darwin') {
        try { execFileSync('launchctl', ['remove', launchdLabel], { stdio: 'ignore' }); } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    });

    const out = execFileSync(process.execPath, [
      viewer, '--detach', '--db', dbPath, '--root', 'root', '--port', '0', '--interval', '250', '--run', runId,
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...mode.extraEnv,
        T3_SWARM_HOME: dir,
        T3CODE_THREAD_ID: 'poison-thread-id',
        T3CODE_DESKTOP_HOST_SCOPE: 'poison-scope',
        CLAUDECODE: '1',
        CLAUDE_AGENT_SDK_VERSION: 'poison-sdk',
        T3_ACP_MCP_ENDPOINT: 'http://127.0.0.1:9999/mcp',
      },
    });
    const started = JSON.parse(out.trim());
    assert.equal(started.ok, true);
    assert.ok(started.port > 0);
    assert.ok(Number.isInteger(started.pid) && started.pid > 0);
    pid = started.pid;

    const pidFile = join(runsDir, `${runId}.viz.pid`);
    assert.equal(existsSync(pidFile), true);
    const pidMeta = JSON.parse(readFileSync(pidFile, 'utf8'));
    assert.equal(pidMeta.pid, pid);
    launchdLabel = pidMeta.launchdLabel || null;

    // Detached from caller process tree and free of agent/session env markers
    const parentOf = (id) => Number(execFileSync('ps', ['-p', String(id), '-o', 'ppid='], { encoding: 'utf8' }).trim());
    const ppid = parentOf(pid);
    if (ppid !== 1) {
      // Linux hands an orphan to the nearest subreaper, which is `systemd --user` in a systemd user session.
      assert.equal(process.platform, 'linux');
      assert.match(execFileSync('ps', ['-p', String(ppid), '-o', 'comm='], { encoding: 'utf8' }), /^systemd/);
      assert.equal(parentOf(ppid), 1);
    }
    const procEnv = readProcessEnv(pid);
    for (const leaked of ['T3CODE_THREAD_ID', 'T3CODE_DESKTOP_HOST_SCOPE', 'CLAUDECODE', 'CLAUDE_AGENT_SDK_VERSION', 'T3_ACP_MCP_ENDPOINT']) {
      assert.equal(procEnv.includes(leaked), false, `viewer env should not contain ${leaked}`);
    }

    // Survives SIGHUP
    process.kill(pid, 'SIGHUP');
    await delay(150);
    assert.equal(isAlive(pid), true);

    // Survives an SSE client abruptly resetting its TCP socket
    await new Promise((resolve, reject) => {
      const sock = net.connect(started.port, '127.0.0.1', () => {
        sock.write('GET /v2/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      });
      sock.once('data', () => {
        sock.resetAndDestroy();
        resolve();
      });
      sock.once('error', reject);
    });
    await delay(400);
    assert.equal(isAlive(pid), true);

    const res = await fetch(`${started.url}/v2/state`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(res.ok, true);
    const body = await res.json();
    assert.equal(body.meta.root, 'root');

    // Clean SIGTERM shutdown removes pidfile, logs stop reason, and removes launchd label
    process.kill(pid, 'SIGTERM');
    assert.equal(await waitForExit(pid), true);
    assert.equal(existsSync(pidFile), false);
    assert.match(readFileSync(started.log, 'utf8'), /stopping \(SIGTERM\)/);
    if (launchdLabel && process.platform === 'darwin') {
      await delay(200);
      const list = execFileSync('launchctl', ['list'], { encoding: 'utf8' });
      assert.equal(list.includes(launchdLabel), false, `launchd label ${launchdLabel} should be removed on shutdown`);
      launchdLabel = null;
    }
  });
}

test('viewer --detach fails fast on invalid DB path without hanging', { skip: !DatabaseSync || process.platform === 'win32', timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-viewer-bad-db-'));
  try {
    const startMs = Date.now();
    let result;
    try {
      execFileSync(process.execPath, [
        viewer, '--detach', '--db', join(dir, 'missing.sqlite'), '--root', 'root', '--port', '0',
      ], { encoding: 'utf8', env: { ...process.env, T3_SWARM_HOME: dir } });
      assert.fail('expected non-zero exit');
    } catch (err) {
      result = JSON.parse(String(err.stdout).trim());
    }
    assert.equal(result.ok, false);
    assert.match(result.output, /swarm-viz: fatal:/);
    assert.ok(Date.now() - startMs < 5_000, 'should fail fast instead of waiting 20s');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('viewer --detach without --db reads the DB under T3CODE_HOME, even though the detached env drops it', { skip: !DatabaseSync || process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-viewer-t3home-'));
  const t3Home = join(dir, 't3-custom');
  createMinimalViewerDb(join(t3Home, 'userdata'), 'statev2.sqlite');
  let pid = null;
  t.after(() => {
    if (pid && isAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  });
  const out = execFileSync(process.execPath, [viewer, '--detach', '--root', 'root', '--port', '0', '--interval', '250'], {
    encoding: 'utf8',
    env: { ...process.env, T3CODE_HOME: t3Home, T3_SWARM_HOME: dir, T3_SWARM_VIZ_NO_LAUNCHCTL: '1', T3_SWARM_VIZ_NO_SYSTEMD: '1' },
  });
  const started = JSON.parse(out.trim());
  assert.equal(started.ok, true);
  pid = started.pid;
  assert.equal(readProcessEnv(pid).includes('T3CODE_HOME'), false, 'detached env should stay clean');
  let body;
  for (let i = 0; i < 20; i++) {
    body = await (await fetch(`${started.url}/v2/state`, { signal: AbortSignal.timeout(2_000) })).json();
    if (body.nodes?.length || body.meta?.lastError) break;
    await delay(100);
  }
  assert.equal(body.meta.lastError ?? null, null);
  assert.equal(body.nodes.find((n) => n.id === 'root')?.title, 'Coordinator');
});
