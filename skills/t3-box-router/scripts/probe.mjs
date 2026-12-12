#!/usr/bin/env node
/**
 * t3-box-router probe: a read-only hardware and toolchain report for the machine it runs on (Node 18+, built-in
 * modules only, no sibling imports). It is self-contained so its source can be sent to a box in a delegated task
 * and run there with `node probe.mjs` (or `node --input-type=module -` with the source on stdin).
 *
 * What it reads, and nothing more:
 *   - os.platform(), os.arch(), the CPU count and total memory;
 *   - whether named files and directories exist (/sys/class/drm vendor IDs, /proc/driver/nvidia/gpus,
 *     /Applications/Xcode.app, the Android SDK's adb, Godot.app, Blender.app, /snap/bin/blender,
 *     Flatpak org.blender.Blender exports), and the xcode-select link;
 *   - AMD VRAM totals in /sys/class/drm/card<N>/device/mem_info_vram_{total,used}, and the Linux boot ID in
 *     /proc/sys/kernel/random/boot_id;
 *   - whether named executables are on PATH (Xvfb, xvfb-run, godot, docker, gh, adb, uv, magick, convert, rg,
 *     blender, ffmpeg, python3, nvidia-smi), by file mode only;
 *   - these environment variables only: PATH, PATHEXT, HOME, DISPLAY, WAYLAND_DISPLAY, ANDROID_HOME,
 *     ANDROID_SDK_ROOT, DEVELOPER_DIR.
 * It runs only the fixed argument vectors in PROBE_COMMANDS, without a shell, with a 5 s timeout, stdin and stderr
 * closed and an environment of PATH and HOME only: `python3 -c "import PIL"` and `python3 -c "import numpy"` (exit
 * status only) and `nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits` (numbers only). It makes no
 * network requests and writes nothing. It never looks for credentials, environment files, key stores or sign-ins
 * (no gh auth, keychain, ssh or env dump). Credential capabilities are reported only when the owner declares them
 * with --attest cred:<name>=true|false or --attest secret:<name>=true|false.
 *
 * Output: one JSON object { kind: "t3-box-router-probe", version: 1, probedAt, os, arch, cpuCores, ramGb,
 * gpu: { count, vendor, freeVramMb? }, display: { native, virtual }, tools: { xcode, ios-sim, android-sdk, godot,
 * docker, gh }, extraTools: { pil, numpy, uv, magick, rg, blender, ffmpeg }, bootId?, attestations? }. freeVramMb (the largest free
 * VRAM of one GPU, in MiB) and bootId appear only when read. Feed it to `box-router apply-probe <label>
 * [--environment-id <id>]` on the orchestrating machine.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const PROBE_KIND = "t3-box-router-probe";
export const PROBE_VERSION = 1;
const ATTESTATION_PATTERN = /^(?:cred|secret):[a-z0-9][a-z0-9._-]{0,56}$/;
const ENV_KEYS = ["PATH", "PATHEXT", "HOME", "DISPLAY", "WAYLAND_DISPLAY", "ANDROID_HOME", "ANDROID_SDK_ROOT", "DEVELOPER_DIR"];
const PCI_VENDORS = { "0x10de": "nvidia", "0x1002": "amd", "0x1022": "amd", "0x8086": "intel" };

const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_VRAM_MB = 1 << 20;

/**
 * The only programs the probe runs, by key: fixed argument vectors (no shell, no caller input). Python imports
 * report presence by exit status; nvidia-smi prints free memory per GPU in MiB.
 */
