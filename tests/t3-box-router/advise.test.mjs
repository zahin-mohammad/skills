import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decide } from "../../skills/t3-box-router/scripts/engine.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "skills/t3-box-router/scripts/box-router.mjs");

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

function freshObs(envId, { link = {}, providers = ["claudeAgent"], projects = { "github.com/owner/repo": `proj-${envId}` } } = {}) {
  return {
    environmentId: envId,
    link: { observedAt: iso(NOW - MIN), validUntil: iso(NOW + 14 * MIN), value: { status: "reachable", access: "full-access", expiresAt: iso(NOW + 72 * HOUR), lastError: null, ...link } },
    providers: { observedAt: iso(NOW - MIN), validUntil: iso(NOW + 23 * HOUR), value: providers },
    projects: { observedAt: iso(NOW - MIN), validUntil: iso(NOW + 23 * HOUR), value: projects },
  };
}

function mkConfig() {
  return {
    version: 1,
    defaults: { minLinkHours: 24, linkTtlMinutes: 15, factTtlHours: 24, slotTtlMinutes: 180, leaseTtlHours: 24, cooldownMinutes: 30 },
    local: { tags: ["macos", "arm64", "blender"], priority: 0, maxConcurrent: 4, exclusive: [] },
    machines: {
      "render-box": {
        kind: "always-on",
        environmentId: "env-render",
        tags: ["linux", "x64", "gpu", "gpu-nvidia", "blender"],
        priority: 10,
        maxConcurrent: 6,
        exclusive: ["gpu"],
        worktreeRoot: "~/work",
      },
    },
    repos: {},
  };
}

function mkState(obs = { "render-box": freshObs("env-render") }) {
  return { version: 1, observations: obs, health: {}, leases: {}, slots: {} };
}

