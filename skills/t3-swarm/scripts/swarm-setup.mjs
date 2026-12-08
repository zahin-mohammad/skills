/**
 * Auto-draft and refresh ~/.t3/swarm/config.json from live `orchestrator_capabilities` JSON.
 * Pure, zero external dependencies (Node 18+).
 */

const DEPTH_OPTION_CANDIDATES = ["effort", "reasoningEffort", "thought_level", "thinking"];

// Known depth option value ladders (lowest to highest, excluding extreme max/ultra unless asked).
function buildDepthMapFromValues(values) {
  if (!Array.isArray(values) || !values.length) return null;
  const set = new Set(values.map((v) => String(v)));
  const pick = (...opts) => opts.find((o) => set.has(o));
  const low = pick("low", "minimal", "off", values[0]);
  const medium = pick("medium", "default", "low", values[0]);
  const high = pick("high", "medium", "low", values[0]);
  const deep = pick("xhigh", "high", "medium", "low", values[0]);
  return { low, medium, high, deep };
}

function detectModelDepth(model) {
  const opts = Array.isArray(model?.options) ? model.options : [];
  for (const id of DEPTH_OPTION_CANDIDATES) {
    const found = opts.find((o) => o && o.id === id && Array.isArray(o.values) && o.values.length > 0);
    if (found) {
      return { depthOption: id, depthMap: buildDepthMapFromValues(found.values), values: found.values };
    }
  }
  return { depthOption: null, depthMap: null, values: [] };
}

function sameDepthMap(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.low === b.low && a.medium === b.medium && a.high === b.high && a.deep === b.deep;
}

// Generic filter for meta/placeholder/free-tier/orchestrator-alias model IDs that shouldn't be auto-added
// to a fresh config (existing user-configured models are always kept if still advertised).
function isNoiseModelId(modelId) {
  const m = String(modelId || "").trim().toLowerCase();
  if (!m) return true;
  if (/^(?:default|auto|none|custom)$/.test(m)) return true;
  if (/(?:^|[-_/:])orchestrator(?:$|[-_/:])/.test(m)) return true;
  if (/(?:^|[-_/:])free(?:$|[-_/:])/.test(m)) return true;
  return false;
}

// Heuristic tier classification from model ID (conservative, version-agnostic across providers).
function classifyModel(modelId) {
  const m = String(modelId || "").toLowerCase();
  const isFast = /haiku|flash|mini|nano|lite|spark|small|fast/.test(m);
  const isLeadStrong = /fable|opus|sol\b|neon|pro\b|astra|o3|o1/.test(m) && !isFast;
  const isHeavy = isLeadStrong || (/heavy|reasoning/.test(m) && !isFast);
  if (isFast) return { tier: "fast", leadRank: 0 };
  if (/fable/.test(m)) return { tier: "heavy", leadRank: 100 };
  if (/opus/.test(m)) return { tier: "heavy", leadRank: 90 };
  if (/sol\b|astra/.test(m)) return { tier: "heavy", leadRank: 85 };
  if (/neon|pro\b/.test(m)) return { tier: "heavy", leadRank: 80 };
  if (isHeavy) return { tier: "heavy", leadRank: 70 };
  return { tier: "balanced", leadRank: 40 };
}

function extractProviders(capabilities) {
  const list = Array.isArray(capabilities) ? capabilities : [capabilities];
  const byId = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const root = item.structuredContent ?? item;
    for (const p of Array.isArray(root.providers) ? root.providers : []) {
      if (!p || typeof p.providerInstanceId !== "string") continue;
      const cur = byId.get(p.providerInstanceId);
      if (!cur) {
        byId.set(p.providerInstanceId, { ...p, models: [...(p.models || [])] });
      } else {
        const seen = new Set(cur.models.map((m) => (typeof m === "string" ? m : m?.id)));
        for (const m of p.models || []) {
          const id = typeof m === "string" ? m : m?.id;
          if (id && !seen.has(id)) {
            cur.models.push(m);
            seen.add(id);
          }
        }
        if (p.canRunChildTask === true) cur.canRunChildTask = true;
      }
    }
  }
  return [...byId.values()];
}

/**
 * Draft or refresh a t3-swarm config from live orchestrator_capabilities output.
 * Preserves existing user weights, defaults, statusUpdates, viewer, watchdog, usageProbes,
 * and custom provider bucket/staticOptions when `existing` is supplied.
 */
