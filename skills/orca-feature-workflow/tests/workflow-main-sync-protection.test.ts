import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

function fixture(flag = "--skip-worktree", changed = false) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-sync-protected-")), origin = join(dir, "origin.git"), wt = join(dir, "wt"), other = join(dir, "other"), run = join(dir, "run");
  const sh = (cwd: string, ...args: string[]) => { const r = Bun.spawnSync(args, { cwd }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString().trim(); };
  sh(dir, "git", "init", "-q", "--bare", "-b", "main", origin); sh(dir, "git", "clone", "-q", origin, other);
  sh(other, "git", "config", "user.name", "T"); sh(other, "git", "config", "user.email", "t@example.test");
  for (const name of ["android", "server"]) { mkdirSync(join(other, name)); writeFileSync(join(other, name, "gradlew"), "original wrapper\n"); }
  writeFileSync(join(other, "app.txt"), "base\n");
  sh(other, "git", "add", "."); sh(other, "git", "commit", "-qm", "base"); sh(other, "git", "push", "-q", "origin", "main");
  sh(dir, "git", "clone", "-q", origin, wt); sh(wt, "git", "config", "user.name", "T"); sh(wt, "git", "config", "user.email", "t@example.test");
  const head = sh(wt, "git", "rev-parse", "HEAD");
  sh(wt, "git", "update-index", flag, "android/gradlew", "server/gradlew");
  for (const name of ["android", "server"]) writeFileSync(join(wt, name, "gradlew"), "user local controller patch\n");
  // This is the actual incident: a descendant commit can have exactly the same tree.
  if (changed) writeFileSync(join(other, "app.txt"), "remote change\n");
  sh(other, "git", "commit", "--allow-empty", "-qam", "main advances"); sh(other, "git", "push", "-q", "origin", "main");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts"), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", run, "--request", "fixture"]).exitCode).toBe(0);
  const plan = join(wt, "Plan.md"), spec = join(wt, "Spec.md"); writeFileSync(plan, "untracked plan\n"); writeFileSync(spec, "untracked spec\n");
  const statePath = join(run, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "implement"; state.repo_path = wt;
  state.artifacts.plan = { path: plan, sha256: createHash("sha256").update(readFileSync(plan)).digest("hex") };
  state.artifacts.spec = { path: spec, sha256: createHash("sha256").update(readFileSync(spec)).digest("hex") };
  state.history = [{ from: "plan_review", outcome: "pass", to: "implement", at: new Date().toISOString() }];
  writeFileSync(statePath, JSON.stringify(state));
  const config = { run_dir: run, orca_run: "run_test", coordinator: "term_c", worktree: wt, poll_seconds: 1 };
  writeFileSync(join(run, "runner.json"), JSON.stringify(config));
  // A prepared task is sufficient evidence of reaching dispatch, without a real Orca call.
  const fake = join(dir, "fake-orca"); writeFileSync(fake, "#!/bin/sh\nexit 99\n"); chmodSync(fake, 0o755);
  const resume = () => Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  const index = readFileSync(join(wt, ".git", "index")), flags = sh(wt, "git", "ls-files", "-v");
  const unchanged = () => {
    expect(sh(wt, "git", "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(wt, ".git", "index")).equals(index)).toBe(true);
    expect(sh(wt, "git", "ls-files", "-v")).toBe(flags);
    for (const name of ["android", "server"]) expect(readFileSync(join(wt, name, "gradlew"), "utf8")).toBe("user local controller patch\n");
    expect(readFileSync(plan, "utf8")).toBe("untracked plan\n"); expect(readFileSync(spec, "utf8")).toBe("untracked spec\n");
    expect(sh(wt, "git", "ls-files", "--", "Spec.md", "Plan.md")).toBe("");
  };
  return { dir, wt, run, sh, resume, unchanged, statePath };
}

test("same-tree descendant main does not materialize files, change the index, or capture local patches", () => {
  const f = fixture(); const r = f.resume();
  expect(r.stdout.toString(), r.stderr.toString()).toContain('"result":"up_to_date"');
  expect(r.stderr.toString()).not.toContain("read-tree failed");
  expect(JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8"))).toMatchObject({ result: "up_to_date", same_tree: true });
  f.unchanged();
  expect(f.sh(f.wt, "git", "for-each-ref", "refs/workflow/main-sync")).toBe("");
});

test.each(["--skip-worktree", "--assume-unchanged"])("real main changes preserve %s files and wait without a worker or false success", flag => {
  const f = fixture(flag, true); const before = readFileSync(f.statePath, "utf8");
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = f.resume(); expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8"))).toMatchObject({ result: "protected", files: ["android/gradlew", "server/gradlew"] });
    expect(JSON.parse(readFileSync(join(f.run, "runner-mode.json"), "utf8"))).toMatchObject({ mode: "awaiting_decision", reason: "main_sync_protected" });
    expect(existsSync(join(f.run, "tasks"))).toBe(false);
    expect(readFileSync(f.statePath, "utf8")).toBe(before); f.unchanged();
  }
});

test("a failed materialization is not cached as a successful main sync on resume", () => {
  const f = fixture("--no-skip-worktree", true);
  const bin = join(f.dir, "bin"); mkdirSync(bin);
  const realGit = Bun.spawnSync(["which", "git"]).stdout.toString().trim();
  const wrapper = join(bin, "git");
  writeFileSync(wrapper, `#!${process.execPath}\nconst args=process.argv.slice(2); if(args.includes('read-tree') && args.includes('-u')) { console.error('injected materialization failure'); process.exit(1); } const r=Bun.spawnSync([${JSON.stringify(realGit)},...args],{stdin:'inherit',stdout:'inherit',stderr:'inherit'}); process.exit(r.exitCode);\n`); chmodSync(wrapper, 0o755);
  for (let attempt = 0; attempt < 2; attempt++) {
    const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", f.run], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", PATH: `${bin}:${process.env.PATH}` } });
    expect(r.exitCode).toBe(attempt === 0 ? 1 : 0);
    if (attempt === 0) expect(r.stderr.toString()).toContain("injected materialization failure");
    else expect(JSON.parse(readFileSync(join(f.run, "runner-mode.json"), "utf8")).reason).toBe("main_sync_incomplete");
    expect(JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8")).result).toBe("applying");
    expect(r.stdout.toString()).not.toContain('"result":"synced"');
    expect(existsSync(join(f.run, "tasks"))).toBe(false);
    f.unchanged();
  }
});