describe("engine advise & higherTierSkipped", () => {
  test("recommends delegate on clean pushed repo without booking a slot", () => {
    const state = mkState();
    const before = structuredClone(state);
    const out = decide("advise", {
      config: mkConfig(),
      state,
      options: { needs: ["blender"], git: { isGitRepo: true, branch: "main", dirty: false, unpushed: false, upstream: true, ahead: 0 } },
      repo: "github.com/owner/repo",
      now: NOW,
    });
    assert.deepEqual(out.state, before);
    assert.equal(out.result.ok, true);
    assert.equal(out.result.recommend, "delegate");
    assert.equal(out.result.ready, true);
    assert.equal(out.result.action, "place_and_delegate");
    assert.equal(out.result.machine.label, "render-box");
    assert.deepEqual(out.result.target, { environmentId: "env-render", projectId: "proj-env-render" });
    assert.deepEqual(out.result.blockers, []);
  });

  test("recommends handoff for --iterative and surfaces dirty_tree and unpushed blockers", () => {
    const clean = decide("advise", {
      config: mkConfig(),
      state: mkState(),
      options: { iterative: true, needs: ["blender"], git: { isGitRepo: true, branch: "main", dirty: false, unpushed: false } },
      repo: "github.com/owner/repo",
      now: NOW,
    }).result;
    assert.equal(clean.recommend, "handoff");
    assert.equal(clean.ready, true);
    assert.equal(clean.action, "t3_thread_handoff");
    assert.match(clean.next, /t3_thread_handoff/);

    const dirty = decide("advise", {
      config: mkConfig(),
      state: mkState(),
      options: { iterative: true, needs: ["blender"], git: { isGitRepo: true, branch: "feat", dirty: true, unpushed: true, upstream: true, ahead: 2 } },
      repo: "github.com/owner/repo",
      now: NOW,
    }).result;
    assert.equal(dirty.recommend, "handoff");
    assert.equal(dirty.ready, false);
    assert.deepEqual(dirty.blockers.map((b) => b.code), ["dirty_tree", "unpushed"]);
  });

  test("lifts no_project higher-tier miss on both advise and place with clone+create+observe fix", () => {
    const state = mkState({ "render-box": freshObs("env-render", { projects: { "github.com/owner/other": "p-other" } }) });
    const advised = decide("advise", {
      config: mkConfig(),
      state,
      options: { needs: ["blender"] },
      repo: "github.com/owner/repo",
      now: NOW,
    }).result;
    assert.equal(advised.ok, true);
    assert.equal(advised.recommend, "local");
    assert.equal(advised.ready, true);
    assert.deepEqual(advised.blockers, []);
    assert.equal(advised.higherTierSkipped.length, 1);
    assert.equal(advised.higherTierSkipped[0].code, "no_project");
    assert.equal(advised.higherTierSkipped[0].label, "render-box");
    assert.match(advised.higherTierSkipped[0].fix, /t3_project_clone \+ t3_project_create/);
    assert.match(advised.higherTierSkipped[0].fix, /re-observe t3_project_list/);

    let n = 0;
    const placed = decide("place", {
      config: mkConfig(),
      state,
      options: { needs: ["blender"] },
      repo: "github.com/owner/repo",
      now: NOW,
      newId: () => `s${++n}`,
    }).result;
    assert.equal(placed.ok, true);
    assert.equal(placed.placement.label, "local");
    assert.equal(placed.higherTierSkipped.length, 1);
    assert.equal(placed.higherTierSkipped[0].code, "no_project");
    assert.match(placed.placement.skipped[0].reason, /^No project observed for github\.com\/owner\/repo\./);
  });

  test("deliberate --place local omits higherTierSkipped; pending top box keeps machine local with fallbackRemote", () => {
    const localOnly = decide("advise", {
      config: mkConfig(),
      state: mkState(),
      options: { place: "local" },
      repo: "github.com/owner/repo",
      now: NOW,
    }).result;
    assert.equal(localOnly.recommend, "local");
    assert.equal(localOnly.ready, true);
    assert.deepEqual(localOnly.blockers, []);
    assert.equal(localOnly.higherTierSkipped, undefined);

    const twoBoxCfg = mkConfig();
    twoBoxCfg.machines["top-box"] = {
      kind: "always-on",
      environmentId: "env-top",
      tags: ["linux", "x64", "blender"],
      priority: 20,
      maxConcurrent: 4,
      exclusive: [],
      worktreeRoot: "~/work",
    };
    const pendingTop = decide("advise", {
      config: twoBoxCfg,
      state: mkState({ "render-box": freshObs("env-render") }),
      options: { needs: ["blender"] },
      repo: "github.com/owner/repo",
      now: NOW,
    }).result;
    assert.equal(pendingTop.recommend, "observe");
    assert.equal(pendingTop.ready, false);
    assert.equal(pendingTop.machine.label, "local");
    assert.equal(pendingTop.candidate.label, "top-box");
    assert.equal(pendingTop.fallbackRemote.label, "render-box");
    assert.equal(pendingTop.blockers[0].code, "needs_observation");
  });

  test("a box with missing or outdated facts is never answered with local, which callers read as carry on here", () => {
    const out = decide("advise", {
      config: mkConfig(),
      state: mkState({}),
      options: { needs: ["blender"] },
      repo: "github.com/owner/repo",
      now: NOW,
    }).result;
    assert.equal(out.ok, true);
    assert.equal(out.recommend, "observe");
    assert.equal(out.ready, false);
    assert.equal(out.blockers[0].code, "needs_observation");
    assert.ok(out.needsObservation.calls.length >= 1);

    // The day after the last refresh: the link is still read automatically, the project and provider lists are not.
    const nextDay = NOW + 25 * HOUR;
    const old = mkState();
    old.observations["render-box"].link = { observedAt: iso(nextDay - MIN), validUntil: iso(nextDay + 14 * MIN), value: { status: "reachable", access: "full-access", expiresAt: iso(nextDay + 72 * HOUR), lastError: null } };
    const ask = (config) => decide("advise", { config, state: old, options: {}, repo: "github.com/owner/repo", now: nextDay }).result;
    const expired = ask(mkConfig());
    assert.equal(expired.recommend, "observe");
    assert.equal(expired.candidate.label, "render-box");
    assert.deepEqual(expired.needsObservation.calls.map((c) => c.tool), ["orchestrator_capabilities", "t3_project_list"]);
    assert.match(expired.next, /not an answer yet/);
    assert.doesNotMatch(expired.next, /continue locally/);
  });
});

