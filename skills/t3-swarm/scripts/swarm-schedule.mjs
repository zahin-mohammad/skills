/**
 * T3 Code scheduled status-update helper (ACP MCP CLI bridge).
 *
 * Some provider harnesses (notably Antigravity/Gemini) drop T3 Code's `schedule_task`
 * MCP tool from their model tool declarations because its webhook `schedule.filters.items`
 * schema uses `anyOf` on an array's `items`, even though T3 Code's MCP server still serves
 * `schedule_task` and exposes the documented ACP CLI bridge (`T3_ACP_MCP_NODE` /
 * `T3_ACP_MCP_CALL`). This module wraps that bridge cleanly with zero external deps.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 1440 * 60_000;

export function acpBridgeAvailable(env = process.env) {
  return Boolean((env.T3_ACP_MCP_NODE && env.T3_ACP_MCP_NODE.trim()) || (env.T3_ACP_MCP_CALL && env.T3_ACP_MCP_CALL.trim()));
}

export function encodeAcpJson(payload) {
  return JSON.stringify(payload).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function summarizeExecError(err) {
  const raw = [err?.stderr, err?.stdout, err?.message]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n")
    .trim();
  if (!raw) return "acp-mcp-call failed";
  const bridgeLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("AcpMcpBridgeError:") || l.startsWith("Error:"));
  if (bridgeLine) return bridgeLine;
  return raw.split(/\r?\n/)[0].slice(0, 400);
}

function extractToolError(parsed) {
  if (Array.isArray(parsed?.content)) {
    const texts = parsed.content
      .filter((c) => c && typeof c.text === "string" && c.text.trim())
      .map((c) => c.text.trim());
    if (texts.length) return texts.join(" ");
  }
  if (typeof parsed?.structuredContent?.error === "string" && parsed.structuredContent.error.trim()) {
    return parsed.structuredContent.error.trim();
  }
  return "MCP tool returned an error";
}

export function callAcpMcp(
  toolName,
  payload = {},
  { env = process.env, timeoutMs = 15_000, runner = execFileSync, platform = process.platform } = {}
) {
  const nodeBin = env.T3_ACP_MCP_NODE?.trim();
  const entrypoint = env.T3_ACP_MCP_ENTRYPOINT?.trim();
  const winBin = env.T3_ACP_MCP_CALL?.trim();
  if (!nodeBin && !winBin) {
    return {
      ok: false,
      code: "no_acp_bridge",
      error: "T3 ACP MCP CLI bridge is unavailable (neither T3_ACP_MCP_NODE nor T3_ACP_MCP_CALL is set).",
    };
  }

  const input = encodeAcpJson(payload);
  let stdout;
  try {
    if (nodeBin) {
      const args = [...(entrypoint ? [entrypoint] : []), "acp-mcp-call", toolName, "-"];
      stdout = runner(nodeBin, args, {
        input,
        encoding: "utf8",
        timeout: timeoutMs,
        env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else if (platform === "win32" && /\.(cmd|bat)$/i.test(winBin)) {
      stdout = runner(env.ComSpec || "cmd.exe", ["/d", "/s", "/c", winBin, toolName, "-"], {
        input,
        encoding: "utf8",
        timeout: timeoutMs,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else {
      stdout = runner(winBin, [toolName, "-"], {
        input,
        encoding: "utf8",
        timeout: timeoutMs,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
  } catch (err) {
    return { ok: false, code: "exec_error", error: summarizeExecError(err) };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(stdout || "").trim());
  } catch (err) {
    return {
      ok: false,
      code: "invalid_json",
      error: `Invalid JSON from acp-mcp-call ${toolName}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (parsed?.isError === true) {
    return { ok: false, code: "mcp_error", error: extractToolError(parsed), raw: parsed };
  }

  return { ok: true, result: parsed?.structuredContent ?? parsed, raw: parsed };
}

export function parseLeadSpecs(raw) {
  if (!raw || typeof raw !== "string") return [];
  const leads = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0 && eq < trimmed.length - 1) {
      leads.push({ stream: trimmed.slice(0, eq).trim(), threadId: trimmed.slice(eq + 1).trim() });
    } else {
      leads.push({ stream: null, threadId: trimmed });
    }
  }
  return leads;
}

export function slugFromRunId(runId) {
  if (!runId || typeof runId !== "string") return "run";
  const m = runId.match(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)-[0-9a-f]{4}$/);
  return m ? m[1] : runId;
}

export function validateEveryMs(raw) {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < MIN_INTERVAL_MS || n > MAX_INTERVAL_MS) {
    return { ok: false, error: `everyMs must be an integer between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS}.` };
  }
  return { ok: true, everyMs: n };
}

export function buildStatusPrompt({ runId = null, statePath = null, leads = [], streamLedgers = [], scriptPath = null, configPath = null, everyMs = 30 * 60_000 } = {}) {
  const lines = [];
  const minutes = Math.max(1, Math.round(everyMs / 60_000));
  lines.push(`Periodic status check-in for t3-swarm${runId ? ` run \`${runId}\`` : ""}.`);
  if (statePath) lines.push(`- Ledger: \`${statePath}\``);
  if (streamLedgers.length) {
    lines.push(
      `- Workstream ledgers: ${streamLedgers.map((s) => `${s.name}=\`${s.statePath}\``).join(", ")}`
    );
  }
  if (leads.length) {
    const leadList = leads.map((l) => (l.stream ? `${l.stream}=\`${l.threadId}\`` : `\`${l.threadId}\``)).join(", ");
    lines.push(`- Active Lead thread(s): ${leadList}`);
  }
  const watch = `node "${scriptPath || "<swarm.mjs>"}" watchdog --run ${runId || "<runId>"} --since ${minutes}m --tick${configPath ? ` --config "${configPath}"` : ""}`;
  lines.push(
    "Keep this tick cheap: one script call, no other reads unless a step below says so. The Lead's own watchdog acts on workers; this is its backstop.",
    `1. Run \`${watch}\`. Don't read the ledger or any worker thread.`,
    "2. `post: false`: end the turn without writing anything.",
    "3. Finished (`ledgerStatus` `COMPLETE`/`ESCALATE`, or `verdict` `FINISHED`): `t3_thread_read` the Lead (`view: \"messages\"`, `limit: 3`), call `delete_scheduled_task`, and handle the outcome normally.",
    "4. Otherwise post 2-4 lines from `update`: the ETA and critical-path line first (or \"No ETA in the ledger\" if absent), then what is slow or stalled, then what landed, and the elapsed time.",
    "5. `verdict: \"STALLED\"`: `t3_thread_read` the Lead (`view: \"activity\"`, `limit: 5`). If it is `cancelled`, `interrupted`, missing, or `failed` with no active workers, call `delete_scheduled_task`, report the stopped state once, and do not revive a user-cancelled run. Send the Lead its `prod` in one `t3_thread_send` (`mode: \"auto\"`) only when `leadWatchdog.armed` is false or the same workers are in `repeat` (the Lead's watchdog didn't act); add \"Arm your watchdog: watchdog arm --run <runId>.\" if it is unarmed. Prod once per stall: if they are still in `repeat` after your prod, tell the user what is stuck and what you suggest instead. With `leadCheck` (no worker in flight), prod only if the Lead has made no tool call for 20 min: \"Watchdog: nothing has landed for <n> min and no worker is running. Continue the run, or say what blocks it.\"",
    "6. `SLOW` workers: report them; send `slowProd` to the Lead only if they are in `repeat`.",
    "7. Never `t3_thread_read` a worker thread: reading a child's final result marks it delivered before the Lead gets it."
  );
  return lines.join("\n");
}

export function scheduleMetaPath(runsDir, runId) {
  return path.join(runsDir, `${runId}.schedule.json`);
}

export function readScheduleMeta(runsDir, runId) {
  const p = scheduleMetaPath(runsDir, runId);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

export function writeScheduleMeta(runsDir, runId, meta) {
  const p = scheduleMetaPath(runsDir, runId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, p);
  return p;
}

export function removeScheduleMeta(runsDir, runId) {
  const p = scheduleMetaPath(runsDir, runId);
  try {
    fs.unlinkSync(p);
    return true;
  } catch {
    return false;
  }
}