test("after a coordinator safely synchronizes main, the previous protected result does not block dispatch", () => {
  const f = fixture("--skip-worktree", true); expect(f.resume().exitCode).toBe(0);
  // Only the temporary fixture simulates the coordinator's independent safe action.
  f.sh(f.wt, "git", "merge", "--ff-only", "origin/main");
  const r = f.resume(); expect(r.stdout.toString(), r.stderr.toString()).toContain('"result":"up_to_date"');
  expect(existsSync(join(f.run, "tasks"))).toBe(true);
  for (const name of ["android", "server"]) expect(readFileSync(join(f.wt, name, "gradlew"), "utf8")).toBe("user local controller patch\n");
  expect(f.sh(f.wt, "git", "ls-files", "-v")).toContain("S android/gradlew");
  expect(f.sh(f.wt, "git", "ls-files", "-v")).toContain("S server/gradlew");
  expect(readFileSync(join(f.wt, "app.txt"), "utf8")).toBe("remote change\n");
});

test("reset failure preserves the original change and conflict text instead of merging them again", () => {
  const f = fixture("--no-skip-worktree", true);
  writeFileSync(join(f.wt, "app.txt"), "local change\n");
  const bin = join(f.dir, "reset-fault"); mkdirSync(bin);
  const realGit = Bun.spawnSync(["which", "git"]).stdout.toString().trim();
  const wrapper = join(bin, "git");
  writeFileSync(wrapper, `#!${process.execPath}\nconst a=process.argv.slice(2); if(a.includes('reset')&&a.includes('--mixed')) {console.error('injected reset failure');process.exit(1);} const r=Bun.spawnSync([${JSON.stringify(realGit)},...a],{stdin:'inherit',stdout:'inherit',stderr:'inherit'});process.exit(r.exitCode);\n`); chmodSync(wrapper, 0o755);
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const first = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", f.run], { env: { ...process.env, ORCA_ADE_BIN: "/bin/false", PATH: `${bin}:${process.env.PATH}` } });
  expect(first.exitCode).toBe(1); expect(first.stderr.toString()).toContain("injected reset failure");
  const original = JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8")), text = readFileSync(join(f.wt, "app.txt"), "utf8");
  expect(text).toContain("<<<<<<<");
  const refs = f.sh(f.wt, "git", "for-each-ref", "refs/workflow/main-sync");
  const remote = f.sh(f.wt, "git", "remote", "get-url", "origin");
  f.sh(f.wt, "git", "remote", "set-url", "origin", join(f.dir, "absent-remote"));
  const offline = f.resume(); expect(offline.exitCode, offline.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8"))).toEqual(original);
  expect(JSON.parse(readFileSync(join(f.run, "runner-mode.json"), "utf8")).reason).toBe("main_sync_incomplete");
  f.sh(f.wt, "git", "remote", "set-url", "origin", remote);
  const next = f.resume(); expect(next.exitCode, next.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(join(f.run, "runner-mode.json"), "utf8")).reason).toBe("main_sync_incomplete");
  expect(readFileSync(join(f.wt, "app.txt"), "utf8")).toBe(text);
  expect(JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8")).change).toBe(original.change);
  expect(f.sh(f.wt, "git", "for-each-ref", "refs/workflow/main-sync")).toBe(refs);
  expect(existsSync(join(f.run, "tasks"))).toBe(false);
  // Finish only the temporary fixture's original target; restart merely records its original verdict.
  f.sh(f.wt, "git", "reset", "--mixed", original.merged);
  const after = f.resume(); expect(after.stdout.toString()).toContain('"result":"conflict"');
  expect(readFileSync(join(f.wt, "app.txt"), "utf8")).toBe(text);
  expect(JSON.parse(readFileSync(join(f.run, "main-sync.json"), "utf8")).change).toBe(original.change);
});