describe("CLI box-router advise", () => {
  test("unconfigured home exits 0 with recommend local and creates no files", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "box-advise-unconf-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, "boxes");
    const p = spawnSync(process.execPath, [CLI, "advise", "--iterative"], {
      cwd: tmp,
      env: { ...process.env, T3_BOXES_HOME: home, T3_ACP_MCP_NODE: "", T3_ACP_MCP_CALL: "", T3CODE_CLI_PATH: "/nonexistent/t3" },
      encoding: "utf8",
    });
    assert.equal(p.status, 0, p.stderr || p.stdout);
    const json = JSON.parse(p.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.configured, false);
    assert.equal(json.recommend, "local");
    assert.equal(json.ready, true);
    assert.deepEqual(json.blockers, []);
    assert.equal(fs.existsSync(home), false, "advise must not create router home");
  });

  test("advise handles non-git directory, fresh repo with no commits, and detached HEAD", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "box-advise-edge-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, "boxes");
    const nonGit = path.join(tmp, "plain");
    const emptyRepo = path.join(tmp, "empty-repo");
    const detachedRepo = path.join(tmp, "detached-repo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(nonGit, { recursive: true });
    fs.mkdirSync(emptyRepo, { recursive: true });
    fs.mkdirSync(detachedRepo, { recursive: true });

    const now = Date.now();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(mkConfig(), null, 2));
    fs.writeFileSync(path.join(home, "state.json"), JSON.stringify({
      version: 1,
      observations: {
        "render-box": {
          environmentId: "env-render",
          link: { observedAt: iso(now - 60_000), validUntil: iso(now + 10 * MIN), value: { status: "reachable", access: "full-access", expiresAt: iso(now + 72 * HOUR), lastError: null } },
          providers: { observedAt: iso(now - 60_000), validUntil: iso(now + 10 * HOUR), value: ["claudeAgent"] },
          projects: { observedAt: iso(now - 60_000), validUntil: iso(now + 10 * HOUR), value: { "github.com/owner/repo": "proj-1" } },
        },
      },
      health: {},
      leases: {},
      slots: {},
    }, null, 2));

    const runIn = (cwd, ...args) => {
      const p = spawnSync(process.execPath, [CLI, ...args], {
        cwd,
        env: { ...process.env, T3_BOXES_HOME: home, T3_ACP_MCP_NODE: "", T3_ACP_MCP_CALL: "", T3CODE_CLI_PATH: "/nonexistent/t3" },
        encoding: "utf8",
      });
      assert.equal(p.status, 0, p.stderr || p.stdout);
      return JSON.parse(p.stdout);
    };
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

    // Non-git directory -> local, higherTierSkipped code no_repo
    const plain = runIn(nonGit, "advise");
    assert.equal(plain.recommend, "local");
    assert.equal(plain.git.isGitRepo, false);
    assert.equal(plain.higherTierSkipped[0].code, "no_repo");

    // Empty git repo with no commits -> unpushed true
    git(emptyRepo, "init", "-b", "main");
    git(emptyRepo, "remote", "add", "origin", "git@github.com:owner/repo.git");
    const empty = runIn(emptyRepo, "advise", "--needs", "blender");
    assert.equal(empty.recommend, "delegate");
    assert.equal(empty.ready, false);
    assert.equal(empty.blockers[0].code, "unpushed");

    // Detached HEAD with unpushed commit reports detached message
    git(detachedRepo, "init", "-b", "main");
    git(detachedRepo, "config", "user.email", "test@example.com");
    git(detachedRepo, "config", "user.name", "Test");
    git(detachedRepo, "remote", "add", "origin", "git@github.com:owner/repo.git");
    fs.writeFileSync(path.join(detachedRepo, "a.txt"), "1\n");
    git(detachedRepo, "add", ".");
    git(detachedRepo, "commit", "-m", "c1");
    git(detachedRepo, "checkout", "--detach", "HEAD");
    const det = runIn(detachedRepo, "advise", "--needs", "blender");
    assert.equal(det.recommend, "delegate");
    assert.equal(det.ready, false);
    assert.equal(det.git.detached, true);
    assert.equal(det.blockers[0].code, "unpushed");
    assert.match(det.blockers[0].reason, /Detached HEAD/);
  });

  test("configured home inspects git dirty/unpushed state without mutating state.json", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "box-advise-git-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, "boxes");
    const remoteDir = path.join(tmp, "remote.git");
    const repoDir = path.join(tmp, "repo");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git(tmp, "init", "--bare", remoteDir);
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@example.com");
    git(repoDir, "config", "user.name", "Test");
    fs.writeFileSync(path.join(repoDir, "scene.txt"), "v1\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "init");
    git(repoDir, "remote", "add", "origin", "git@github.com:owner/repo.git");
    git(repoDir, "remote", "set-url", "--push", "origin", remoteDir);
    git(repoDir, "push", "-u", remoteDir, "main");
    git(repoDir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(repoDir, "branch", "--set-upstream-to=origin/main", "main");

    const now = Date.now();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(mkConfig(), null, 2));
    const stateContent = JSON.stringify({
      version: 1,
      observations: {
        "render-box": {
          environmentId: "env-render",
          link: { observedAt: iso(now - 60_000), validUntil: iso(now + 10 * MIN), value: { status: "reachable", access: "full-access", expiresAt: iso(now + 72 * HOUR), lastError: null } },
          providers: { observedAt: iso(now - 60_000), validUntil: iso(now + 10 * HOUR), value: ["claudeAgent"] },
          projects: { observedAt: iso(now - 60_000), validUntil: iso(now + 10 * HOUR), value: { "github.com/owner/repo": "proj-1" } },
        },
      },
      health: {},
      leases: {},
      slots: {},
    }, null, 2);
    fs.writeFileSync(path.join(home, "state.json"), stateContent);

    const runCli = (...args) => {
      const p = spawnSync(process.execPath, [CLI, ...args], {
        cwd: repoDir,
        env: { ...process.env, T3_BOXES_HOME: home, T3_ACP_MCP_NODE: "", T3_ACP_MCP_CALL: "", T3CODE_CLI_PATH: "/nonexistent/t3", PATH: process.env.PATH },
        encoding: "utf8",
      });
      assert.equal(p.status, 0, p.stderr || p.stdout);
      return JSON.parse(p.stdout);
    };

    const clean = runCli("advise", "--iterative", "--needs", "blender");
    assert.equal(clean.recommend, "handoff");
    assert.equal(clean.ready, true);
    assert.deepEqual(clean.blockers, []);
    assert.equal(fs.readFileSync(path.join(home, "state.json"), "utf8"), stateContent, "advise must not touch state.json");

    // Dirty tree blocks handoff/delegate cleanly.
    fs.writeFileSync(path.join(repoDir, "scene.txt"), "v2\n");
    const dirty = runCli("advise", "--iterative", "--needs", "blender");
    assert.equal(dirty.recommend, "handoff");
    assert.equal(dirty.ready, false);
    assert.deepEqual(dirty.blockers.map((b) => b.code), ["dirty_tree"]);

    // Commit without pushing flags unpushed.
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "v2");
    const unpushed = runCli("advise", "--needs", "blender");
    assert.equal(unpushed.recommend, "delegate");
    assert.equal(unpushed.ready, false);
    assert.deepEqual(unpushed.blockers.map((b) => b.code), ["unpushed"]);
    assert.match(unpushed.next, /doesn't need these changes, place it now with --base <default branch>/);
    assert.equal(fs.readFileSync(path.join(home, "state.json"), "utf8"), stateContent, "state.json remains untouched");
  });
});
