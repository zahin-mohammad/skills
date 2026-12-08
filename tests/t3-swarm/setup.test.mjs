import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, initRun, swarmScript } from './helpers.mjs';

test('draft-config auto-generates a valid config from capabilities, preserves weights, and prunes dead models', (t) => {
  const f = fixture(t);
  const caps = {
    providers: [
      {
        providerInstanceId: 'claudeAgent',
        canRunChildTask: true,
        models: [
          { id: 'claude-fable-5-2', options: [{ id: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }] },
          { id: 'claude-opus-5-5', options: [{ id: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }] },
          { id: 'claude-haiku-5-5', options: [{ id: 'effort', values: ['low', 'medium', 'high'] }] },
        ],
      },
      {
        providerInstanceId: 'antigravity',
        canRunChildTask: true,
        models: [
          { id: 'gemini-4-neon', options: [{ id: 'thought_level', values: ['low', 'medium', 'high', 'xhigh'] }] },
          { id: 'claude-sonnet-5-5', options: [{ id: 'thought_level', values: ['low', 'medium', 'high'] }] },
          { id: 'gemini-pro-orchestrator', options: [{ id: 'thought_level', values: ['low', 'medium'] }] },
          { id: 'default' },
          { id: 'provider-free/sample-model' },
        ],
      },
    ],
  };
  const capsPath = path.join(f.dir, 'caps.json');
  fs.writeFileSync(capsPath, JSON.stringify(caps));

  const res = f.swOk('draft-config', '--capabilities', capsPath);
  assert.equal(res.written, false);
  assert.equal(res.validation.errors.length, 0);
  assert.ok(res.pruned.some((p) => p.id === 'antigravity:gemini-4-argon'), 'prunes unadvertised model');
  assert.equal(res.draft.weights.buckets.claudeAgent, 10, 'preserves existing user weight');
  assert.equal(res.draft.providers.antigravity.depthMap.deep, 'high', 'safe baseline across sibling models');
  const neon = res.draft.workers.heavy.find((w) => w.model === 'gemini-4-neon');
  assert.equal(neon.depthMap.deep, 'xhigh', 'per-model override for xhigh-capable model');
  assert.notEqual(res.draft.providers.claudeAgent.depthMap.deep, 'max', 'never defaults deep to max');
  const allWorkerIds = Object.values(res.draft.workers).flat().map((w) => w.model);
  assert.ok(!allWorkerIds.includes('default'), 'filters out placeholder default id');
  assert.ok(!allWorkerIds.includes('gemini-pro-orchestrator'), 'filters out orchestrator meta alias');
  assert.ok(!allWorkerIds.includes('provider-free/sample-model'), 'filters out free-tier clutter');

  // --write saves atomically and passes doctor
  const outConfig = path.join(f.dir, 'written-config.json');
  const saved = f.call(swarmScript, ['draft-config', '--capabilities', capsPath, '--write', '--config', outConfig]);
  assert.equal(saved.status, 0);
  assert.equal(saved.json.written, true);
  assert.ok(fs.existsSync(outConfig));
  const doc = f.call(swarmScript, ['doctor', '--config', outConfig, '--capabilities', capsPath]);
  assert.equal(doc.status, 0);
  assert.equal(doc.json.ok, true);
  assert.deepEqual(doc.json.capabilityCheck.notAdvertised, []);
});

test('dispatched batch form records a whole wave in one call', (t) => {
  const f = fixture(t);
  const run = initRun(f);
  const wave = f.swOk('pick-workers', 'balanced', 'fast', '--run', run, '--compact');
  const [a, b] = wave.picks;
  const disp = f.swOk('dispatched', '--run', run, `${a.waveSlot}=thread-a@swarm/branch-a`, `${b.waveSlot}=thread-b`);
  assert.equal(disp.count, 2);
  assert.equal(disp.workers[0].thread, 'thread-a');
  assert.equal(disp.workers[0].branch, 'swarm/branch-a');
  assert.equal(disp.workers[1].thread, 'thread-b');
});
