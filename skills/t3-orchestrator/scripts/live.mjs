// The T3 usage index can lag by an entire task. Replace stale rows for this
// thread's local sessions only. Never save message contents or count both sources.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

async function counters(file, provider, start, end, models, session) {
  const records = new Map();
  let previous = 0, model;
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"usage"')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; } // partial last line
    const at = Date.parse(event.timestamp);
    if (!Number.isFinite(at) || at > end) continue;
    let key, input, read, write, output, long = 0;
    if (provider === 'codex') {
      const payload = event.payload;
      if (event.type === 'turn_context') model = payload?.model;
      if (event.type !== 'event_msg' || payload?.type !== 'token_count') continue;
      const total = payload.info?.total_token_usage?.total_tokens;
      const usage = payload.info?.last_token_usage;
      if (!usage || !Number.isFinite(total) || total <= previous) continue;
      previous = total;
      if (at < start) continue;
      key = 'codex:' + session + ':' + total;
      read = usage.cached_input_tokens ?? 0;
      input = usage.input_tokens - read;
      output = usage.output_tokens;
      write = 0;
    } else {
      const message = event.message, usage = message?.usage;
      if (event.type !== 'assistant' || !message?.id || !usage || at < start) continue;
      model = message.model;
      key = message.id + ':' + (event.requestId ?? '');
      input = usage.input_tokens;
      read = usage.cache_read_input_tokens;
      write = usage.cache_creation_input_tokens;
      output = usage.output_tokens;
      long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    }
    if (!model || !Number.isFinite(input) || !Number.isFinite(output)) continue;
    let index = models.indexOf(model);
    if (index < 0) index = models.push(model) - 1;
    records.set(key, [at, index, session, input, read, write, output, 0, key, null, null, null, null, long]);
  }
  return [...records.values()];
}

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

export async function updateLive(cache, sessions, start, end, home) {
  const ids = new Set([...sessions].filter(id => /^[a-f0-9-]{36}$/i.test(id)));
  if (!ids.size) return;
  const files = new Map();
  function find(dir, levels, provider) {
    for (const entry of entries(dir)) {
      const file = path.join(dir, entry.name);
      if (levels && entry.isDirectory()) find(file, levels - 1, provider);
      if (levels || !entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const id = entry.name.slice(-42, -6);
      if (ids.has(id)) files.set(file, { id, provider });
    }
  }
  find(path.join(home, '.codex', 'sessions'), 3, 'codex');
  find(path.join(home, '.claude', 'projects'), 1, 'claude');
  for (const [file, { id, provider }] of files) {
    try {
      const old = cache.files[file];
      if (old?.s === fs.statSync(file).size) continue;
      let index = cache.sessions.indexOf(id);
      if (index < 0) index = cache.sessions.push(id) - 1;
      const rows = await counters(file, provider, start, end, cache.models, index);
      if (rows.length && rows.length >= (old?.r ?? []).filter(r => r[0] >= start && r[0] <= end).length) {
        cache.files[file] = { p: provider, r: rows };
      }
    } catch { /* An archived or rotating file can disappear between discovery and read. */ }
  }
}
