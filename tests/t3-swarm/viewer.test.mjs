import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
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