export function draftConfigFromCapabilities(capabilities, { existing = null, scriptPath = null } = {}) {
  const providersList = extractProviders(capabilities);
  const eligibleProviders = providersList.filter((p) => p.canRunChildTask === true && Array.isArray(p.models) && p.models.length > 0);
  if (!eligibleProviders.length) {
    return { ok: false, error: "No enabled providers with canRunChildTask === true and models were found in capabilities." };
  }

  const advertisedByProv = new Map();
  const completeByProv = new Map();
  const modelMeta = new Map(); // provider:model -> { depthOption, depthMap, model }

  for (const p of eligibleProviders) {
    const pid = p.providerInstanceId;
    const ids = new Set();
    completeByProv.set(pid, !(Number(p.omittedModels) > 0));
    for (const raw of p.models) {
      const m = typeof raw === "string" ? { id: raw } : raw;
      if (!m?.id) continue;
      ids.add(m.id);
      modelMeta.set(`${pid}:${m.id}`, detectModelDepth(m));
    }
    advertisedByProv.set(pid, ids);
  }

  // Build provider entries (merging existing custom bucket/staticOptions/maxDepth)
  const providers = {};
  for (const p of eligibleProviders) {
    const pid = p.providerInstanceId;
    const prev = existing?.providers?.[pid] || {};
    const depths = [...(advertisedByProv.get(pid) || [])].map((id) => modelMeta.get(`${pid}:${id}`)).filter(Boolean);
    const withOpt = depths.filter((d) => d.depthOption);
    const depthOption = withOpt.length ? withOpt[0].depthOption : null;
    // Choose the safest baseline depthMap (common values across models; prefer "high" for deep when sibling models differ)
    let depthMap = null;
    if (depthOption) {
      const maps = withOpt.map((d) => d.depthMap).filter(Boolean);
      const allHaveXhigh = maps.length > 0 && maps.every((m) => m.deep === "xhigh");
      depthMap = {
        low: maps[0]?.low || "low",
        medium: maps[0]?.medium || "medium",
        high: maps[0]?.high || "high",
        deep: allHaveXhigh ? "xhigh" : (maps.find((m) => m.deep === "high")?.deep || maps[0]?.high || "high"),
      };
    }
    const entry = {
      ...(prev.bucket ? { bucket: prev.bucket } : {}),
      depthOption,
      ...(depthMap ? { depthMap } : {}),
      ...(prev.staticOptions ? { staticOptions: { ...prev.staticOptions } } : {}),
      ...(!depthOption ? { maxDepth: prev.maxDepth || "medium" } : prev.maxDepth ? { maxDepth: prev.maxDepth } : {}),
    };
    providers[pid] = entry;
  }

  // Helper to construct a model entry with per-model depthMap override only when it differs from provider baseline
  const makeEntry = (pid, modelId, prevEntry = null) => {
    const meta = modelMeta.get(`${pid}:${modelId}`);
    const base = providers[pid]?.depthMap;
    const out = { provider: pid, model: modelId };
    if (prevEntry?.bucket) out.bucket = prevEntry.bucket;
    if (prevEntry?.weight !== undefined) out.weight = prevEntry.weight;
    if (prevEntry?.maxDepth) out.maxDepth = prevEntry.maxDepth;
    if (meta?.depthMap && base && !sameDepthMap(meta.depthMap, base)) {
      const diff = {};
      for (const k of ["low", "medium", "high", "deep"]) {
        if (meta.depthMap[k] !== base[k]) diff[k] = meta.depthMap[k];
      }
      if (Object.keys(diff).length) out.depthMap = diff;
    }
    return out;
  };

  const pruned = [];
  const isKept = (pid, modelId) => {
    const ids = advertisedByProv.get(pid);
    if (!ids) return false;
    if (ids.has(modelId)) return true;
    // Keep models from providers with omittedModels > 0 (partial list) unless provider itself is gone
    if (completeByProv.get(pid) === false) return true;
    return false;
  };

  // Start from existing leads/workers (pruning dead ones), then fill in newly advertised models.
  const workers = { heavy: [], balanced: [], fast: [] };
  const leads = [];
  const seenLead = new Set();
  const seenWorker = new Set();

  if (existing) {
    for (const l of existing.leads || []) {
      const key = `${l.provider}:${l.model}`;
      if (isKept(l.provider, l.model)) {
        leads.push(makeEntry(l.provider, l.model, l));
        seenLead.add(key);
      } else {
        pruned.push({ role: "lead", id: key, reason: "not advertised by provider" });
      }
    }
    for (const tier of ["heavy", "balanced", "fast"]) {
      for (const w of existing.workers?.[tier] || []) {
        const key = `${w.provider}:${w.model}`;
        if (isKept(w.provider, w.model)) {
          workers[tier].push(makeEntry(w.provider, w.model, w));
          seenWorker.add(`${tier}:${key}`);
        } else {
          pruned.push({ role: `workers.${tier}`, id: key, reason: "not advertised by provider" });
        }
      }
    }
  }

  const added = [];
  const skipped = [];
  const leadCandidates = [];
  for (const p of eligibleProviders) {
    const pid = p.providerInstanceId;
    const addedPerTier = { heavy: 0, balanced: 0, fast: 0 };
    for (const raw of p.models) {
      const id = typeof raw === "string" ? raw : raw?.id;
      if (!id) continue;
      const key = `${pid}:${id}`;
      const alreadyAnywhere = ["heavy", "balanced", "fast"].some((t) => seenWorker.has(`${t}:${key}`));
      if (alreadyAnywhere) continue;
      if (isNoiseModelId(id)) {
        skipped.push({ provider: pid, id, reason: "meta/free/default alias" });
        continue;
      }
      const cls = classifyModel(id);
      if (cls.leadRank >= 70 && !seenLead.has(key)) {
        leadCandidates.push({ pid, id, key, rank: cls.leadRank });
      }
      // Keep multi-model registries concise: auto-add at most 2 models per provider per tier.
      if (addedPerTier[cls.tier] >= 2) continue;
      workers[cls.tier].push(makeEntry(pid, id));
      seenWorker.add(`${cls.tier}:${key}`);
      addedPerTier[cls.tier] += 1;
      added.push({ role: `workers.${cls.tier}`, id: key });
    }
  }

  // Ensure leads has strong multi-bucket coverage (at least 2 buckets when >=2 providers exist)
  leadCandidates.sort((a, b) => b.rank - a.rank);
  const leadBuckets = new Set(leads.map((l) => providers[l.provider]?.bucket || l.bucket || l.provider));
  for (const c of leadCandidates) {
    if (leads.length >= 4 && leadBuckets.size >= 2) break;
    const b = providers[c.pid]?.bucket || c.pid;
    if (leads.length === 0 || !leadBuckets.has(b) || leads.length < 2) {
      leads.push(makeEntry(c.pid, c.id));
      seenLead.add(c.key);
      leadBuckets.add(b);
      added.push({ role: "lead", id: c.key });
    }
  }
  // Fallback if no model matched high leadRank
  if (!leads.length && workers.heavy.length) {
    leads.push({ ...workers.heavy[0] });
    added.push({ role: "lead", id: `${workers.heavy[0].provider}:${workers.heavy[0].model}` });
  } else if (!leads.length && workers.balanced.length) {
    leads.push({ ...workers.balanced[0] });
    added.push({ role: "lead", id: `${workers.balanced[0].provider}:${workers.balanced[0].model}` });
  }

  // Preserve existing bucket weights for buckets still present; default 1 for new buckets.
  const activeBuckets = new Set();
  for (const l of leads) activeBuckets.add(l.bucket || providers[l.provider]?.bucket || l.provider);
  for (const t of ["heavy", "balanced", "fast"]) {
    for (const w of workers[t]) activeBuckets.add(w.bucket || providers[w.provider]?.bucket || w.provider);
  }
  const prevWeights = existing?.weights?.buckets || {};
  const bucketWeights = {};
  for (const b of [...activeBuckets].sort()) {
    bucketWeights[b] = typeof prevWeights[b] === "number" ? prevWeights[b] : 1;
  }

  const draft = {
    version: 1,
    ...(scriptPath ? { scriptPath } : existing?.scriptPath ? { scriptPath: existing.scriptPath } : {}),
    allowProjectOverride: existing?.allowProjectOverride ?? false,
    defaults: {
      leadDepth: "high",
      workerDepth: "medium",
      cooldownMinutes: 60,
      maxWorkerLoops: 2,
      maxParallelWorkers: 4,
      antiCannibalization: true,
      worktreeForParallelEdits: true,
      leadFallbackToHeavy: true,
      ...(existing?.defaults || {}),
    },
    weights: {
      ...(existing?.weights || {}),
      buckets: bucketWeights,
      leadBucketMultiplier: existing?.weights?.leadBucketMultiplier ?? 0.5,
      leadSelection: existing?.weights?.leadSelection ?? "priority",
    },
    ...(existing?.bucketAliases ? { bucketAliases: { ...existing.bucketAliases } } : {}),
    ...(existing?.usageProbes ? { usageProbes: { ...existing.usageProbes } } : {}),
    ...(existing?.watchdog ? { watchdog: { ...existing.watchdog } } : {}),
    statusUpdates: existing?.statusUpdates ?? { enabled: false, intervalMinutes: 30 },
    viewer: existing?.viewer ?? { enabled: false },
    providers,
    leads,
    workers,
  };

  return { ok: true, draft, pruned, added, skipped, providersDiscovered: eligibleProviders.map((p) => p.providerInstanceId) };
}
