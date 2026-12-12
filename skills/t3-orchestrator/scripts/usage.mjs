import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { updateLive } from './live.mjs';

// Only use the local usage index. A context-window snapshot is not cumulative usage.
export function summarize(cache, rates, sessions, start, end) {
  const seen = new Set();
  const covered = new Set();
  let tokens = 0, reads = 0, cost = 0, priced = true, last = null;
  for (const [file, value] of Object.entries(cache.files)) {
    const parent = file.split('/subagents/')[0].split('/').pop();
    for (const row of value.r ?? []) {
      const [at, model, idx, input, cached, writes, output, , key] = row;
      if (at < start || at > end || (key && seen.has(key))) continue;
      const session = file.includes('/subagents/') ? parent : cache.sessions[idx];
      if (!sessions.has(session)) continue;
      const counts = [input, cached, writes, output].map(x => x ?? 0);
      if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) continue;
      if (key) seen.add(key);
      covered.add(session);
      last = Math.max(last ?? 0, at);
      const [fresh, read, write, out] = counts;
      tokens += fresh + write + out;
      reads += read;
      const name = cache.models[model];
      const rate = rates[name] ?? rates['anthropic/' + name] ?? rates['openai/' + name];
      const hour = value.p === 'claude' ? Math.min(write, row[13] || 0) : 0;
      for (const [count, price] of [
        [fresh, rate?.input_cost_per_token], [read, rate?.cache_read_input_token_cost],
        [write - hour, rate?.cache_creation_input_token_cost],
        [hour, rate?.cache_creation_input_token_cost_above_1hr], [out, rate?.output_cost_per_token],
      ]) {
        if (!count) continue;
        if (Number.isFinite(price)) cost += count * price;
        else priced = false;
      }
    }
  }
  return {
    tokens: last === null ? null : tokens, cacheReads: last === null ? null : reads,
    estimatedUsd: last !== null && priced ? Number(cost.toFixed(5)) : null,
    lastRecordMs: last, coveredSessions: covered.size, indexedSessions: sessions.size,
  };
}

export async function usage(start, end) {
  const root = process.env.T3CODE_THREAD_ID;
  if (!root) return { coverage: 'unavailable', tokens: null };
  const dir = path.join(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), 'userdata');
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path.join(dir, 'statev2.sqlite'), { readOnly: true });
    const children = db.prepare(`SELECT child_thread_id AS child, origin, provider FROM orchestration_v2_projection_subagents
      WHERE thread_id = ? AND started_at >= ? AND started_at <= ?`);
    // The current binding can predate the decision and remain unchanged until turn end.
    const bindings = db.prepare(`SELECT json_extract(payload_json,'$.nativeThreadRef.nativeId') AS id
      FROM orchestration_v2_projection_provider_threads p WHERE thread_id = ?
      AND (updated_at >= ? OR provider_thread_id = (SELECT active_provider_thread_id
        FROM orchestration_v2_projection_threads WHERE thread_id = p.thread_id))`);
    const retries = db.prepare(`SELECT count(*) AS n FROM orchestration_v2_projection_run_attempts
      WHERE thread_id = ? AND attempt_ordinal > 1
      AND json_extract(payload_json, '$.startedAt') BETWEEN ? AND ?`);
    const threads = new Set([root]), sessions = new Set();
    const from = new Date(start).toISOString(), to = new Date(end).toISOString();
    let missing = 0, providerRetries = 0;
    for (const thread of threads) {
      providerRetries += retries.get(thread, from, to).n;
      const ids = bindings.all(thread, from).filter(row => row.id);
      if (!ids.length) missing++;
      for (const row of ids) sessions.add(row.id);
      for (const row of children.all(thread, from, to)) {
        if (row.origin === 'provider_native' && row.provider === 'claudeAgent') continue; // under the parent file
        if (row.child) threads.add(row.child);
        else missing++; // remote or unresolved
      }
    }
    const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    db.close();
    db = null;
    let cache;
    try { cache = read('usage-scan-cache-v18.json'); }
    catch { cache = { files: {}, models: [], sessions: [] }; }
    await updateLive(cache, sessions, start, end, os.homedir());
    let rates = {};
    try { rates = read('usage-model-rates.json').document ?? {}; } catch {}
    const totals = summarize(cache, rates, sessions, start, end);
    return { ...totals, providerRetries, missingThreads: missing, coverage: totals.tokens === null ? 'unavailable'
      : missing || totals.coveredSessions < sessions.size ? 'partial' : 'local-snapshot' };
  } catch {
    // Node 18, a locked/unavailable index or a different schema must never block execution.
    return { coverage: 'unavailable', tokens: null };
  } finally {
    db?.close();
  }
}