export const PROBE_COMMANDS = Object.freeze({
  pil: Object.freeze(["python3", "-c", "import PIL"]),
  numpy: Object.freeze(["python3", "-c", "import numpy"]),
  vram: Object.freeze(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"]),
});

export class AttestError extends Error {}

/**
 * Parse --attest values ("secret:build-signing=true"). Values must be exactly true or false. Errors never repeat
 * the rejected text.
 */
export function parseAttestations(values) {
  const out = {};
  for (const v of values) {
    const m = /^([^=]*)=(true|false)$/.exec(typeof v === "string" ? v : "");
    if (!m || !ATTESTATION_PATTERN.test(m[1])) {
      throw new AttestError("--attest expects cred:<name>=true|false or secret:<name>=true|false (lowercase name).");
    }
    out[m[1]] = m[2] === "true";
  }
  return out;
}

/** The real host, read-only. Tests pass their own. */
export function realHost() {
  const env = {};
  for (const k of ENV_KEYS) if (typeof process.env[k] === "string") env[k] = process.env[k];
  return {
    platform: nodeOs.platform(),
    arch: nodeOs.arch(),
    cpuCount: typeof nodeOs.availableParallelism === "function" ? nodeOs.availableParallelism() : nodeOs.cpus().length,
    totalmem: nodeOs.totalmem(),
    homedir: nodeOs.homedir(),
    env,
    exists: (p) => {
      try {
        fs.statSync(p);
        return true;
      } catch {
        return false;
      }
    },
    isExecutable: (p) => {
      try {
        if (!fs.statSync(p).isFile()) return false;
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    readdir: (p) => {
      try {
        return fs.readdirSync(p);
      } catch {
        return [];
      }
    },
    readText: (p) => {
      try {
        return fs.readFileSync(p, "utf8").slice(0, 256);
      } catch {
        return null;
      }
    },
    readlink: (p) => {
      try {
        return fs.readlinkSync(p);
      } catch {
        return null;
      }
    },
    // One of PROBE_COMMANDS by key. Returns { ok, stdout } (stdout capped at 4 KiB), or null when it cannot run.
    run: (key) => {
      if (!Object.prototype.hasOwnProperty.call(PROBE_COMMANDS, key)) return null;
      const [cmd, ...args] = PROBE_COMMANDS[key];
      const childEnv = {};
      for (const k of ["PATH", "HOME"]) if (typeof env[k] === "string") childEnv[k] = env[k];
      try {
        const stdout = execFileSync(cmd, args, { env: childEnv, encoding: "utf8", timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        return { ok: true, stdout: String(stdout).slice(0, 4096) };
      } catch (e) {
        return e?.code === "ENOENT" ? null : { ok: false, stdout: "" };
      }
    },
  };
}

/** Run one PROBE_COMMANDS entry through the host, or null when the host cannot run programs. */
function runProbe(host, key) {
  return typeof host.run === "function" ? host.run(key) : null;
}

function onPath(host, name) {
  const dirs = String(host.env.PATH || "").split(host.platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = host.platform === "win32" ? ["", ...String(host.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase())] : [""];
  for (const dir of dirs) for (const ext of exts) if (host.isExecutable(path.join(dir, name + ext))) return true;
  return false;
}

function detectGpu(host) {
  if (host.platform === "darwin") return host.arch === "arm64" ? { count: 1, vendor: "apple" } : { count: 0, vendor: null };
  if (host.platform !== "linux") return { count: 0, vendor: null };
  const nvidia = host.readdir("/proc/driver/nvidia/gpus").length;
  if (nvidia > 0) return withFreeVram({ count: nvidia, vendor: "nvidia" }, nvidiaFreeVramMb(host));
  const cards = [];
  for (const card of host.readdir("/sys/class/drm")) {
    if (!/^card\d+$/.test(card)) continue;
    const id = (host.readText(`/sys/class/drm/${card}/device/vendor`) || "").trim().toLowerCase();
    cards.push({ card, vendor: PCI_VENDORS[id] || "other" });
  }
  if (!cards.length) return { count: 0, vendor: null };
  const vendor = ["nvidia", "amd", "intel"].find((v) => cards.some((c) => c.vendor === v)) || "other";
  const mine = cards.filter((c) => c.vendor === vendor);
  const gpu = { count: mine.length, vendor };
  return vendor === "amd" ? withFreeVram(gpu, amdFreeVramMb(host, mine.map((c) => c.card))) : gpu;
}

function withFreeVram(gpu, freeVramMb) {
  return Number.isInteger(freeVramMb) ? { ...gpu, freeVramMb } : gpu;
}

/** Largest free VRAM of one GPU in MiB from nvidia-smi, or null when it is absent or prints anything unexpected. */
function nvidiaFreeVramMb(host) {
  if (!onPath(host, "nvidia-smi")) return null;
  const res = runProbe(host, "vram");
  if (!res?.ok) return null;
  const lines = res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines.every((l) => /^\d{1,7}$/.test(l))) return null;
  const free = Math.max(...lines.map(Number));
  return free <= MAX_VRAM_MB ? free : null;
}

/** Largest free VRAM of one AMD card in MiB from sysfs (amdgpu), or null. */
function amdFreeVramMb(host, cards) {
  let best = null;
  for (const card of cards) {
    const total = Number((host.readText(`/sys/class/drm/${card}/device/mem_info_vram_total`) || "").trim());
    const used = Number((host.readText(`/sys/class/drm/${card}/device/mem_info_vram_used`) || "").trim());
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(used) || total <= 0 || used < 0 || used > total) continue;
    const free = Math.floor((total - used) / 2 ** 20);
    if (free <= MAX_VRAM_MB && (best === null || free > best)) best = free;
  }
  return best;
}

/** The kernel's boot ID on Linux, when readable: it changes on every reboot. */
function bootId(host) {
  if (host.platform !== "linux") return null;
  const id = (host.readText("/proc/sys/kernel/random/boot_id") || "").trim().toLowerCase();
  return BOOT_ID_RE.test(id) ? id : null;
}

function hasBlender(host) {
  if (onPath(host, "blender")) return true;
  if (host.platform === "darwin") {
    return host.isExecutable("/Applications/Blender.app/Contents/MacOS/Blender") || host.exists("/Applications/Blender.app");
  }
  if (host.platform === "linux") {
    if (host.isExecutable("/snap/bin/blender")) return true;
    if (host.isExecutable("/var/lib/flatpak/exports/bin/org.blender.Blender")) return true;
    if (host.homedir && host.isExecutable(path.join(host.homedir, ".local/share/flatpak/exports/bin/org.blender.Blender"))) return true;
  }
  return false;
}

/** Python, media and search tools often needed on boxes: presence only. */
function extraTools(host) {
  const python = onPath(host, "python3");
  const imports = (key) => python && runProbe(host, key)?.ok === true;
  return {
    pil: imports("pil"),
    numpy: imports("numpy"),
    uv: onPath(host, "uv"),
    magick: onPath(host, "magick") || (host.platform !== "win32" && onPath(host, "convert")),
    rg: onPath(host, "rg"),
    blender: hasBlender(host),
    ffmpeg: onPath(host, "ffmpeg"),
  };
}

function xcodeDeveloperDir(host) {
  if (host.platform !== "darwin") return null;
  const candidates = [];
  if (host.env.DEVELOPER_DIR) candidates.push(host.env.DEVELOPER_DIR);
  const link = host.readlink("/var/db/xcode_select_link");
  if (link) candidates.push(link);
  candidates.push("/Applications/Xcode.app/Contents/Developer", "/Applications/Xcode-beta.app/Contents/Developer");
  return candidates.find((d) => /\.app\/Contents\/Developer\/?$/.test(d) && host.exists(path.join(d, "usr/bin/xcodebuild"))) || null;
}

function androidSdk(host) {
  const roots = [host.env.ANDROID_HOME, host.env.ANDROID_SDK_ROOT];
  if (host.homedir) roots.push(path.join(host.homedir, "Library/Android/sdk"), path.join(host.homedir, "Android/Sdk"));
  const adb = host.platform === "win32" ? "adb.exe" : "adb";
  return roots.some((r) => typeof r === "string" && r && host.isExecutable(path.join(r, "platform-tools", adb))) || onPath(host, "adb");
}

/** The probe report for `host` (default: this machine). attestations come only from the owner's flags. */
export function probeMachine({ host = realHost(), attestations = {}, now = Date.now() } = {}) {
  const osName = { darwin: "macos", linux: "linux", win32: "windows" }[host.platform] || "other";
  const developerDir = xcodeDeveloperDir(host);
  const godotApp = host.platform === "darwin" && (host.exists("/Applications/Godot.app") || host.exists("/Applications/Godot_mono.app"));
  const report = {
    kind: PROBE_KIND,
    version: PROBE_VERSION,
    probedAt: new Date(now).toISOString(),
    os: osName,
    arch: { x64: "x64", arm64: "arm64", arm: "arm" }[host.arch] || "other",
    cpuCores: Math.max(1, Math.floor(Number(host.cpuCount) || 1)),
    ramGb: Math.round((Number(host.totalmem) / 2 ** 30) * 10) / 10,
    gpu: detectGpu(host),
    display: {
      native: host.platform === "darwin" || host.platform === "win32" || Boolean(host.env.DISPLAY || host.env.WAYLAND_DISPLAY),
      virtual: onPath(host, "Xvfb") || onPath(host, "xvfb-run"),
    },
    tools: {
      xcode: Boolean(developerDir),
      "ios-sim": Boolean(developerDir) && host.exists(path.join(developerDir, "Platforms/iPhoneSimulator.platform")),
      "android-sdk": androidSdk(host),
      godot: godotApp || ["godot", "godot4", "Godot"].some((n) => onPath(host, n)),
      docker: onPath(host, "docker"),
      gh: onPath(host, "gh"),
    },
    extraTools: extraTools(host),
  };
  const boot = bootId(host);
  if (boot) report.bootId = boot;
  if (Object.keys(attestations).length) report.attestations = { ...attestations };
  return report;
}

function main(argv) {
  const attest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--attest") attest.push(argv[++i]);
    else if (a.startsWith("--attest=")) attest.push(a.slice("--attest=".length));
    else if (a === "-h" || a === "--help") {
      process.stdout.write("Usage: node probe.mjs [--attest cred:<name>=true|false] [--attest secret:<name>=true|false]\n");
      return;
    } else {
      process.stdout.write(JSON.stringify({ ok: false, error: "Unknown argument. Usage: node probe.mjs [--attest secret:<name>=true|false]" }) + "\n");
      process.exitCode = 1;
      return;
    }
  }
  try {
    process.stdout.write(JSON.stringify(probeMachine({ attestations: parseAttestations(attest) }), null, 2) + "\n");
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: e instanceof AttestError ? e.message : "Probe failed." }) + "\n");
    process.exitCode = 1;
  }
}

// Run when executed directly, or when the source arrives on stdin (no script path in argv).
const entry = process.argv[1];
const isMain = !entry || entry === "-" || (() => {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href || import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
})();
if (isMain) main(process.argv.slice(2));
