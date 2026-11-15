import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkWorkflow, publishedWorkflow, readWorkflow } from "../scripts/workflow-flow";

const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-mode-delivery-")), repo = join(dir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "app.js"), "module.exports = 1;\n");
  for (const args of [["init", "-q"], ["add", "app.js"], ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "base"]])
    expect(Bun.spawnSync(["git", "-C", repo, ...args]).exitCode).toBe(0);
  const command = (...args: string[]) => Bun.spawnSync([process.execPath, ctl, ...args, "--run-dir", dir]);
  const initialized = command("init", "--repo", repo, "--request", "fixture fast delivery",
    "--development-mode", "fast", "--development-mode-source", "fixture user selects fast");
  expect(initialized.exitCode, initialized.stderr.toString()).toBe(0);
  const tree = command("tree-sha").stdout.toString().trim();
  const raw = join(dir, "worker.log"), unit = join(dir, "unit.json"), pr = join(dir, "pr.json");
  writeFileSync(raw, "fixture 1 test 0 failures; no actual project tests executed\n");
  writeFileSync(unit, JSON.stringify({ tree_sha256: tree, exit_code: 0, failed_tests: 0, tests_run: 1,
    checks: [{ status: "fresh", command: "fixture check", cwd: repo, tested_tree: tree, exit_code: 0,
      failed_tests: 0, tests_run: 1, evidence: raw, evidence_sha256: hash(raw) }] }));
  writeFileSync(pr, JSON.stringify({ url: "https://example.test/fixture-pr", head_commit: "fixture" }));
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "create_pr";
  // A legacy Run frozen with CR omitted still keeps evidence integrity, but delivery does not reopen testing.
  state.development_profile = { omit_stages: ["spec_review", "plan_review", "code_review", "e2e_verify", "docs_review"], workflow_sha256: state.development_profile.workflow_sha256 };
  state.artifacts.unit_results = { path: unit, sha256: hash(unit) };
  state.artifacts.pr = { path: pr, sha256: hash(pr) };
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(repo, "README.md"), "Documentation updated after R&D testing.\n");
  return { dir, repo, raw, command, statePath };
}

test("fast mode carries unchanged R&D evidence through documentation without relabeling the original tested version", () => {
  const f = fixture(), before = JSON.parse(readFileSync(f.statePath, "utf8")).artifacts.unit_results;
  const result = f.command("transition", "--outcome", "done");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const state = JSON.parse(readFileSync(f.statePath, "utf8"));
  expect(state.stage).toBe("report");
  expect(state.artifacts.unit_results).toEqual(before);
  expect(state.artifacts.code_review).toBeUndefined();
});

test("delivery does not reopen verification from a new tree after the author accepted its evidence", () => {
  const f = fixture();
  writeFileSync(join(f.repo, "app.js"), "module.exports = 2;\n");
  const result = f.command("transition", "--outcome", "done");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("report");
});

test("fast mode rejects altered raw R&D logs even when only documents changed", () => {
  const f = fixture();
  writeFileSync(f.raw, "changed fixture log\n");
  const result = f.command("transition", "--outcome", "done");
  expect(result.exitCode).not.toBe(0);
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).stage).toBe("create_pr");
});

test("adding a configured development mode does not require changing the mode parser", () => {
  const workflow = readWorkflow(publishedWorkflow());
  workflow.development_modes!.urgent = { omit_stages: [...workflow.development_modes!.fast.omit_stages] };
  expect(() => checkWorkflow(workflow)).not.toThrow();
});

for (const mode of ["constructor", "toString", "__proto__"]) {
  test(`an inherited ${mode} property is not a configured mode and leaves no initialization files`, () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-mode-invalid-"));
    const result = Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "fixture invalid mode",
      "--development-mode", mode, "--development-mode-source", "fixture invalid selection"]);
    expect(result.exitCode).not.toBe(0);
    expect(() => readFileSync(join(dir, "workflow.snapshot.yaml"))).toThrow();
    expect(() => readFileSync(join(dir, "workflow-state.json"))).toThrow();
  });
}

for (const decision of ["workflow_merge_approved", "fix_requested", "changes_requested"]) {
 test(`fast approval accepts applicable original tests for ${decision}`, () => {
  const f = fixture();
  const state = JSON.parse(readFileSync(f.statePath, "utf8")); state.stage = "merge_approval";
  const delivery = join(f.dir, "delivery.md"); writeFileSync(delivery, "fixture delivery");
  state.artifacts.delivery = {path:delivery,sha256:hash(delivery)};
  const pr = state.artifacts.pr.path;
  writeFileSync(pr, JSON.stringify({url:"https://example.test/pull/1",head_commit:"123456789abcdef"}));
  state.artifacts.pr.sha256=hash(pr);
  writeFileSync(f.statePath, JSON.stringify(state));
  const result=f.command("approve", "--decision", decision, "--channel", "conversation", "--actor", "fixture owner", "--source-text", "fixture user decision", "--source-time", "2026-10-08T00:00:00Z");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
 });
}
