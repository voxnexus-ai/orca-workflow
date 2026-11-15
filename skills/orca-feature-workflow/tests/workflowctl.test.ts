import { test, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { authorizeSkip, currentSkipScope, proposeSkip, proposeSkipGroup, listSkipResults, requireSkipGroupAuthorization } from "../scripts/workflow-skip";
import { submitCoordinatorDecision, workflowStateVersion } from "../scripts/workflow-coordinator";
import { changeSubject, emailApproval } from "../scripts/workflow-approval";

const script = resolve(import.meta.dir, "../scripts/workflowctl.ts");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

for (const [stage, target] of [["implementation_approval", "implement"], ["change_approval", "implement"], ["merge_approval", "merge"], ["create_pr", "report"], ["report", "merge_approval"], ["merge", "complete"]]) {
  test(`explicit skip authorization can omit ${stage} without fabricating its result`, () => {
    const { dir, file } = fixture();
    expect(cli(dir, "init", "--request", "用户明确授权省略此阶段").code).toBe(0);
    const path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
    state.stage = stage;
    state.artifacts.plan = { path: file("plan.md", "plan fixture"), sha256: sha("plan fixture") };
    state.artifacts.pr = { path: file("pr.json", "{}"), sha256: sha("{}") };
    writeFileSync(path, JSON.stringify(state));
    authorizeTestSkip(dir, stage);
    const result = cli(dir, "skip-stage", "--reason", "用户接受缺失本阶段证据");
    expect(result.code, result.err).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.stage).toBe(target);
    expect(after.history.at(-1).outcome).toBe("skipped");
    expect(listSkipResults(dir).map(item => [item.stage, item.status])).toEqual([[stage, "skipped"]]);
    expect(after.artifacts[stage === "implementation_approval" ? "approval" : stage.endsWith("approval") ? stage : stage === "create_pr" ? "pr" : "delivery"]).toBeUndefined();
  });
}

test("nonconsecutive skip leaves the intermediate code review and document update running normally", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "只省略QA和文档复审，文档更新正常执行").code).toBe(0);
  const repo = gitRepo(dir), path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
  state.stage = "e2e_verify"; state.repo_path = repo;
  for (const name of ["spec", "plan", "implementation", "unit_results"]) state.artifacts[name] = { path: file(name + ".md", name), sha256: sha(name) };
  writeFileSync(path, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const stages = ["e2e_verify", "docs_review"], scope = currentSkipScope(dir, repo);
  const proposal = proposeSkipGroup(dir, stages, "只缺少指定QA和文档复审产物，文档更新仍执行", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation", text: "跳过QA和文档复审，文档更新正常做",
    at: "2026-10-08T00:00:00Z", source_id: "nonconsecutive-user", coordinator_reading: { decision: "approve_skip", stages } }, scope);
  const result = cli(dir, "skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "用户指定省略这两个阶段");
  expect(result.code, result.err).toBe(0);
  const after = JSON.parse(readFileSync(path, "utf8"));
  expect(after.stage).toBe("code_review");
  expect(after.history.map(item => [item.from, item.outcome])).toEqual([["e2e_verify", "skipped"]]);
  expect(listSkipResults(dir).map(item => item.stage)).toEqual(["e2e_verify"]);
  expect(after.skip_intents[0].remaining).toEqual(["docs_review"]);
  Bun.sleepSync(5);
  const later = proposeSkipGroup(dir, stages, "another approval of the same stages", scope);
  authorizeSkip(dir, later.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "再次授权同样的步骤", at: "2026-10-08T00:01:00Z", source_id: "second-authorization",
    coordinator_reading: { decision: "approve_skip", stages } }, scope);
  expect(requireSkipGroupAuthorization(dir, stages, scope).proposal_id).toBe(later.id);
  after.stage = "docs_review";
  after.history.push({ at: new Date().toISOString(), from: "docs_update", outcome: "done", to: "docs_review" });
  writeFileSync(path, JSON.stringify(after));
  const resumed = cli(dir, "apply-planned-skip");
  expect(resumed.code, resumed.err).toBe(0);
  const final = JSON.parse(readFileSync(path, "utf8"));
  expect(final.stage).toBe("create_pr");
  expect(final.skip_intents[0].remaining).toEqual([]);
  expect(final.history.filter(item => item.outcome === "skipped").map(item => item.from)).toEqual(["e2e_verify", "docs_review"]);
  expect(listSkipResults(dir).map(item => item.authorization.proposal_id)).toEqual([proposal.id, proposal.id]);
});

test("a fresh user authorization replaces a stale remaining grouped skip", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "跳过QA和文档复审").code).toBe(0);
  const repo = gitRepo(dir), path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
  state.stage = "e2e_verify"; state.repo_path = repo;
  for (const name of ["spec", "plan", "implementation", "unit_results"]) state.artifacts[name] = { path: file(name + ".md", name), sha256: sha(name) };
  writeFileSync(path, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const stages = ["e2e_verify", "docs_review"], firstScope = currentSkipScope(dir, repo);
  const first = proposeSkipGroup(dir, stages, "最初授权", firstScope);
  authorizeSkip(dir, first.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation", text: "跳过QA和文档复审",
    at: "2026-10-08T00:00:00Z", source_id: "first-user", coordinator_reading: { decision: "approve_skip", stages } }, firstScope);
  expect(cli(dir, "skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "最初授权").code).toBe(0);
  writeFileSync(join(repo, "changed.txt"), "document changed\n");
  const reordered = [...stages].reverse();
  const refreshed = currentSkipScope(dir, repo), second = proposeSkipGroup(dir, reordered, "内容变化后提前重新授权", refreshed);
  authorizeSkip(dir, second.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation", text: "现在继续跳过文档复审",
    at: "2026-10-08T00:01:00Z", source_id: "second-user", coordinator_reading: { decision: "approve_skip", stages: reordered } }, refreshed);
  const replanned = cli(dir, "skip-stages", ...reordered.flatMap(stage => ["--stage", stage]), "--reason", "提前重新授权");
  expect(replanned.code, replanned.err).toBe(0);
  const next = JSON.parse(readFileSync(path, "utf8"));
  expect(next.skip_intents.map((item: any) => item.remaining)).toEqual([[], ["docs_review"]]);
  next.stage = "docs_review";
  next.history.push({ at: new Date().toISOString(), from: "docs_update", outcome: "done", to: "docs_review" });
  writeFileSync(path, JSON.stringify(next));
  const applied = cli(dir, "apply-planned-skip");
  expect(applied.code, applied.err).toBe(0);
  const final = JSON.parse(readFileSync(path, "utf8"));
  expect(final.stage).toBe("create_pr");
  expect(final.skip_intents.map((item: any) => [item.proposal_id, item.remaining])).toEqual([[first.id, []], [second.id, []]]);
  expect(listSkipResults(dir).map(item => item.authorization.proposal_id)).toEqual([first.id, second.id]);
});

test("sending a Run back clears its planned skip so a new authorization is required", () => {
  const { dir } = fixture();
  expect(cli(dir, "init", "--request", "重新测试后由用户决定是否跳过文档复审").code).toBe(0);
  authorizeTestSkip(dir, "docs_review");
  expect(cli(dir, "skip-stage", "--stage", "docs_review", "--reason", "首次授权").code).toBe(0);
  const path = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  expect(state.skip_intents[0].remaining).toEqual(["docs_review"]);
  state.stage = "docs_review";
  writeFileSync(path, JSON.stringify(state));
  const back = cli(dir, "back", "--to", "e2e_verify", "--reason", "重新执行测试");
  expect(back.code, back.err).toBe(0);
  const after = JSON.parse(readFileSync(path, "utf8"));
  expect(after.stage).toBe("e2e_verify");
  expect(after.skip_intents).toEqual([]);
  after.stage = "docs_review";
  writeFileSync(path, JSON.stringify(after));
  expect(cli(dir, "apply-planned-skip").code).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).stage).toBe("docs_review");
});

test("init accepts a real project folder without creating a Git repository", () => {
  const { dir } = fixture(), folder = join(dir, "project"); mkdirSync(folder);
  writeFileSync(join(folder, "source.ts"), "export const value = 1;\n");
  const result = cli(dir, "init", "--repo", folder, "--request", "用户允许文件夹项目跳过");
  expect(result.code, result.err).toBe(0);
  expect(existsSync(join(folder, ".git"))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).repo_path).toBe(folder);
});
test("init chooses only a configured development mode and freezes its profile separately from run mode", () => {
  const { dir, file } = fixture();
  const source = readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8");
  const workflow = file("with-modes.yaml", source);
  expect(cli(dir, "init", "--request", "x", "--workflow", workflow, "--development-mode", "light").err).toContain("--development-mode-source");
  expect(cli(dir, "init", "--request", "x", "--workflow", workflow, "--development-mode", "custom", "--development-mode-source", "user").err).toContain("unknown development mode");
  const initialized = cli(dir, "init", "--request", "x", "--workflow", workflow, "--mode", "standard", "--development-mode", "light", "--development-mode-source", "user conversation");
  expect(initialized.code, initialized.err).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(state.mode).toBe("standard");
  expect(state.route).toBeUndefined();
  expect(state.development_mode).toBe("light");
  expect(state.development_mode_selection).toMatchObject({ source: "user conversation" });
  // The light mode goes through the same stages as the standard one; only this requirement's own Spec and Plan are lighter.
  expect(state.development_profile.omit_stages).toEqual(["spec_review", "plan_review", "docs_review"]);
  const old = fixture();
  expect(cli(old.dir, "init", "--request", "older Run", "--workflow", workflow).code).toBe(0);
  expect(JSON.parse(readFileSync(join(old.dir, "workflow-state.json"), "utf8")).development_mode).toBeUndefined();
});
test("the fast mode freezes its settings into the Run and starts work on the user's choice of it, without an approval", () => {
  const { dir, file } = fixture(), repo = gitRepo(dir);
  expect(cli(dir, "init", "--request", "fix the crash", "--repo", repo, "--development-mode", "fast", "--development-mode-source", "用户说：线上问题，用极速模式").code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.development_profile).toMatchObject({ omit_stages: ["spec_review", "plan_review", "e2e_verify", "docs_update", "docs_review"],
    documents: "note", owners: { spec: "RD", plan: "RD" }, approval: "auto", code_review: { later_rounds: "one_reviewer" } });
  // Not before the Spec and Plan exist, and only at the approval stage.
  expect(cli(dir, "approve-mode").err).toContain("mode approval is limited to implementation_approval");
  state.stage = "implementation_approval";
  for (const name of ["spec", "plan"]) { const body = `${name} note`; state.artifacts[name] = { path: file(`${name}.md`, body), sha256: sha(body) }; }
  writeFileSync(statePath, JSON.stringify(state));
  const approved = cli(dir, "approve-mode");
  expect(approved.code, approved.err).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("implement");
  expect(JSON.parse(readFileSync(after.artifacts.approval.path, "utf8"))).toMatchObject({ decision: "approved", mode: "development_mode", development_mode: "fast",
    channel: "development-mode-selection", authorization_text: "用户说：线上问题，用极速模式", subject: { spec: state.artifacts.spec.sha256, plan: state.artifacts.plan.sha256 } });
  expect(after.history.at(-1)).toMatchObject({ from: "implementation_approval", outcome: "development_mode_approved", to: "implement" });
  // A mode that waits for the user's approval cannot be started this way.
  const other = fixture();
  expect(cli(other.dir, "init", "--request", "small feature", "--repo", gitRepo(other.dir), "--development-mode", "light", "--development-mode-source", "user chose light").code).toBe(0);
  const otherPath = join(other.dir, "workflow-state.json"), otherState = JSON.parse(readFileSync(otherPath, "utf8"));
  expect(otherState.development_profile).toMatchObject({ omit_stages: ["spec_review", "plan_review", "docs_review"], documents: "light" });
  expect(otherState.development_profile.approval).toBeUndefined();
  // The full forms are a frozen choice too: a Run of the standard mode does not follow a later change of that mode's documents.
  const plain = fixture();
  expect(cli(plain.dir, "init", "--request", "feature", "--repo", gitRepo(plain.dir), "--development-mode", "standard", "--development-mode-source", "user chose standard").code).toBe(0);
  expect(JSON.parse(readFileSync(join(plain.dir, "workflow-state.json"), "utf8")).development_profile).toMatchObject({ omit_stages: ["spec_review", "plan_review", "docs_review"], documents: "full" });
  writeFileSync(otherPath, JSON.stringify({ ...otherState, stage: "implementation_approval" }));
  expect(cli(other.dir, "approve-mode").err).toContain("does not start work without the user's approval");
});

test("delivery retains the author evidence without inferring fresh tests from a changed tree", () => {
  const { dir, file } = fixture(), repo = gitRepo(dir);
  expect(cli(dir, "init", "--request", "fast delivery", "--repo", repo, "--development-mode", "fast", "--development-mode-source", "SIMULATED user selection").code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  // A Run frozen with the code review omitted and the documents stage kept (the fast mode as it used to be).
  state.development_profile = { omit_stages: ["spec_review", "plan_review", "code_review", "e2e_verify", "docs_review"], workflow_sha256: state.development_profile.workflow_sha256 };
  state.stage = "docs_update";
  for (const name of ["spec", "implementation", "functional_spec", "project_design", "related_docs", "changelog"]) {
    const body = `${name} fixture`;
    state.artifacts[name] = { path: file(`${name}.txt`, body), sha256: sha(body) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  const unit = fixtureUnitResults(dir, file, "fast-unit");
  state.artifacts.unit_results = { path: unit, sha256: sha(readFileSync(unit, "utf8")) };
  writeFileSync(statePath, JSON.stringify(state));
  const priorReport = readFileSync(unit, "utf8");
  writeFileSync(join(repo, "new-code.ts"), "export const changed = true;\n");
  const accepted = cli(dir, "transition", "--outcome", "done");
  expect(accepted.code, accepted.err).toBe(0);
  const delivered = JSON.parse(readFileSync(statePath, "utf8"));
  expect(delivered.stage).toBe("create_pr");
  expect(delivered.artifacts.unit_results).toEqual(state.artifacts.unit_results);
  expect(readFileSync(unit, "utf8")).toBe(priorReport);
});
for (const unborn of [false, true]) {
  test(`a ${unborn ? "Git folder without HEAD" : "plain folder"} can skip code review through the public controller`, () => {
    const { dir, file } = fixture(), folder = join(dir, "project"); mkdirSync(folder);
    writeFileSync(join(folder, "source.ts"), "export const value = 1;\n");
    if (unborn) expect(Bun.spawnSync(["git", "init", "-q", folder]).exitCode).toBe(0);
    expect(cli(dir, "init", "--repo", folder, "--request", "用户省略CR").code).toBe(0);
    const path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
    state.stage = "code_review";
    for (const name of ["spec", "plan", "implementation", "unit_results"]) state.artifacts[name] = { path: file(name + ".md", name), sha256: sha(name) };
    writeFileSync(path, JSON.stringify(state));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: folder }));
    const scope = currentSkipScope(dir, folder), proposal = proposeSkip(dir, "code_review", "无代码审查报告", scope);
    authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation", text: "跳过CR", at: new Date().toISOString(),
      source_id: "folder-user", coordinator_reading: { decision: "approve_skip", stage: "code_review" } }, scope);
    const skipped = cli(dir, "skip-stage", "--reason", "用户跳过本轮CR");
    expect(skipped.code, skipped.err).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).stage).toBe("docs_update");
    expect(listSkipResults(dir).map(item => item.stage)).toEqual(["code_review"]);
    expect(existsSync(join(folder, ".git"))).toBe(unborn);
    writeFileSync(join(folder, "source.ts"), "export const value = 2;\n");
    expect(cli(dir, "skip-stage", "--reason", "沿用旧授权").code).toBe(1);
  });
}

test("a future single-stage skip is planned without interrupting the current stage", () => {
  const { dir } = fixture();
  expect(cli(dir, "init", "--request", "提前安排省略文档复审").code).toBe(0);
  authorizeTestSkip(dir, "docs_review");
  const before = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  const result = cli(dir, "skip-stage", "--stage", "docs_review", "--reason", "用户提前省略DR");
  expect(result.code, result.err).toBe(0);
  const after = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(after.stage).toBe(before.stage);
  expect(after.history).toEqual(before.history);
  expect(after.skip_intents[0].remaining).toEqual(["docs_review"]);
  expect(listSkipResults(dir)).toEqual([]);
  const committed = readFileSync(join(dir, "workflow-state.json"), "utf8");
  const replay = cli(dir, "skip-stage", "--stage", "docs_review", "--reason", "用户提前省略DR");
  expect(replay.code, replay.err).toBe(0);
  expect(JSON.parse(replay.out).outcome).toBe("already_recorded");
  expect(readFileSync(join(dir, "workflow-state.json"), "utf8")).toBe(committed);

});

test("a repeated skip decision records its own identity on an existing plan", () => {
  const { dir } = fixture();
  expect(cli(dir, "init", "--request", "先安排跳过文档复审").code).toBe(0);
  authorizeTestSkip(dir, "docs_review");
  expect(cli(dir, "skip-stage", "--stage", "docs_review", "--reason", "用户已授权").code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), before = JSON.parse(readFileSync(statePath, "utf8"));
  const proposal = before.skip_intents[0].proposal_id;
  submitCoordinatorDecision(dir, { decision_id: "second_decision", source_ids: [], expected_state_version: workflowStateVersion(dir),
    action: "skip", reason: "同一授权的重复请求", affected_tasks: [], verification_scope: ["docs_review"],
    skip_stages: ["docs_review"], skip_proposal: proposal,
    user_source: { text: "再次确认跳过文档复审", channel: "conversation", source_id: "second", at: new Date().toISOString() } });
  const beforeCheck = readFileSync(statePath, "utf8");
  expect(cli(dir, "skip-stage", "--stage", "docs_review", "--reason", "重复请求", "--decision-id", "second_decision", "--check-only").code).toBe(0);
  expect(readFileSync(statePath, "utf8")).toBe(beforeCheck);
  const applied = cli(dir, "skip-stage", "--stage", "docs_review", "--reason", "重复请求", "--decision-id", "second_decision");
  expect(applied.code, applied.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).skip_intents[0].decision_ids).toContain("second_decision");
});

test("skipping change approval implements the authorized drafts without a fabricated approval", () => {
  const run = approvedRun();
  proposeChange(run);
  authorizeTestSkip(run.dir, "change_approval");
  const result = cli(run.dir, "skip-stage", "--reason", "用户明确省略变更审批");
  expect(result.code, result.err).toBe(0);
  const state = run.read();
  expect(state.stage).toBe("implement");
  expect(readFileSync(state.artifacts.plan.path, "utf8")).toContain("加逗号");
  expect(readFileSync(state.artifacts.spec.path, "utf8")).toContain("句号和逗号");
  expect(state.change_request).toBeUndefined();
  expect(state.artifacts.approval).toBeUndefined();
  expect(state.artifacts.change_approval).toBeUndefined();
  expect(state.history.at(-1).outcome).toBe("skipped");
});

test("failed change-approval skip leaves both accepted files and durable state untouched", () => {
  const run = approvedRun();
  proposeChange(run);
  const beforeSpec = readFileSync(run.spec, "utf8");
  writeFileSync(run.plan, "unexpected accepted plan edit\n");
  authorizeTestSkip(run.dir, "change_approval");
  const beforeState = readFileSync(join(run.dir, "workflow-state.json"), "utf8");
  const result = cli(run.dir, "skip-stage", "--reason", "用户省略变更审批");
  expect(result.code).toBe(1);
  expect(result.err).toContain("artifact plan changed");
  expect(readFileSync(run.spec, "utf8")).toBe(beforeSpec);
  expect(readFileSync(run.plan, "utf8")).toBe("unexpected accepted plan edit\n");
  expect(readFileSync(join(run.dir, "workflow-state.json"), "utf8")).toBe(beforeState);
  expect(listSkipResults(run.dir)).toEqual([]);
});

test("merge action authorization is separate from the skipped approval and binds the final PR", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "明确省略合入审批").code).toBe(0);
  const path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
  state.stage = "merge_approval";
  const body = JSON.stringify({ url: "https://github.com/example/repo/pull/1", head_commit: "abcdef1234567" });
  state.artifacts.pr = { path: file("pr.json", body), sha256: sha(body) };
  writeFileSync(path, JSON.stringify(state));
  authorizeTestSkip(dir, "merge_approval");
  expect(cli(dir, "skip-stage", "--reason", "不执行独立审批阶段").code).toBe(0);
  const authorized = cli(dir, "authorize-merge", "--decision", "workflow_merge_approved", "--channel", "conversation", "--actor", "owner",
    "--source-text", "授权合入这个最终PR和提交", "--source-time", "2026-10-08T00:00:00Z");
  expect(authorized.code, authorized.err).toBe(0);
  const after = JSON.parse(readFileSync(path, "utf8"));
  expect(after.stage).toBe("merge");
  expect(after.artifacts.merge_approval).toBeUndefined();
  const record = JSON.parse(readFileSync(after.artifacts.merge_action_authorization.path, "utf8"));
  expect(record.subject).toEqual({ pr: sha(body), pr_url: "https://github.com/example/repo/pull/1", head_commit: "abcdef1234567" });
  expect(after.history.map(item => item.outcome)).toEqual(["skipped", "action_authorized"]);
});

function cli(dir: string, ...args: string[]) {
  const p = Bun.spawnSync([process.execPath, script, args[0], "--run-dir", dir, ...args.slice(1)], { cwd: import.meta.dir });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
function cliWithMockOrca(dir: string, mockBin: string, ...args: string[]) {
  const p = Bun.spawnSync([process.execPath, script, args[0], "--run-dir", dir, ...args.slice(1)], {
    cwd: import.meta.dir, env: { ...process.env, PATH: `${mockBin}:${process.env.PATH}` },
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflowctl-"));
  const file = (name: string, body: string) => { const path = join(dir, name); writeFileSync(path, body); return path; };
  return { dir, file };
}
function authorizeTestSkip(dir: string, stage: string) {
  const repo = join(dir, "repo"); mkdirSync(repo, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.repo_path = repo; writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const scope = currentSkipScope(dir, repo);
  const proposal = proposeSkip(dir, stage, `No fresh ${stage} evidence`, scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: `同意跳过 ${stage}`, at: new Date().toISOString(), source_id: `test-${stage}`,
    coordinator_reading: { decision: "approve_skip", stage } }, scope);
}
function simulatedIssue(dir: string, file: (name: string, body: string) => string) {
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  const path = file("issue.json", JSON.stringify({ run_id: state.run_id, spec_sha256: state.artifacts.spec.sha256,
    url: "https://github.com/example/repo/issues/1", number: 1, repository: "example/repo" }));
  expect(cli(dir, "record", "--artifact", "issue", "--file", path).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "done").code).toBe(0);
}
function gitRepo(dir: string) {
  const repo = join(dir, "repo");
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args]);
    expect(result.status, result.stderr.toString()).toBe(0);
  };
  const init = spawnSync("git", ["init", "-q", repo]);
  expect(init.status).toBe(0);
  git("config", "user.name", "Workflow Test"); git("config", "user.email", "workflow@example.test");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git("add", "base.txt"); git("commit", "-qm", "base");
  return repo;
}
// A structural fixture for the evidence contract, not a claim that project tests ran.
function fixtureUnitResults(dir: string, file: (name: string, body: string) => string, name: string, options: { exitCode?: number; failedTests?: number; status?: "fresh" | "carried" } = {}) {
  const treeResult = cli(dir, "tree-sha");
  expect(treeResult.code, treeResult.err).toBe(0);
  const tree = treeResult.out.trim();
  const raw = file(`${name}.raw.log`, "SIMULATED contract fixture; no production test command was executed.\n");
  const exitCode = options.exitCode ?? 0, failedTests = options.failedTests ?? 0;
  const check = { status: options.status ?? "fresh", command: "simulated fixture check", cwd: join(dir, "repo"),
    tested_tree: tree, exit_code: exitCode, failed_tests: failedTests, tests_run: 1,
    evidence: raw, evidence_sha256: sha(readFileSync(raw)),
    ...(options.status === "carried" ? { source: "earlier fixture", applicability: "unchanged input and dependency fixture" } : {}) };
  return file(`${name}.json`, JSON.stringify({ simulated_fixture: true, tree_sha256: tree, exit_code: exitCode,
    failed_tests: failedTests, tests_run: options.status === "carried" ? 0 : 1, checks: [check] }));
}
// The coordinator records its reading of the user's reply with the exact words; there is no signer.
const approveBy = (dir: string, decision: string, text: string, time = "2026-09-27T12:00:00.000Z") =>
  cli(dir, "approve", "--channel", "conversation", "--decision", decision, "--actor", "SIMULATED owner", "--source-text", text, "--source-time", time);

test("Spec and Plan need independent current reviews before version-bound approval", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "一句话需求").code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "done").code).toBe(1);
  const spec = file("spec.md", "spec v1");
  expect(cli(dir, "record", "--artifact", "spec", "--file", spec).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "done").code).toBe(0);
  const review = file("review.md", "pass");
  expect(cli(dir, "record", "--artifact", "spec_review", "--file", review).code).toBe(1);
  expect(cli(dir, "record", "--artifact", "spec_review", "--file", review, "--reviewer", "reviewer-1", "--model", "gpt-6-sol").code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "pass").code).toBe(0);
  simulatedIssue(dir, file);
  const plan = file("plan.md", "plan v1");
  expect(cli(dir, "record", "--artifact", "plan", "--file", plan).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "done").code).toBe(0);
  const planReview = file("plan-review.md", "pass");
  expect(cli(dir, "record", "--artifact", "plan_review", "--file", planReview, "--reviewer", "reviewer-2").code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "pass").code).toBe(0);
  expect(approveBy(dir, "approved", "确认").code).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(state.stage).toBe("implement");
  expect(state.artifacts.approval.binds).toEqual({ spec: state.artifacts.spec.sha256, plan: state.artifacts.plan.sha256 });
});

test("review fails when referenced artifact changes; the Run follows its workflow file as it is now, the copy from the start is a record", () => {
  const { dir, file } = fixture();
  const workflow = file("workflow.yaml", readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8"));
  expect(cli(dir, "init", "--request", "x", "--workflow", workflow).code).toBe(0);
  const spec = file("spec.md", "first");
  cli(dir, "record", "--artifact", "spec", "--file", spec);
  cli(dir, "transition", "--outcome", "done");
  const review = file("review.md", "pass");
  cli(dir, "record", "--artifact", "spec_review", "--file", review, "--reviewer", "r1");
  writeFileSync(spec, "changed");
  expect(cli(dir, "transition", "--outcome", "pass").code).toBe(1);
  writeFileSync(join(dir, "workflow.snapshot.yaml"), "invalid: true\n");
  expect(cli(dir, "status").code).toBe(0);
  // A later version of the file is followed; one that names a stage it does not have is refused.
  writeFileSync(workflow, readFileSync(workflow, "utf8").replace("next: spec_review", "next: spec_reveiw"));
  expect(cli(dir, "status").err).toContain("names unknown stage spec_reveiw");
  // A Run at a stage the workflow no longer has stops with the reason.
  writeFileSync(workflow, readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8"));
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ ...state, stage: "retired_stage" }));
  expect(cli(dir, "status").err).toContain("has no stage retired_stage any more");
});

test("implementation rejects a self-reported failed test run before handoff", () => {
  const { dir, file } = fixture();
  const repo = gitRepo(dir);
  cli(dir, "init", "--repo", repo, "--request", "x");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "implement";
  writeFileSync(statePath, JSON.stringify(state));
  const results = fixtureUnitResults(dir, file, "failed-unit", { exitCode: 1, failedTests: 2 });
  expect(cli(dir, "record", "--artifact", "unit_results", "--file", results).err).toContain("has failures");
  expect(JSON.parse(readFileSync(statePath, "utf8")).artifacts.unit_results).toBeUndefined();
});

test("carried checks keep their original count and raw digest under the current delivery tree", () => {
  const { dir, file } = fixture(), repo = gitRepo(dir);
  expect(cli(dir, "init", "--repo", repo, "--request", "carried fixture").code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "implement"; writeFileSync(statePath, JSON.stringify(state));
  const reportPath = fixtureUnitResults(dir, file, "carried-unit", { status: "carried" });
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  expect(report.tests_run).toBe(0);
  expect(report.checks[0]).toMatchObject({ status: "carried", tests_run: 1, source: "earlier fixture" });
  expect(cli(dir, "record", "--artifact", "unit_results", "--file", reportPath).code).toBe(0);
  const raw = report.checks[0].evidence;
  writeFileSync(raw, "changed raw fixture log\n");
  expect(cli(dir, "record", "--artifact", "unit_results", "--file", reportPath).err).toContain("raw test evidence changed");
});

test("unit retry audit keeps evidence in Run history without advancing the gate", () => {
  const { dir, file } = fixture();
  cli(dir, "init", "--request", "x");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "unit_verify";
  writeFileSync(statePath, JSON.stringify(state));
  const evidence = file("failed-worker.json", "{\"task_status\":\"failed\"}");
  expect(cli(dir, "audit", "--event", "unit_scope_retry", "--evidence", evidence).code).toBe(0);
  const updated = JSON.parse(readFileSync(statePath, "utf8"));
  expect(updated.stage).toBe("unit_verify");
  expect(updated.history.at(-1)).toMatchObject({ outcome: "unit_scope_retry", details: { evidence_path: evidence, evidence_sha256: sha(readFileSync(evidence, "utf8")) } });
});

test("tree-sha reads the current delivery tree without changing Run state", () => {
  const { dir } = fixture(), repo = gitRepo(dir);
  expect(cli(dir, "init", "--request", "tree", "--repo", repo).code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), before = readFileSync(statePath, "utf8");
  const first = cli(dir, "tree-sha");
  expect(first.code, first.err).toBe(0);
  expect(first.out.trim()).toMatch(/^[a-f0-9]{40}$/);
  expect(readFileSync(statePath, "utf8")).toBe(before);
  writeFileSync(join(repo, "base.txt"), "changed\n");
  const second = cli(dir, "tree-sha");
  expect(second.code, second.err).toBe(0);
  expect(second.out.trim()).not.toBe(first.out.trim());
  expect(readFileSync(statePath, "utf8")).toBe(before);
});

test("legacy unit continuation requires already bound passing evidence and creates no pass verdict", () => {
  const { dir, file } = fixture(), repo = gitRepo(dir);
  expect(cli(dir, "init", "--request", "old Run", "--repo", repo).code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), tree = cli(dir, "tree-sha").out.trim();
  const report = file("legacy-unit.json", JSON.stringify({ exit_code: 0, failed_tests: 0, tests_run: 1, simulated_fixture: true }));
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "unit_verify";
  state.artifacts.unit_results = { path: report, sha256: sha(readFileSync(report)), recorded_at: "2026-10-01T00:00:00Z" };
  writeFileSync(statePath, JSON.stringify(state));
  expect(cli(dir, "continue-legacy-unit").err).toContain("verification applicability");
  writeFileSync(join(dir, "verified-trees.json"), JSON.stringify({ unit_tree: tree }));
  const beforeHistory = JSON.parse(readFileSync(statePath, "utf8")).history;
  expect(JSON.parse(cli(dir, "continue-legacy-unit").out)).toMatchObject({ from: "unit_verify", stage: "e2e_verify", execution: "existing_worker_evidence" });
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.history).toEqual(beforeHistory);
  expect(after.artifacts.unit_results.path).toBe(report);
  expect(after.artifacts.code_review).toBeUndefined();
  after.stage = "unit_verify"; writeFileSync(statePath, JSON.stringify(after));
  writeFileSync(join(repo, "base.txt"), "new delivery tree\n");
  expect(cli(dir, "continue-legacy-unit").err).toContain("verification applicability");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("unit_verify");
});

test("SIMULATED end-to-end: one-sentence request reaches complete through every gate", () => {
  const { dir, file } = fixture();
  const repo = gitRepo(dir);
  writeFileSync(join(repo, "base.txt"), "modified\n");
  writeFileSync(join(repo, "new.txt"), "untracked evidence\n");
  const ok = (...args: string[]) => {
    const result = cli(dir, ...args);
    expect(result.code, `${args.join(" ")}: ${result.err}`).toBe(0);
    return result;
  };
  const record = (name: string, body: string, reviewer?: string) => {
    const path = file(`${name}-${reviewer ?? "author"}.md`, body);
    ok("record", "--artifact", name, "--file", path, ...(reviewer ? ["--reviewer", reviewer, "--model", "mock-model"] : []));
    return path;
  };
  const advance = (outcome: string, ...extra: string[]) => ok("transition", "--outcome", outcome, ...extra);

  // All workers, external systems, and human approvals in this test are simulated.
  ok("init", "--request", "给示例项目增加一个搜索入口", "--repo", repo);
  const specPath = record("spec", "# SIMULATED Spec\nAcceptance: search finds a matching item."); advance("done");
  record("spec_review", "# SIMULATED independent review\npass", "spec-reviewer"); advance("pass");
  simulatedIssue(dir, file);
  record("plan", "# SIMULATED Plan\nImplement and test search."); advance("done");
  record("plan_review", "# SIMULATED independent review\npass", "plan-reviewer"); advance("pass");
  const approve = (decision: string, text: string) => { const result = approveBy(dir, decision, text); expect(result.code, result.err).toBe(0); };
  approve("approved", "可以，开始做吧");
  record("implementation", "# SIMULATED implementation receipt");
  ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(dir, file, "simulated-implementation"));
  advance("done");
  record("e2e_results", "# SIMULATED E2E\nSearch result observed."); advance("pass");
  const diff = ok("diff-sha").out.trim();
  const codexEvidence = "SIMULATED Codex source review: no high findings";
  const claudeEvidence = "SIMULATED Claude source review: no high findings";
  const codexPath = file("codex-review.txt", codexEvidence);
  const claudePath = file("claude-review.txt", claudeEvidence);
  record("code_review", JSON.stringify({ diff_sha256: diff, blocking_count: 0, reviews: [
    { source: "codex", review_id: "SIMULATED-codex-review", path: codexPath, sha256: sha(codexEvidence) },
    { source: "claude", review_id: "SIMULATED-claude-review", path: claudePath, sha256: sha(claudeEvidence) },
  ] })); advance("pass");
  // The docs stage appends the final status after the accepted text.
  writeFileSync(specPath, readFileSync(specPath, "utf8") + "\n## Final status\n\nverified.\n");
  record("functional_spec", "<!doctype html><title>SIMULATED functional spec</title>");
  record("project_design", "<!doctype html><title>SIMULATED design</title>");
  ok("record", "--artifact", "related_docs", "--file", specPath);
  record("changelog", "# SIMULATED changelog\nAdded search."); advance("done");
  record("docs_review", "# SIMULATED independent docs review\npass", "docs-reviewer"); advance("pass");
  record("pr", JSON.stringify({ url: "https://example.test/owner/repo/pull/1", head_commit: "0123456789abcdef", simulated: true })); advance("done");
  record("delivery", "# SIMULATED delivery report\nPR ready."); advance("done");
  approve("manual_merge", "这个我自己来合");
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(state.stage).toBe("complete");
  expect(state.history.map((h: any) => h.from)).toEqual([
    "spec", "spec_review", "issue", "plan", "plan_review", "implementation_approval", "implement", "e2e_verify", "code_review", "docs_update", "docs_review", "create_pr", "report", "merge_approval",
  ]);
  expect(state.artifacts.merge_approval.binds.head_commit).toBe("0123456789abcdef");
});

test("reviewer returns ambiguity to Spec author; only a recorded user answer resumes it", () => {
  const { dir, file } = fixture();
  const statePath = join(dir, "workflow-state.json");
  expect(cli(dir, "init", "--request", "ambiguous").code).toBe(0);
  const spec = file("spec.md", "initial spec");
  expect(cli(dir, "record", "--artifact", "spec", "--file", spec).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "done").code).toBe(0);
  const review = file("review.md", "Two product interpretations need checking.");
  expect(cli(dir, "record", "--artifact", "spec_review", "--file", review, "--reviewer", "independent-reviewer").code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "needs_user").code).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("spec");
  expect(cli(dir, "transition", "--outcome", "needs_user").code).toBe(1);
  const question = file("question.json", JSON.stringify({ question: "管理员是否可以输入 0 天？", options: [
    { label: "允许", impact: "许可证立即过期" }, { label: "不允许", impact: "只接受正整数" },
  ] }));
  expect(cli(dir, "transition", "--outcome", "needs_user", "--question-file", question).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "answered").code).toBe(1);
  expect(cli(dir, "answer", "--text", "不允许 0 天", "--actor", "owner", "--channel", "conversation", "--message-id", "msg-1").code).toBe(0);
  const answered = JSON.parse(readFileSync(statePath, "utf8"));
  expect(answered.stage).toBe("spec");
  expect(answered.clarifications.at(-1)).toMatchObject({ answer: "不允许 0 天", actor: "owner", message_id: "msg-1" });
  expect(answered.pending_question).toBeUndefined();
  expect(cli(dir, "answer", "--text", "允许", "--actor", "owner", "--channel", "conversation").code).toBe(1);
});

test("CodeReviewDouble gate checks both reviewers and current tracked plus untracked diff", () => {
  const { dir, file } = fixture(); const repo = gitRepo(dir);
  cli(dir, "init", "--request", "review", "--repo", repo);
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "code_review";
  writeFileSync(statePath, JSON.stringify(state));
  const digest = cli(dir, "diff-sha").out.trim();
  const source1 = file("codex.txt", "codex review"); const source2 = file("claude.txt", "claude review");
  const report = file("review.json", JSON.stringify({ diff_sha256: digest, blocking_count: 0, reviews: [{ source: "codex", review_id: "r1" }] }));
  expect(cli(dir, "record", "--artifact", "code_review", "--file", report).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "pass", "--high-count", "0").code).toBe(1);
  writeFileSync(report, JSON.stringify({ diff_sha256: digest, blocking_count: 0, reviews: [
    { source: "codex", review_id: "r1", path: source1, sha256: sha("codex review") },
    { source: "claude", review_id: "r2", path: source2, sha256: sha("claude review") },
  ] }));
  cli(dir, "record", "--artifact", "code_review", "--file", report);
  writeFileSync(join(repo, "untracked.txt"), "new code");
  expect(cli(dir, "transition", "--outcome", "pass").code).toBe(1);
});

test("conversation approval needs a decision valid for the stage and the user's exact words", () => {
  const { dir } = fixture(); cli(dir, "init", "--request", "approval");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "merge_approval";
  const prPath = join(dir, "pr.json");
  writeFileSync(prPath, JSON.stringify({ url: "https://github.com/example/repo/pull/10", head_commit: "abc1234" }));
  state.artifacts.pr = { path: prPath, sha256: sha(readFileSync(prPath, "utf8")) };
  writeFileSync(statePath, JSON.stringify(state));
  const base = ["approve", "--channel", "conversation", "--actor", "owner", "--source-time", "2026-09-29T08:00:00.000Z"];
  expect(cli(dir, ...base, "--source-text", "可以合").err).toContain("missing --decision");
  expect(cli(dir, ...base, "--source-text", "可以合", "--decision", "approved").err).toContain("invalid approval decision");
  expect(cli(dir, ...base, "--source-text", " ", "--decision", "workflow_merge_approved").err).toContain("exact --source-text");
  expect(cli(dir, ...base, "--source-text", "可以合", "--decision", "workflow_merge_approved").code).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("merge");
  expect(JSON.parse(readFileSync(after.artifacts.merge_approval.path, "utf8"))).toMatchObject({ decision: "workflow_merge_approved", source_text: "可以合" });
});

test("email approval records the coordinator's reading of the recipient's reply in the sent thread", () => {
  const { dir } = fixture(); cli(dir, "init", "--request", "approval");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "merge_approval";
  const prPath = join(dir, "pr.json"), pr = { url: "https://github.com/example/repo/pull/10", head_commit: "abc1234" };
  writeFileSync(prPath, JSON.stringify(pr));
  const prSha = sha(readFileSync(prPath, "utf8"));
  state.artifacts.pr = { path: prPath, sha256: prSha };
  writeFileSync(statePath, JSON.stringify(state));
  const mailDir = join(dir, "mail"), request = join(mailDir, "approval-merge.json");
  mkdirSync(mailDir);
  const write = (from: string) => writeFileSync(request, JSON.stringify({ kind: "approval", run_id: state.run_id, stage: "merge_approval", to: "owner@example.com",
    subject: { pr: prSha, pr_url: pr.url, head_commit: pr.head_commit }, status: "sent", gmail_message_id: "sent-1", gmail_thread_id: "thread-1", claimed_at: "2026-09-29T07:59:00.000Z", sent_at: "2026-09-29T08:00:00.000Z",
    reply: { message_id: "reply-1", thread_id: "thread-1", received_at: "2026-09-29T08:05:00.000Z", from, body: "可以，合吧" } }));
  write("intruder@example.com");
  expect(cli(dir, "approve", "--mail-request", request, "--decision", "workflow_merge_approved").err).toContain("sender");
  write("Owner <owner@example.com>");
  // The coordinator's reading of the reply is required and must be an option of this stage.
  expect(cli(dir, "approve", "--mail-request", request).code).toBe(1);
  expect(cli(dir, "approve", "--mail-request", request, "--decision", "approved").err).toContain("decision must be one of");
  // The user wrote twice ("可以，合吧", then "先别合"): a decision read from the first is not recorded on the second's evidence.
  const twice = JSON.parse(readFileSync(request, "utf8"));
  writeFileSync(request, JSON.stringify({ ...twice, earlier_replies: [twice.reply], reply: { ...twice.reply, message_id: "reply-2", received_at: "2026-09-29T08:06:00.000Z", body: "先别合" } }));
  expect(cli(dir, "approve", "--mail-request", request, "--message-id", "reply-1", "--decision", "workflow_merge_approved").err).toContain("the user wrote again after reply reply-1");
  expect(cli(dir, "approve", "--mail-request", request, "--decision", "workflow_merge_approved").err).toContain("name the reply you decided from");
  writeFileSync(request, JSON.stringify(twice));
  const result = cli(dir, "approve", "--mail-request", request, "--message-id", "reply-1", "--decision", "workflow_merge_approved");
  expect(result.code, result.err).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("merge");
  const approval = JSON.parse(readFileSync(after.artifacts.merge_approval.path, "utf8"));
  expect(approval).toMatchObject({ decision: "workflow_merge_approved", channel: "email", message_id: "reply-1", mail_request: { path: request } });
});

test("development auto approval is explicit, bound to reviewed Spec and Plan, and cannot approve merge", () => {
  const { dir, file } = fixture();
  const ok = (...args: string[]) => expect(cli(dir, ...args).code).toBe(0);
  ok("init", "--request", "one sentence", "--mode", "development_test", "--authorization-source", "用户授权开发测试期间由协调者自动确认");
  const spec = file("spec.md", "spec"); ok("record", "--artifact", "spec", "--file", spec); ok("transition", "--outcome", "done");
  const specReview = file("spec-review.md", "pass"); ok("record", "--artifact", "spec_review", "--file", specReview, "--reviewer", "r1"); ok("transition", "--outcome", "pass");
  simulatedIssue(dir, file);
  const plan = file("plan.md", "plan"); ok("record", "--artifact", "plan", "--file", plan); ok("transition", "--outcome", "done");
  const planReview = file("plan-review.md", "pass"); ok("record", "--artifact", "plan_review", "--file", planReview, "--reviewer", "r2"); ok("transition", "--outcome", "pass");
  const args = [process.execPath, script, "approve-dev", "--run-dir", dir, "--authorization-text", "用户授权开发测试期间由协调者自动确认"];
  expect(Bun.spawnSync(args).exitCode).toBe(1);
  expect(Bun.spawnSync(args, { env: { ...process.env, ORCA_WORKFLOW_DEV_AUTO_APPROVAL: "1" } }).exitCode).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(state.stage).toBe("implement");
  expect(state.history.at(-1).outcome).toBe("development_auto_approved");
  const approval = JSON.parse(readFileSync(state.artifacts.approval.path, "utf8"));
  expect(approval.mode).toBe("development_auto");
  expect(approval.channel).toBe("delegated-development-test");
  state.stage = "merge_approval"; writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  expect(Bun.spawnSync(args, { env: { ...process.env, ORCA_WORKFLOW_DEV_AUTO_APPROVAL: "1" } }).exitCode).toBe(1);
});

test("a test fix verifies worker evidence then returns to the real-environment check", () => {
  const { dir, file } = fixture();
  const repo = gitRepo(dir);
  cli(dir, "init", "--repo", repo, "--request", "fix");
  const statePath = join(dir, "workflow-state.json");
  for (const outcome of ["other_change", "substantive_logic_change"]) {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.stage = "test_fix"; state.route = "test_loop"; state.recheck = { trigger: "e2e_failed", stages: ["e2e_verify"], then: { after: "e2e_verify" } };
    delete state.artifacts.unit_results;
    writeFileSync(statePath, JSON.stringify(state));
    expect(cli(dir, "transition", "--outcome", outcome).err).toContain("missing artifact unit_results");
    const result = fixtureUnitResults(dir, file, `test-fix-${outcome}`);
    expect(cli(dir, "record", "--artifact", "unit_results", "--file", result).code).toBe(0);
    expect(cli(dir, "transition", "--outcome", outcome).code).toBe(0);
    expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("e2e_verify");
  }
});

test("bind-repo confirms Git and Orca worktree identity for an old pending Run", () => {
  const { dir } = fixture(); const repo = gitRepo(dir);
  cli(dir, "init", "--request", "old Run without repo");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "implementation_approval";
  writeFileSync(statePath, JSON.stringify(state));
  const head = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const mockBin = join(dir, "mock-bin");
  const makeMock = (path: string, advertisedHead: string) => {
    Bun.spawnSync(["mkdir", "-p", mockBin]);
    const response = JSON.stringify({ ok: true, result: { worktree: { id: "orca-worktree-test", path, head: advertisedHead } } });
    writeFileSync(join(mockBin, "orca-ide"), `#!/bin/sh\nprintf '%s\\n' '${response}'\n`);
    chmodSync(join(mockBin, "orca-ide"), 0o755);
  };
  makeMock(repo, head);
  const bind = (...extra: string[]) => cliWithMockOrca(dir, mockBin, "bind-repo", "--repo", repo, "--confirm-path", repo, "--confirm-head", head, ...extra);
  expect(cliWithMockOrca(dir, mockBin, "bind-repo", "--repo", repo, "--confirm-path", repo, "--confirm-head", "wrong").code).toBe(1);
  makeMock(repo, "wrong-orca-head");
  expect(bind().code).toBe(1);
  makeMock(repo, head);
  expect(bind().code).toBe(0);
  const bound = JSON.parse(readFileSync(statePath, "utf8"));
  expect(bound.repo_path).toBe(realpathSync(repo));
  expect(bound.repo_head_at_binding).toBe(head);
  expect(bound.orca_worktree_id).toBe("orca-worktree-test");
  expect(bound.history.at(-1)).toMatchObject({ outcome: "bind_repo", details: { repo_path: realpathSync(repo), head, orca_worktree_id: "orca-worktree-test" } });
  bound.stage = "implement";
  writeFileSync(statePath, JSON.stringify(bound));
  expect(bind().code).toBe(1);
});

test("an authorized Spec review skip at its round limit records the missing review for later approval", () => {
  const { dir, file } = fixture();
  const ok = (...args: string[]) => { const r = cli(dir, ...args); expect(r.code, r.err).toBe(0); return r; };
  ok("init", "--request", "one sentence");
  let round = 0;
  const reviseRound = () => {
    ok("record", "--artifact", "spec", "--file", file(`spec-${round}.md`, `spec ${round}`)); ok("transition", "--outcome", "done");
    ok("record", "--artifact", "spec_review", "--file", file(`review-${round}.md`, "revise: medium finding"), "--reviewer", `reviewer-${round}`);
    ok("transition", "--outcome", "revise"); round++;
  };
  for (let i = 0; i < 4; i++) reviseRound();
  // Four rounds: the author's fix still goes to review.
  ok("record", "--artifact", "spec", "--file", file("spec-4.md", "spec 4")); ok("transition", "--outcome", "done");
  const early = cli(dir, "waive-review", "--file", file("waiver-early.md", "limit"));
  expect(early.err).toContain("has had 4 review round(s); its limit is 5");
  ok("record", "--artifact", "spec_review", "--file", file("review-4.md", "revise"), "--reviewer", "reviewer-4");
  ok("transition", "--outcome", "revise");
  // Fifth round sent it back: the final fix still needs a review unless the user authorizes a skip.
  ok("record", "--artifact", "spec", "--file", file("spec-5.md", "spec 5, critical/high/medium fixed")); ok("transition", "--outcome", "done");
  expect(cli(dir, "waive-review", "--file", file("waiver.md", "reached limit")).code).toBe(1);
  expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("spec_review");
  authorizeTestSkip(dir, "spec_review");
  const waived = cli(dir, "waive-review", "--file", file("waiver.md", "reached limit"));
  expect(waived.code, waived.err).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  expect(state.reviews.spec_review).toBeUndefined();
  expect(state.artifacts.spec_review).toBeUndefined();
  expect(state.stage).toBe("issue");
  expect(listSkipResults(dir).find(item => item.stage === "spec_review")?.status).toBe("skipped");
  simulatedIssue(dir, file);
  expect(cli(dir, "record", "--artifact", "plan", "--file", file("plan-after-skip.md", "T1 implementation")).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "done").code).toBe(0);
  authorizeTestSkip(dir, "plan_review");
  expect(cli(dir, "skip-stage", "--reason", "用户批准省略计划复审").code).toBe(0);
  expect(approveBy(dir, "approved", "确认开发").code).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("implement");
});

test("an authorized skip enters the next stage with a recorded missing input", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "test a scenario").code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "e2e_verify";
  for (const name of ["spec", "implementation", "unit_results"]) {
    const path = file(`${name}.md`, `${name} evidence`);
    state.artifacts[name] = { path, sha256: sha(`${name} evidence`) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  authorizeTestSkip(dir, "e2e_verify");
  const skipped = cli(dir, "skip-stage", "--reason", "real environment unavailable");
  expect(skipped.code, skipped.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("code_review");
  expect(listSkipResults(dir).find(item => item.stage === "e2e_verify")?.gap).toBe("real environment unavailable");
});

for (const earlierOrder of [false, true]) test(`skipping code review records the code version so later edits require rechecking${earlierOrder ? "; a Run that reached it before the real-environment check gets that check next" : ""}`, () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "test a scenario").code).toBe(0);
  const repo = gitRepo(dir), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "code_review"; state.repo_path = repo;
  if (earlierOrder) state.history.push({ at: "t", from: "implement", outcome: "done", to: "code_review" });
  for (const name of ["spec", "plan", "implementation"]) {
    const body = `${name} evidence`;
    state.artifacts[name] = { path: file(`${name}.md`, body), sha256: sha(body) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const scope = currentSkipScope(dir, repo), proposal = proposeSkip(dir, "code_review", "没有代码审查", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "本轮跳过代码审查", at: new Date().toISOString(), source_id: "turn-user",
    coordinator_reading: { decision: "approve_skip", stage: "code_review" } }, scope);
  const result = cli(dir, "skip-stage", "--reason", "本轮没有代码审查");
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).history.at(-1).details.skip_tree).toBe(scope.code_tree);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe(earlierOrder ? "e2e_verify" : "docs_update");
  if (!earlierOrder) return;
  // The skip of the review still stands when the Run comes back from that check: no reviewer is asked for after all.
  expect(JSON.parse(readFileSync(statePath, "utf8")).skip_intents.at(-1).remaining).toEqual(["code_review"]);
  const e2e = cli(dir, "record", "--artifact", "e2e_results", "--file", file("e2e.md", "checked in the real environment"));
  expect(e2e.code, e2e.err).toBe(0);
  const passed = cli(dir, "transition", "--outcome", "pass");
  expect(passed.code, passed.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("code_review");
  const again = cli(dir, "apply-planned-skip");
  expect(again.code, again.err).toBe(0);
  const end = JSON.parse(readFileSync(statePath, "utf8"));
  expect(end.stage).toBe("docs_update");
  expect(end.skip_intents.at(-1).remaining).toEqual([]);
  expect(listSkipResults(dir).map(item => item.stage)).toEqual(["code_review"]);
});

test("an authorized independent review skip records a gap without a passing reviewer", () => {
  const { dir } = fixture();
  expect(cli(dir, "init", "--request", "document the change").code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "docs_review";
  writeFileSync(statePath, JSON.stringify(state));
  authorizeTestSkip(dir, "docs_review");
  const result = cli(dir, "skip-stage", "--reason", "No independent document review was run");
  expect(result.code, result.err).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("create_pr");
  expect(after.history.at(-1).outcome).toBe("skipped");
  expect(after.reviews.docs_review).toBeUndefined();
  expect(readFileSync(join(dir, "skip", "results", `${JSON.parse(result.out).authorization}.json`), "utf8")).toContain("No independent document review was run");
});

test("one user authorization skips CR and document update together and leaves their evidence explicitly missing", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "验收场景").code).toBe(0);
  const repo = gitRepo(dir), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "code_review"; state.repo_path = repo;
  for (const name of ["spec", "plan", "unit_results", "implementation"]) {
    const body = `${name} evidence`;
    state.artifacts[name] = { path: file(`${name}.md`, body), sha256: sha(body) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const stages = ["code_review", "docs_update"], scope = currentSkipScope(dir, repo);
  const proposal = proposeSkipGroup(dir, stages, "用户自行验收；缺少代码审查和项目文档", scope);
  const call = () => cli(dir, "skip-stages", "--stage", stages[0], "--stage", stages[1], "--reason", "用户已自行验收");
  expect(call().code).toBe(1);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "跳过 QA 和文档更新，我已自行验收", at: new Date().toISOString(), source_id: "turn-user",
    coordinator_reading: { decision: "approve_skip", stages } }, scope);
  const done = call();
  expect(done.code, done.err).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("docs_review");
  expect(after.artifacts.code_review).toBeUndefined();
  expect(after.artifacts.functional_spec).toBeUndefined();
  expect(listSkipResults(dir).map(item => [item.stage, item.status]).sort()).toEqual(stages.map(stage => [stage, "skipped"]).sort());
  writeFileSync(join(repo, "base.txt"), "code changed after skip\n");
  const reviewing = JSON.parse(readFileSync(statePath, "utf8")), review = file("docs-review.md", "fixture document review passed");
  reviewing.reviews.docs_review = [{ path: review, sha256: sha(readFileSync(review, "utf8")), reviewer: "docs-fixture", binds: {} }];
  writeFileSync(statePath, JSON.stringify(reviewing));
  const accepted = cli(dir, "transition", "--outcome", "pass");
  expect(accepted.code, accepted.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("create_pr");
  expect(listSkipResults(dir).map(item => [item.stage, item.status]).sort()).toEqual(stages.map(stage => [stage, "skipped"]).sort());
});

test("an in-flight skip queues a receiver decision rather than waiting for hand-in", () => {
  const { dir } = fixture();
  expect(cli(dir, "init", "--request", "验收场景").code).toBe(0);
  const repo = gitRepo(dir), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "e2e_verify"; state.repo_path = repo;
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const scope = currentSkipScope(dir, repo);
  const proposal = proposeSkipGroup(dir, ["e2e_verify", "docs_update"], "不做本轮验收和文档更新", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "跳过 QA 和文档更新", at: new Date().toISOString(), source_id: "turn-user",
    coordinator_reading: { decision: "approve_skip", stages: ["e2e_verify", "docs_update"] } }, scope);
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "e2e_verify", phase: "dispatched", task: "task_live" }));
  const result = cli(dir, "skip-stages", "--stage", "e2e_verify", "--stage", "docs_update", "--reason", "用户已验收");
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out).outcome).toBe("queued");
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("e2e_verify");
  expect(listSkipResults(dir)).toEqual([]);
});

test("one user authorization can skip document production and review before PR", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "紧急修复").code).toBe(0);
  const repo = gitRepo(dir), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "docs_update"; state.repo_path = repo;
  for (const name of ["spec", "implementation", "test_acceptance"]) {
    const body = `${name} evidence`;
    state.artifacts[name] = { path: file(`${name}.md`, body), sha256: sha(body) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const stages = ["docs_update", "docs_review"], scope = currentSkipScope(dir, repo);
  const proposal = proposeSkipGroup(dir, stages, "没有本轮项目文档和复审", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "先跳过文档更新和复审，直接建 PR", at: new Date().toISOString(), source_id: "turn-user",
    coordinator_reading: { decision: "approve_skip", stages } }, scope);
  const done = cli(dir, "skip-stages", "--stage", stages[0], "--stage", stages[1], "--reason", "紧急修复先建 PR");
  expect(done.code, done.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("create_pr");
  expect(listSkipResults(dir).map(item => item.stage).sort()).toEqual([...stages].sort());
  writeFileSync(join(repo, "README.md"), "documents changed after the skip\n");
  const delivering = JSON.parse(readFileSync(statePath, "utf8")), pr = file("pr.json", JSON.stringify({ url: "https://example.test/pr/1", head_commit: "fixture" }));
  delivering.artifacts.pr = { path: pr, sha256: sha(readFileSync(pr, "utf8")) };
  writeFileSync(statePath, JSON.stringify(delivering));
  const accepted = cli(dir, "transition", "--outcome", "done");
  expect(accepted.code, accepted.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("report");
  expect(listSkipResults(dir).map(item => item.stage).sort()).toEqual([...stages].sort());
});

test("one authorization skipping the review and the real-environment check of a Run in the earlier order ends at the documents", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "两步都不做").code).toBe(0);
  const repo = gitRepo(dir), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "code_review"; state.repo_path = repo;
  state.history.push({ at: "t", from: "implement", outcome: "done", to: "code_review" });
  for (const name of ["spec", "plan", "unit_results", "implementation"]) {
    const body = `${name} evidence`;
    state.artifacts[name] = { path: file(`${name}.md`, body), sha256: sha(body) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const stages = ["code_review", "e2e_verify"], scope = currentSkipScope(dir, repo);
  const proposal = proposeSkipGroup(dir, stages, "没有代码审查和真实环境测试", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "代码审查和真实环境测试都跳过", at: new Date().toISOString(), source_id: "turn-user",
    coordinator_reading: { decision: "approve_skip", stages } }, scope);
  const result = cli(dir, "skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "用户两步都不做");
  expect(result.code, result.err).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("docs_update");
  expect(after.skip_intents.at(-1).remaining).toEqual([]);
  expect(listSkipResults(dir).map(item => item.stage).sort()).toEqual([...stages].sort());
});

test("one explicit authorization can skip CR and documentation through to PR", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "紧急修复").code).toBe(0);
  const repo = gitRepo(dir), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "code_review"; state.repo_path = repo;
  for (const name of ["spec", "plan", "unit_results", "implementation"]) {
    const body = `${name} evidence`;
    state.artifacts[name] = { path: file(`${name}.md`, body), sha256: sha(body) };
  }
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: repo }));
  const stages = ["code_review", "docs_update", "docs_review"], scope = currentSkipScope(dir, repo);
  const proposal = proposeSkipGroup(dir, stages, "没有真实测试和项目文档", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "我已自行验收，跳过 QA 和文档更新复审，先建 PR", at: new Date().toISOString(), source_id: "turn-user",
    coordinator_reading: { decision: "approve_skip", stages } }, scope);
  const result = cli(dir, "skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "用户先建 PR");
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("create_pr");
  expect(listSkipResults(dir).map(item => item.stage).sort()).toEqual([...stages].sort());
  writeFileSync(join(repo, "base.txt"), "code changed after skip\n");
  const delivering = JSON.parse(readFileSync(statePath, "utf8")), pr = file("pr.json", JSON.stringify({ url: "https://example.test/pr/1", head_commit: "fixture" }));
  delivering.artifacts.pr = { path: pr, sha256: sha(readFileSync(pr, "utf8")) };
  writeFileSync(statePath, JSON.stringify(delivering));
  const accepted = cli(dir, "transition", "--outcome", "done");
  expect(accepted.code, accepted.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("report");
  expect(listSkipResults(dir).map(item => item.stage).sort()).toEqual([...stages].sort());
});

// Spec, Plan, reviews and the user's implementation approval, then into implementation.
function approvedRun() {
  const { dir, file } = fixture();
  const ok = (...args: string[]) => { const r = cli(dir, ...args); expect(r.code, r.err).toBe(0); return r; };
  const repo = gitRepo(dir);
  ok("init", "--request", "锁定就送翻译", "--repo", repo);
  const spec = file("spec.md", "REQ-1 句号是切点\n"), plan = file("plan.md", "T1 改切点判断\n");
  ok("record", "--artifact", "spec", "--file", spec); ok("transition", "--outcome", "done");
  ok("record", "--artifact", "spec_review", "--file", file("sr.md", "pass"), "--reviewer", "r1"); ok("transition", "--outcome", "pass");
  simulatedIssue(dir, file);
  ok("record", "--artifact", "plan", "--file", plan); ok("transition", "--outcome", "done");
  ok("record", "--artifact", "plan_review", "--file", file("pr.md", "pass"), "--reviewer", "r2"); ok("transition", "--outcome", "pass");
  expect(approveBy(dir, "approved", "同意").code).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const read = () => JSON.parse(readFileSync(statePath, "utf8"));
  return { dir, file, ok, spec, plan, repo, read };
}

test("an old TR pass reaches documents only when its report passes the current delivery version", () => {
  for (const [reportedOutcome, stale, expected] of [
    ["supplement", false, "e2e_verify"], ["pass", true, "e2e_verify"], ["pass", false, "docs_update"],
  ] as const) {
    const { dir, file } = fixture(), repo = gitRepo(dir);
    expect(cli(dir, "init", "--request", "old TR", "--repo", repo).code).toBe(0);
    const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
    state.stage = "test_acceptance";
    writeFileSync(statePath, JSON.stringify(state));
    const current = cli(dir, "tree-sha").out.trim();
    const report = file("old-tr.json", JSON.stringify({ outcome: reportedOutcome,
      reviewed_tree: stale ? "stale" : current, gaps: reportedOutcome === "supplement"
        ? [{ id: "gap-1", kind: "scenario", description: "missing real case", required_evidence: "CLI output" }] : [] }));
    writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "test_acceptance", task: "task_old", accepted: false }));
    const result = cli(dir, "continue-retired-test", "--outcome", "pass", "--task", "task_old", "--artifact", report);
    expect(result.code, result.err).toBe(0);
    const after = JSON.parse(readFileSync(statePath, "utf8"));
    expect(after.stage).toBe(expected);
    expect(after.artifacts.test_acceptance.path).toBe(report);
    expect(after.history.at(-1).outcome).toBe(expected === "docs_update" ? "retired_pass" : "retired_pass_unverified");
  }
});
// A change is written up with the revised drafts and waits for the user's one decision.
function proposeChange(run: ReturnType<typeof approvedRun>, revisedSpec = "REQ-1 句号和逗号是切点\n") {
  run.ok("change", "--text", "逗号也算切点", "--actor", "owner", "--channel", "conversation");
  expect(run.read().stage).toBe("implement"); // recorded, applied at the next stage boundary
  const applied = JSON.parse(run.ok("apply-change").out);
  expect(applied).toMatchObject({ from: "implement", stage: "change_proposal" });
  const request = run.read().change_request;
  writeFileSync(request.spec, revisedSpec); writeFileSync(request.plan, "T1 改切点判断，加逗号\n");
  run.ok("record", "--artifact", "change_proposal", "--file", run.file("proposal.md", "## 给用户的摘要\n逗号也切\n")); run.ok("transition", "--outcome", "done");
  expect(run.read().stage).toBe("change_approval");
  // The accepted files are untouched until the user decides.
  expect(readFileSync(run.spec, "utf8")).toBe("REQ-1 句号是切点\n");
}

test("a changed draft can be formally revised, archived and returned to proposal writing", () => {
  const run = approvedRun();
  proposeChange(run);
  const before = run.read(), request = before.change_request;
  const originalProposal = before.artifacts.change_proposal;
  const oldSpecSha = request.spec_sha256, oldPlanSha = request.plan_sha256;
  writeFileSync(request.spec, "REQ-1 已被改坏的草稿\n");
  const result = run.ok("revise-change", "--reason", "提案把切点写错了", "--actor", "coordinator");
  const after = run.read(), archive = join(request.dir, "revisions", "1");
  expect(JSON.parse(result.out)).toMatchObject({ revision: 2, stage: "change_proposal" });
  expect(after.stage).toBe("change_proposal");
  expect(cli(run.dir, "revise-change", "--reason", "重复", "--actor", "coordinator").code).not.toBe(0);
  expect(after.change_request).toMatchObject({ round: request.round, revision: 2, from: request.from });
  expect(after.artifacts.change_proposal).toBeUndefined();
  expect(readFileSync(join(archive, "change_proposal.md"), "utf8")).toBe(readFileSync(originalProposal.path, "utf8"));
  expect(JSON.parse(readFileSync(join(archive, "manifest.json"), "utf8"))).toMatchObject({ revision: 1,
    spec_sha256: oldSpecSha, plan_sha256: oldPlanSha, reason: "提案把切点写错了" });
  expect(readFileSync(join(archive, "spec.md"), "utf8")).toBe("REQ-1 已被改坏的草稿\n");
  expect(after.history.at(-1)).toMatchObject({ outcome: "change_proposal_revised", from: "change_approval", to: "change_proposal",
    details: { reason: "提案把切点写错了", revision: "2", actor: "coordinator" } });
});

test("a failed mail supersede preserves a complete archive and the same revision can be retried", () => {
  const run = approvedRun();
  proposeChange(run);
  const before = run.read(), request = before.change_request;
  const archive = join(request.dir, "revisions", "1"), mailDir = join(run.dir, "mail");
  mkdirSync(mailDir, { recursive: true });
  const brokenMail = join(mailDir, "unrelated.json");
  writeFileSync(brokenMail, "{");
  const first = cli(run.dir, "revise-change", "--reason", "修正提案", "--actor", "coordinator");
  expect(first.code).not.toBe(0);
  expect(existsSync(archive)).toBe(true);
  const manifest = readFileSync(join(archive, "manifest.json"), "utf8");
  expect(run.read().stage).toBe("change_approval");

  writeFileSync(brokenMail, JSON.stringify({ kind: "unrelated" }));
  const retry = cli(run.dir, "revise-change", "--reason", "修正提案", "--actor", "coordinator");
  expect(retry.code, retry.err).toBe(0);
  expect(run.read()).toMatchObject({ stage: "change_proposal", change_request: { round: request.round, revision: 2 } });
  expect(readFileSync(join(archive, "manifest.json"), "utf8")).toBe(manifest);
  expect(JSON.parse(readFileSync(join(archive, "manifest.json"), "utf8"))).toMatchObject({
    round: request.round, revision: 1, reason: "修正提案", actor: "coordinator",
  });
});

test("a damaged or mismatched revision archive is preserved and cannot be reused", () => {
  const run = approvedRun();
  proposeChange(run);
  const request = run.read().change_request, archive = join(request.dir, "revisions", "1");
  mkdirSync(archive, { recursive: true });
  writeFileSync(join(archive, "manifest.json"), JSON.stringify({ schema: 1, identity: "wrong" }));
  const before = run.read(), result = cli(run.dir, "revise-change", "--reason", "修正提案", "--actor", "coordinator");
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("revision archive is damaged or belongs to a different retry");
  expect(run.read()).toEqual(before);
  expect(readFileSync(join(archive, "manifest.json"), "utf8")).toBe(JSON.stringify({ schema: 1, identity: "wrong" }));
});

test("revising a proposal invalidates its old approval mail even when the next proposal is identical", () => {
  const run = approvedRun();
  proposeChange(run);
  const request = run.read().change_request;
  const oldSubject = changeSubject(run.read());
  mkdirSync(join(run.dir, "mail"), { recursive: true });
  const mail = join(run.dir, "mail", "approval-change_approval-old.json");
  writeFileSync(mail, JSON.stringify({ kind: "approval", status: "sent", stage: "change_approval", subject: oldSubject }));
  writeFileSync(join(run.dir, "mail", "question-change.json"), JSON.stringify({kind: "coordinator_question", approval_stage: "change_approval", approval_subject: oldSubject}));
  run.ok("revise-change", "--reason", "修正提案", "--actor", "coordinator");
  expect(readdirSync(join(run.dir, "mail"))).toContain("question-change.json.superseded-revision-2");
  writeFileSync(request.spec, "REQ-1 句号和逗号是切点\n");
  writeFileSync(request.plan, "T1 改切点判断，加逗号\n");
  run.ok("record", "--artifact", "change_proposal", "--file", run.file("proposal-again.md", "## 给用户的摘要\n逗号也切\n"));
  const newSubject = changeSubject(run.read());
  expect(newSubject).toMatchObject({ revision: "2" });
  expect(newSubject).toEqual(expect.objectContaining({ change_proposal: oldSubject.change_proposal }));
  run.ok("transition", "--outcome", "done");
  const beforeStaleConversation = readFileSync(join(run.dir, "workflow-state.json"), "utf8");
  const staleConversation = cli(run.dir, "approve", "--channel", "conversation", "--decision", "change_develop", "--actor", "owner", "--source-text", "同意旧提案", "--source-time", "2026-09-30T08:00:00Z");
  expect(staleConversation.code).not.toBe(0);
  expect(staleConversation.err).toContain("proposal revision");
  expect(readFileSync(join(run.dir, "workflow-state.json"), "utf8")).toBe(beforeStaleConversation);
  run.ok("approve", "--channel", "conversation", "--decision", "change_develop", "--actor", "owner", "--source-text", "同意", "--source-time", new Date().toISOString());
  expect(run.read().changes.at(-1)).toMatchObject({ revision: 2, decision: "change_develop" });
  expect(readdirSync(join(run.dir, "mail"))).toContain("approval-change_approval-old.json.superseded-revision-2");
  expect(() => emailApproval({ ...JSON.parse(readFileSync(mail + ".superseded-revision-2", "utf8")), reply: {
    message_id: "r1", thread_id: "t1", received_at: "2026-09-30T09:00:00Z", from: "owner@example.com", body: "同意" }, gmail_thread_id: "t1",
    gmail_message_id: "s1", claimed_at: "2026-09-30T08:00:00Z", to: "owner@example.com" }, "change_approval", newSubject, "change_develop")).toThrow("different artifact versions");
});

test("a requirement change needs one user decision; approving it goes straight back to implementation with the revised Spec and Plan", () => {
  const run = approvedRun();
  expect(cli(run.dir, "change", "--text", "x", "--actor", "owner", "--channel", "email").err).toContain("--message-id");
  proposeChange(run);
  const approved = run.ok("approve", "--channel", "conversation", "--decision", "change_develop", "--actor", "owner", "--source-text", "同意，直接开发", "--source-time", "2026-09-30T08:00:00Z");
  expect(JSON.parse(approved.out)).toMatchObject({ from: "change_approval", stage: "implement" });
  const state = run.read();
  expect(readFileSync(run.spec, "utf8")).toBe("REQ-1 句号和逗号是切点\n");
  expect(state.artifacts.approval.binds).toEqual({ spec: state.artifacts.spec.sha256, plan: state.artifacts.plan.sha256 });
  expect(state.change_request).toBeUndefined();
  // Implementation carries on against the revised, approved versions.
  run.ok("record", "--artifact", "implementation", "--file", run.file("impl.md", "done"));
  expect(cli(run.dir, "record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "failed-after-change", { exitCode: 1, failedTests: 1 })).err).toContain("has failures");
  run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "passed-after-change"));
  run.ok("transition", "--outcome", "done");
  expect(run.read().stage).toBe("e2e_verify");
});

test("a change approved with a fresh review goes through Spec review again and then into implementation without asking the user again", () => {
  const run = approvedRun();
  proposeChange(run);
  run.ok("approve", "--channel", "conversation", "--decision", "change_rereview", "--actor", "owner", "--source-text", "同意，但先重新审查", "--source-time", "2026-09-30T08:00:00Z");
  let state = run.read();
  expect(state.stage).toBe("spec_review");
  expect(state.artifacts.approval).toBeUndefined();
  expect(readFileSync(run.spec, "utf8")).toBe("REQ-1 句号和逗号是切点\n");
  run.ok("record", "--artifact", "spec_review", "--file", run.file("sr2.md", "pass"), "--reviewer", "r3"); run.ok("transition", "--outcome", "pass");
  simulatedIssue(run.dir, run.file);
  run.ok("record", "--artifact", "plan", "--file", run.plan); run.ok("transition", "--outcome", "done");
  run.ok("record", "--artifact", "plan_review", "--file", run.file("pr2.md", "pass"), "--reviewer", "r4"); run.ok("transition", "--outcome", "pass");
  expect(run.read().stage).toBe("implementation_approval");
  expect(JSON.parse(run.ok("approve-change").out)).toMatchObject({ stage: "implement" });
  state = run.read();
  expect(state.change_preapproved).toBeUndefined();
  expect(JSON.parse(readFileSync(state.artifacts.approval.path, "utf8"))).toMatchObject({ decision: "approved", mode: "change_rereview" });
});

test("keeping the original requirement returns to the interrupted stage with nothing changed", () => {
  const run = approvedRun();
  proposeChange(run);
  const before = run.read().artifacts.spec.sha256;
  run.ok("approve", "--channel", "conversation", "--decision", "change_rejected", "--actor", "owner", "--source-text", "不改了", "--source-time", "2026-09-30T08:00:00Z");
  const state = run.read();
  expect(state.stage).toBe("implement");
  expect(state.artifacts.spec.sha256).toBe(before);
  expect(readFileSync(run.spec, "utf8")).toBe("REQ-1 句号是切点\n");
});

test("an unapproved edit to the accepted Spec is set aside for the change proposal and the accepted text is put back", () => {
  const run = approvedRun();
  writeFileSync(run.spec, "REQ-1 worker 擅自改的\n");
  run.ok("change", "--text", "worker 发现切点要细化", "--actor", "coordinator", "--channel", "coordinator");
  run.ok("apply-change");
  const request = run.read().change_request;
  expect(readFileSync(run.spec, "utf8")).toBe("REQ-1 句号是切点\n");
  expect(readFileSync(join(request.dir, "unapproved-spec.md"), "utf8")).toBe("REQ-1 worker 擅自改的\n");
  expect(readFileSync(request.spec, "utf8")).toBe("REQ-1 句号是切点\n");
});

test("a detail fix to the accepted Spec is amended with its reason and the Run goes on without the user", () => {
  const run = approvedRun();
  expect(cli(run.dir, "amend", "--artifact", "spec", "--reason", "x").err).toContain("has not changed");
  // Changing a REQ or AC line is a requirement change, not a detail fix.
  writeFileSync(run.spec, "REQ-1 句号和逗号是切点\n");
  expect(cli(run.dir, "amend", "--artifact", "spec", "--reason", "x").err).toContain("restore the Spec and use change");
  writeFileSync(run.spec, "REQ-1 句号是切点\n说明：切点后没有文字就不切。\n");
  run.ok("record", "--artifact", "implementation", "--file", run.file("impl.md", "done"));
  run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "amend-unit"));
  run.ok("transition", "--outcome", "done");
  const checking = run.read(); checking.stage = "e2e_verify"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(checking));
  run.ok("record", "--artifact", "e2e_results", "--file", run.file("amend-e2e.md", "fixture acceptance check"));
  // Unrecorded, the edit stops the Run and says which way to go.
  expect(cli(run.dir, "transition", "--outcome", "pass").err).toContain("goes through amend");
  expect(cli(run.dir, "amend", "--artifact", "spec", "--reason", "").code).toBe(1);
  run.ok("amend", "--artifact", "spec", "--reason", "切点后没有文字时的处理写清楚，验收标准不变");
  run.ok("transition", "--outcome", "pass"); // the amended Spec still counts as approved
  const state = run.read();
  expect(state.stage).toBe("code_review");
  expect(state.amendments).toEqual([expect.objectContaining({ artifact: "spec", reason: "切点后没有文字时的处理写清楚，验收标准不变" })]);
  expect(state.history.some((item: any) => item.outcome === "amended")).toBe(true);
}, 300_000); // runs the judging agent as a subprocess

test("change flow edge cases found in review", () => {
  let run = approvedRun();
  let state = run.read();
  // Nothing is approved while a change waits to be written up; a reply used as a change cannot approve.
  state = run.read(); state.stage = "merge_approval"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  mkdirSync(join(run.dir, "mail"), { recursive: true });
  writeFileSync(join(run.dir, "mail", "approval-merge_approval-abc.json"), "{}");
  run.ok("change", "--text", "要改 X", "--actor", "owner", "--channel", "email", "--message-id", "m9");
  expect(run.read().approval_events).toContain("m9");
  expect(cli(run.dir, "approve", "--channel", "conversation", "--decision", "workflow_merge_approved", "--actor", "o", "--source-text", "同意", "--source-time", "2026-09-30T08:00:00Z").err).toContain("a requirement change is waiting");
  run.ok("apply-change");
  expect(readdirSync(join(run.dir, "mail"))).toEqual(["approval-merge_approval-abc.json.superseded-1"]);

  // The drafts are approved as the proposal describes them.
  run = approvedRun();
  proposeChange(run);
  writeFileSync(run.read().change_request.spec, "REQ-1 偷改的\n");
  expect(cli(run.dir, "approve", "--channel", "conversation", "--decision", "change_develop", "--actor", "o", "--source-text", "同意", "--source-time", "2026-09-30T08:00:00Z").err).toContain("changed after the change proposal was written");

  // A rejected change is marked so later workers are not told it was approved.
  run = approvedRun();
  proposeChange(run);
  run.ok("approve", "--channel", "conversation", "--decision", "change_rejected", "--actor", "o", "--source-text", "不改", "--source-time", "2026-09-30T08:00:00Z");
  expect(run.read().changes[0]).toMatchObject({ round: 1, decision: "change_rejected" });

  // A Plan amendment waits for parallel packages; a Spec appended by docs_update is not an unapproved edit.
  run = approvedRun();
  writeFileSync(join(run.dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: "x", packages: { a: { phase: "dispatched" } } }));
  writeFileSync(run.plan, "T1 改\n");
  expect(cli(run.dir, "amend", "--artifact", "plan", "--reason", "x").err).toContain("parallel work packages are still running");
  run = approvedRun();
  writeFileSync(run.spec, "REQ-1 句号是切点\n\n## 最终状态\n已交付\n");
  state = run.read(); state.stage = "docs_review"; state.history.push({ at: new Date().toISOString(), from: "test_acceptance", outcome: "pass", to: "docs_update" });
  state.artifacts.related_docs = { path: run.spec, sha256: sha("REQ-1 句号是切点\n\n## 最终状态\n已交付\n"), recorded_at: "t" };
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  run.ok("change", "--text", "再加一条", "--actor", "owner", "--channel", "conversation");
  run.ok("apply-change");
  expect(readFileSync(run.spec, "utf8")).toContain("最终状态");
  expect(existsSync(join(run.read().change_request.dir, "unapproved-spec.md"))).toBe(false);
}, 300_000);

test("the implementation notes can be recorded again after implementation, when a fix updates them", () => {
  const run = approvedRun();
  const notes = run.file("impl.md", "first version");
  run.ok("record", "--artifact", "implementation", "--file", notes);
  run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "notes-unit"));
  run.ok("transition", "--outcome", "done");
  writeFileSync(notes, "updated during the fix");
  expect(JSON.parse(run.ok("record", "--artifact", "implementation", "--file", notes).out).sha256).toBe(sha("updated during the fix"));
  // Also in review and approval stages, without needing a reviewer and without becoming a review.
  for (const stage of ["test_acceptance", "docs_review", "merge_approval"]) {
    const current = run.read(); current.stage = stage; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(current));
    writeFileSync(notes, `updated in ${stage}`);
    const recorded = run.ok("record", "--artifact", "implementation", "--file", notes);
    expect(JSON.parse(recorded.out)).toMatchObject({ notes_update: true, sha256: sha(`updated in ${stage}`) });
    expect(run.read().reviews.test_acceptance).toBeUndefined();
  }
  expect(cli(run.dir, "record", "--artifact", "implementation", "--file", run.file("elsewhere.md", "x")).err).toContain("own path");
  // Before implementation there are no notes to update.
  const fresh = approvedRun();
  const state = fresh.read(); state.stage = "unit_verify"; writeFileSync(join(fresh.dir, "workflow-state.json"), JSON.stringify(state));
  expect(cli(fresh.dir, "record", "--artifact", "implementation", "--file", fresh.file("x.md", "x")).err).toContain("does not produce implementation");
});

test("a reply to the coordinator's question asked during merge approval counts when it picks an approval option", () => {
  const { dir } = fixture(); cli(dir, "init", "--request", "approval");
  const statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8")); state.stage = "merge_approval";
  const prPath = join(dir, "pr.json"), pr = { url: "https://github.com/example/repo/pull/61", head_commit: "88f3f2a" };
  writeFileSync(prPath, JSON.stringify(pr));
  const prSha = sha(readFileSync(prPath, "utf8"));
  state.artifacts.pr = { path: prPath, sha256: prSha };
  writeFileSync(statePath, JSON.stringify(state));
  const mailDir = join(dir, "mail"), request = join(mailDir, "coordinator_question-q1.json");
  mkdirSync(mailDir);
  const write = (bound: object | undefined) => writeFileSync(request, JSON.stringify({ kind: "coordinator_question", run_id: state.run_id, stage: "merge_approval",
    ...(bound ? { approval_stage: "merge_approval", approval_subject: bound } : {}), to: "owner@example.com",
    subject: { question_id: "q1", question_sha256: "x" }, status: "sent", gmail_message_id: "sent-1", gmail_thread_id: "thread-1", claimed_at: "2026-10-01T02:40:00.000Z",
    reply: { message_id: "reply-d", thread_id: "thread-1", received_at: "2026-10-01T02:51:45.000Z", from: "owner@example.com", body: "D" } }));
  // A question not asked during this approval cannot approve.
  write(undefined);
  expect(cli(dir, "approve", "--mail-request", request, "--decision", "workflow_merge_approved").err).toContain("not a sent approval");
  // Bound to an older PR version: refused.
  write({ pr: "old", pr_url: pr.url, head_commit: pr.head_commit });
  expect(cli(dir, "approve", "--mail-request", request, "--decision", "workflow_merge_approved").err).toContain("different artifact versions");
  write({ pr: prSha, pr_url: pr.url, head_commit: pr.head_commit });
  const result = cli(dir, "approve", "--mail-request", request, "--decision", "workflow_merge_approved");
  expect(result.code, result.err).toBe(0);
  const after = JSON.parse(readFileSync(statePath, "utf8"));
  expect(after.stage).toBe("merge");
  expect(JSON.parse(readFileSync(after.artifacts.merge_approval.path, "utf8"))).toMatchObject({ decision: "workflow_merge_approved", channel: "email", source_text: "D", message_id: "reply-d" });
});

test("back only goes to an earlier stage, and never across the user's implementation approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflowctl-back-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const set = (patch: object) => writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), ...patch }));
  const back = (to: string) => Bun.spawnSync([process.execPath, ctl, "back", "--run-dir", dir, "--to", to, "--reason", "why"]);
  set({ stage: "test_acceptance", artifacts: { approval: { path: statePath, sha256: "x" } } });
  expect(back("docs_update").stderr.toString()).toContain("back goes to an earlier stage");
  expect(back("spec").stderr.toString()).toContain("record a requirement change");
  expect(back("unit_verify").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ stage: "implement" });
  expect(JSON.parse(readFileSync(statePath, "utf8")).history.at(-1)).toMatchObject({ from: "test_acceptance", outcome: "sent_back", to: "implement", details: { reason: "why" } });
  // A change round still before implementation may go back to its Plan, approval or not.
  set({ stage: "plan_review" });
  expect(back("plan").exitCode).toBe(0);
  // The merge stage goes back too; the merge approval then has to be given again.
  set({ stage: "merge", artifacts: { approval: { path: statePath, sha256: "x" }, merge_approval: { path: statePath, sha256: "y" } } });
  expect(back("implement").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).artifacts.merge_approval).toBeUndefined();
  // The Issue stage after the Spec review can send the Run back to the Spec.
  set({ stage: "issue", artifacts: {} });
  expect(back("spec").exitCode).toBe(0);
  set({ stage: "complete" });
  expect(back("implement").stderr.toString()).toContain("cannot be sent back");
});

test("a blocked Run is a pause: back or redo goes on from the stage that blocked it", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflowctl-blocked-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const read = () => JSON.parse(readFileSync(statePath, "utf8"));
  const set = (patch: object) => writeFileSync(statePath, JSON.stringify({ ...read(), ...patch }));
  const back = (to: string) => Bun.spawnSync([process.execPath, ctl, "back", "--run-dir", dir, "--to", to, "--reason", "fixed the environment"]);
  const blockedAt = (from: string, outcome: string) => ({ stage: "blocked", history: [...read().history, { at: "2026-10-01T00:00:00Z", from, outcome, to: "blocked" }] });
  // A blocked old TR Run resumes QA after approval; it cannot go back across the approval.
  set({ ...blockedAt("test_acceptance", "external_block"), artifacts: { approval: { path: statePath, sha256: "x" } } });
  expect(back("spec").stderr.toString()).toContain("record a requirement change");
  expect(back("test_acceptance").exitCode).toBe(0);
  expect(read()).toMatchObject({ stage: "e2e_verify" });
  expect(read().history.at(-1)).toMatchObject({ from: "blocked", outcome: "sent_back", to: "e2e_verify", details: { reason: "fixed the environment", blocked_at: "test_acceptance" } });
  set(blockedAt("test_acceptance", "external_block"));
  expect(back("unit_verify").exitCode).toBe(0);
  // Blocked at the Spec review, before approval: back to the Spec, or the review again; never forward.
  set({ ...blockedAt("spec_review", "blocked"), artifacts: {} });
  expect(back("plan").stderr.toString()).toContain("back goes to an earlier stage");
  expect(back("spec").exitCode).toBe(0);
  expect(read().stage).toBe("spec");
  // The stage that blocked may run again.
  set(blockedAt("spec_review", "blocked"));
  expect(back("spec_review").exitCode).toBe(0);
});

test("the user asking for changes at merge approval is recorded as a requirement change, not a dead end", () => {
  const run = approvedRun();
  const pr = run.file("pr.json", JSON.stringify({ url: "https://github.com/example/repo/pull/3", head_commit: "abcdef1" }));
  const state = run.read();
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify({ ...state, stage: "merge_approval", artifacts: { ...state.artifacts, pr: { path: pr, sha256: sha(readFileSync(pr, "utf8")) } } }));
  const asked = approveBy(run.dir, "changes_requested", "按钮改成红色再合");
  expect(asked.code, asked.err).toBe(0);
  let after = run.read();
  expect(after.stage).toBe("merge_approval");
  expect(after.artifacts.merge_approval).toBeUndefined();
  expect(after.changes).toEqual([expect.objectContaining({ text: "按钮改成红色再合", actor: "SIMULATED owner", channel: "conversation", requested_stage: "merge_approval" })]);
  // The same words cannot be used again as an approval.
  expect(approveBy(run.dir, "workflow_merge_approved", "按钮改成红色再合").err).toContain("requirement change is waiting");
  // The existing change flow takes it from here: written up, graded, confirmed once; "keep" returns to merge approval.
  expect(JSON.parse(run.ok("apply-change").out)).toMatchObject({ from: "merge_approval", stage: "change_proposal" });
});


test("a clarification question needs a question and two labeled options; impacts are optional", () => {
  const { dir, file } = fixture();
  expect(cli(dir, "init", "--request", "ambiguous").code).toBe(0);
  expect(cli(dir, "record", "--artifact", "spec", "--file", file("spec.md", "spec")).code).toBe(0);
  expect(cli(dir, "transition", "--outcome", "needs_user", "--question-file", file("q1.json", JSON.stringify({ question: "x?", options: [{ label: "a" }] }))).err).toContain("at least two labeled options");
  expect(cli(dir, "transition", "--outcome", "needs_user", "--question-file", file("q2.json", JSON.stringify({ question: "保留 0 天？", options: [{ label: "允许" }, { label: "不允许", impact: "只接受正整数" }] }))).code).toBe(0);
});

test("amend ignores change-log rows and asks the judging agent whether a reworded REQ or AC changed its meaning", () => {
  const judged = (answer: unknown | undefined, ...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, script, args[0], "--run-dir", run.dir, ...args.slice(1)], { cwd: import.meta.dir,
      env: { ...process.env, ...(answer === undefined ? { ORCA_WORKFLOW_JUDGE_BIN: "/bin/false" } : { ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify(answer) }) } });
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  const run = approvedRun();
  // A change-log row naming REQ-1 is not a requirement line; no judge is asked (it would fail).
  writeFileSync(run.spec, "REQ-1 句号是切点\n\n## 变更记录\n\n| v2 | 写清切点 | 澄清 | REQ-1 |\n");
  expect(judged(undefined, "amend", "--artifact", "spec", "--reason", "补变更记录").code).toBe(0);
  // A reworded REQ line: the judge says whether the meaning changed.
  writeFileSync(run.spec, "REQ-1 句号（。）是切点\n\n## 变更记录\n\n| v2 | 写清切点 | 澄清 | REQ-1 |\n");
  expect(judged({ meaning_changed: true, reason: "adds a cut point" }, "amend", "--artifact", "spec", "--reason", "x").err).toContain("adds a cut point");
  expect(judged({ unclear: true }, "amend", "--artifact", "spec", "--reason", "x").err).toContain("restore the Spec and use change");
  // A requirement written outside the change-log table, even under a heading that looks like one, still counts (no judge: refused).
  writeFileSync(run.spec, "REQ-1 句号是切点\n\n## Changelog notes\n\nREQ-2 新增导出\n");
  expect(judged(undefined, "amend", "--artifact", "spec", "--reason", "x").code).not.toBe(0);
  writeFileSync(run.spec, "REQ-1 句号是切点\n\n## 变更记录\n\n- REQ-2 新增导出\n");
  expect(judged(undefined, "amend", "--artifact", "spec", "--reason", "x").code).not.toBe(0);
  writeFileSync(run.spec, "REQ-1 句号（。）是切点\n\n## 变更记录\n\n| v2 | 写清切点 | 澄清 | REQ-1 |\n");
  const ok = judged({ meaning_changed: false, reason: "same rule, clearer wording" }, "amend", "--artifact", "spec", "--reason", "写清句号");
  expect(ok.code, ok.err).toBe(0);
  expect(run.read().amendments.at(-1)).toMatchObject({ artifact: "spec", judged: "same rule, clearer wording" });
});

test("the user can cancel a Run at any stage, including a blocked one, and only once", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflowctl-cancel-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "r"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json");
  const read = () => JSON.parse(readFileSync(statePath, "utf8"));
  writeFileSync(statePath, JSON.stringify({ ...read(), stage: "blocked", history: [{ at: "2026-10-01T00:00:00Z", from: "spec_review", outcome: "blocked", to: "blocked" }] }));
  const cancel = (...extra: string[]) => Bun.spawnSync([process.execPath, ctl, "cancel", "--run-dir", dir, ...extra]);
  expect(cancel("--reason", "Issue 已关闭").exitCode).not.toBe(0); // who asked is required
  expect(cancel("--reason", "Issue 已关闭，用户说不做了", "--actor", "owner").exitCode).toBe(0);
  expect(read()).toMatchObject({ stage: "cancelled" });
  expect(read().history.at(-1)).toMatchObject({ from: "blocked", outcome: "cancelled", to: "cancelled", details: { reason: "Issue 已关闭，用户说不做了", actor: "owner" } });
  expect(cancel("--reason", "again", "--actor", "owner").stderr.toString()).toContain("already cancelled");
});

test("a small change in the user's own words is approved by those words, an added acceptance item included; one from the coordinator is not", () => {
  const run = approvedRun();
  proposeChange(run);
  // Never on the coordinator's say-so: only after the runner had it read as small.
  expect(cli(run.dir, "approve-small-change", "--reason", "small").err).toContain("no reading of this change as small");
  writeFileSync(join(run.dir, "small-change-1.json"), JSON.stringify({ small: false }));
  expect(cli(run.dir, "approve-small-change", "--reason", "small").err).toContain("was not read as small");
  writeFileSync(join(run.dir, "small-change-1.json"), JSON.stringify({ small: true }));
  const small = JSON.parse(run.ok("approve-small-change", "--reason", "a detail of the cut rule").out);
  expect(small).toMatchObject({ from: "change_approval", stage: "implement", small: true });
  const state = run.read();
  expect(readFileSync(run.spec, "utf8")).toBe("REQ-1 句号和逗号是切点\n");
  expect(JSON.parse(readFileSync(state.artifacts.change_approval.path, "utf8"))).toMatchObject({ mode: "small_user_change", source_text: "逗号也算切点", actor: "owner" });
  expect(state.history.at(-1).details).toEqual({ small_user_change: "a detail of the cut rule" });

  // Adding an acceptance item does not by itself make a change large: the outside reading decides.
  const added = approvedRun();
  proposeChange(added, "REQ-1 句号和逗号是切点\nAC-2 逗号也切\n");
  writeFileSync(join(added.dir, "small-change-1.json"), JSON.stringify({ small: true }));
  expect(JSON.parse(added.ok("approve-small-change", "--reason", "a detail with its check").out)).toMatchObject({ stage: "implement", small: true });

  // The session that started the Run stands in for the user: its words approve a small change the same way.
  const initiated = approvedRun();
  const withInitiator = initiated.read();
  withInitiator.initiator = { kind: "session", session: "orca_session_id:seagrass", name: "seagrass-03", recorded_at: "2026-11-15T00:00:00Z" };
  writeFileSync(join(initiated.dir, "workflow-state.json"), JSON.stringify(withInitiator));
  initiated.ok("change", "--text", "逗号也算切点", "--channel", "initiator", "--initiator-session", "orca_session_id:seagrass");
  initiated.ok("apply-change");
  writeFileSync(initiated.read().change_request.spec, "REQ-1 句号和逗号是切点\n");
  initiated.ok("record", "--artifact", "change_proposal", "--file", initiated.file("p3.md", "## 给用户的摘要\n逗号也切\n")); initiated.ok("transition", "--outcome", "done");
  writeFileSync(join(initiated.dir, "small-change-1.json"), JSON.stringify({ small: true }));
  expect(JSON.parse(initiated.ok("approve-small-change", "--reason", "a detail").out)).toMatchObject({ stage: "implement", small: true });
  expect(JSON.parse(readFileSync(initiated.read().artifacts.change_approval.path, "utf8"))).toMatchObject({ channel: "initiator", actor: "seagrass-03", initiator_session: "orca_session_id:seagrass" });

  const coordinator = approvedRun();
  coordinator.ok("change", "--text", "worker 发现要改", "--actor", "coordinator", "--channel", "coordinator");
  coordinator.ok("apply-change");
  coordinator.ok("record", "--artifact", "change_proposal", "--file", coordinator.file("p2.md", "x")); coordinator.ok("transition", "--outcome", "done");
  writeFileSync(join(coordinator.dir, "small-change-1.json"), JSON.stringify({ small: true }));
  expect(cli(coordinator.dir, "approve-small-change", "--reason", "x").err).toContain("initiator's own words");
}, 300_000);

test("documents a round leaves alone are carried as reviewed, only while they and their review are the recorded versions", () => {
  const run = approvedRun();
  const state = run.read();
  const docs: Record<string, string> = {};
  for (const name of ["functional_spec", "project_design", "related_docs", "changelog"]) {
    const path = run.file(`${name}.md`, name);
    docs[name] = path;
    state.artifacts[name] = { path, sha256: sha(name), recorded_at: "t" };
  }
  const review = run.file("dr.md", "pass");
  state.reviews.docs_review = [{ path: review, sha256: sha("pass"), reviewer: "r", binds: { functional_spec: sha("functional_spec") } }];
  state.stage = "docs_update";
  delete state.repo_path;
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  expect(cli(run.dir, "carry-docs", "--reason", "x").err).toContain("skip needs a bound project directory");
  state.repo_path = run.repo; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  authorizeTestSkip(run.dir, "docs_review");
  expect(cli(run.dir, "carry-docs", "--reason", "x").err).toContain("no reading of this round's reach");
  writeFileSync(join(run.dir, "scope.json"), JSON.stringify({ docs: false }));
  // The latest docs review asked for a revision: its records stay, but there is nothing passed to carry.
  state.history.push({ at: "t", from: "docs_review", outcome: "revise", to: "docs_update" });
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  expect(cli(run.dir, "carry-docs", "--reason", "x").err).toContain("the latest docs review did not pass");
  state.history.push({ at: "t", from: "docs_review", outcome: "pass", to: "create_pr" });
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(docs.functional_spec, "edited");
  expect(cli(run.dir, "carry-docs", "--reason", "x").err).toContain("functional_spec changed");
  writeFileSync(docs.functional_spec, "functional_spec");
  expect(JSON.parse(run.ok("carry-docs", "--reason", "the fix touches no documented behaviour").out)).toMatchObject({ outcome: "carried", stage: "create_pr" });
  expect(run.read().history.at(-1)).toMatchObject({ from: "docs_update", outcome: "carried", details: { reason: "the fix touches no documented behaviour" } });
});

test("the runner goes ahead with a small change on the user's words and records its reach; a large one waits for the user", () => {
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const go = (run: ReturnType<typeof approvedRun>, answer: object) => {
    const origin = join(run.dir, "origin.git");
    for (const args of [["init", "--bare", "-q", origin], ["-C", run.repo, "remote", "add", "origin", origin],
      ["-C", run.repo, "push", "-q", "origin", "HEAD:main"], ["-C", run.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) {
      const git = Bun.spawnSync(["git", ...args]); expect(git.exitCode, git.stderr.toString()).toBe(0);
    }
    writeFileSync(join(run.dir, "runner.json"), JSON.stringify({ run_dir: run.dir, orca_run: "run_test", coordinator: "term_c", worktree: run.repo, poll_seconds: 1, resident: false }));
    const r = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", run.dir], { timeout: 300_000,
      env: { ...process.env, ORCA_ADE_BIN: "/bin/false", HOME: run.dir, ORCA_WORKFLOW_JUDGE_ANSWER: JSON.stringify(answer) } });
    return r.stdout.toString() + r.stderr.toString();
  };
  const run = approvedRun();
  proposeChange(run);
  const out = go(run, { small: true, acs: ["AC-1"], modules: ["cut"], docs: true, reason: "a detail of the cut rule" });
  expect(out).toContain('"event":"small_change_read","round":1,"small":true');
  expect(run.read().history.some((entry: any) => entry.details?.small_user_change)).toBe(true);
  expect(run.read().stage).toBe("implement");
  // An empty affected-AC set does not overrule the Agent's narrowed scope.
  expect(JSON.parse(readFileSync(join(run.dir, "scope.json"), "utf8"))).toMatchObject({ acs: [], modules: ["cut"], docs: true });
  expect(out).not.toContain('"event":"scope_whole_round"');
  expect(out).toContain('"event":"main_sync","result":"up_to_date"');

  const large = approvedRun();
  proposeChange(large);
  const waits = go(large, { small: false, reason: "new behaviour" });
  expect(waits).toContain('"small":false');
  expect(waits).toContain('"event":"approval_pending","stage":"change_approval"');
}, 300_000);

test("a bug closes through owner verification, real-environment check, review and acceptance", () => {
  const run = approvedRun();
  const setStage = (stage: string) => { const state = run.read(); state.stage = stage; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state)); };
  const go = (outcome: string) => JSON.parse(run.ok("transition", "--outcome", outcome).out).stage;
  const unit = (name: string) => run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, name));
  setStage("e2e_verify");
  run.ok("record", "--artifact", "e2e_results", "--file", run.file("e2e.md", "AC-1 failed"));
  expect(go("fail")).toBe("test_fix");
  expect(run.read()).toMatchObject({ route: "test_loop", recheck: { trigger: "e2e_verify.fail", stages: ["e2e_verify"], then: { after: "e2e_verify" } } });
  expect(run.read().history.at(-1).details).toEqual({ trigger: "e2e_verify.fail" });
  unit("fixed-unit");
  expect(go("substantive_logic_change")).toBe("e2e_verify");
  // An unavailable real environment has not passed; the loop pauses and resumes at the check.
  run.ok("record", "--artifact", "e2e_results", "--file", run.file("e2e-u.md", "device unavailable"));
  expect(go("unavailable")).toBe("blocked");
  expect(run.read().recheck.trigger).toBe("e2e_verify.fail");
  run.ok("back", "--to", "e2e_verify", "--reason", "device back");
  expect(run.read()).toMatchObject({ stage: "e2e_verify", route: "test_loop", recheck: { trigger: "e2e_verify.fail" } });
  run.ok("record", "--artifact", "e2e_results", "--file", run.file("e2e2.md", "all pass"));
  expect(go("pass")).toBe("code_review");
  expect(run.read().recheck).toBeUndefined();
  run.ok("record", "--artifact", "code_review", "--file", run.file("cr.json", JSON.stringify({ blocking_count: 1 })));
  expect(go("high_severity")).toBe("review_fix");
  unit("review-fixed-unit");
  expect(go("done")).toBe("code_review");
  run.ok("change", "--text", "再加一条", "--actor", "owner", "--channel", "conversation");
  run.ok("apply-change");
  expect(run.read().route).toBeUndefined();
});

test("checks refuse an outcome they do not hand in, and a rework by trigger only where the stage names it", () => {
  const run = approvedRun();
  const at = (stage: string) => { const state = run.read(); state.stage = stage; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state)); };
  at("implement");
  run.ok("record", "--artifact", "implementation", "--file", run.file("impl.md", "fixture"));
  run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "invalid-outcome-unit"));
  expect(cli(run.dir, "transition", "--outcome", "pass").err).toContain("outcome pass is invalid for implement");
  at("code_review");
  expect(cli(run.dir, "transition", "--outcome", "done").err).toContain("outcome done is invalid for code_review");
  // The user's bug goes through bug and apply-bug, which know when it may happen; not by trigger.
  at("implementation_approval");
  expect(cli(run.dir, "trigger", "--event", "bug_reported", "--reason", "x").err).toContain("has no rework for bug_reported");
  at("complete");
  expect(cli(run.dir, "trigger", "--event", "ci_failed", "--reason", "x").err).toContain("the Run is complete");
  at("merge");
  expect(JSON.parse(run.ok("trigger", "--event", "ci_failed", "--reason", "lint failed").out)).toMatchObject({ stage: "test_fix", trigger: "ci_failed" });
});

test("Runs started before the flow keep their test loop: the old marks read as the route and the checks still to run", () => {
  const run = approvedRun();
  const state = run.read(); state.stage = "test_fix"; state.test_loop = true; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "old-loop-unit"));
  expect(JSON.parse(run.ok("transition", "--outcome", "substantive_logic_change").out).stage).toBe("e2e_verify");
  expect(run.read()).toMatchObject({ route: "test_loop", recheck: { stages: ["e2e_verify"] } });
  expect(run.read().test_loop).toBeUndefined();
  const later = run.read(); later.stage = "review_fix"; delete later.route; delete later.recheck; later.review_after_tests = true;
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(later));
  run.ok("record", "--artifact", "unit_results", "--file", fixtureUnitResults(run.dir, run.file, "old-review-unit"));
  // The review after the loop, then acceptance: not the real environment again.
  expect(JSON.parse(run.ok("transition", "--outcome", "done").out).stage).toBe("code_review");
});

test("retired TR recovery can record verified worker tests before its original task settles", () => {
  const { dir, file } = fixture(), repo = gitRepo(dir);
  expect(cli(dir, "init", "--request", "legacy recovery", "--repo", repo).code).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "tr_recovery";
  writeFileSync(statePath, JSON.stringify(state));
  const result = cli(dir, "record", "--artifact", "unit_results", "--file", fixtureUnitResults(dir, file, "legacy-recovery-unit"));
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).artifacts.unit_results).toBeDefined();
});

test("a bug the user reports before merging goes back into the test loop, not through a requirement change", () => {
  const run = approvedRun();
  const state = run.read(); state.stage = "merge_approval";
  const pr = JSON.stringify({ url: "https://example.test/o/r/pull/1", head_commit: "0123456789abcdef" });
  state.artifacts.pr = { path: run.file("pr.json", pr), sha256: sha(pr), recorded_at: "t" };
  writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(state));
  const fix = approveBy(run.dir, "fix_requested", "首页打字时没出卡，要修");
  expect(fix.code, fix.err).toBe(0);
  expect(JSON.parse(fix.out)).toMatchObject({ decision: "fix_requested", stage: "merge_approval", bug_recorded: 1 });
  expect(run.read().changes ?? []).toEqual([]);
  // While the bug waits, the merge cannot be approved past it, nor a requirement change recorded in its place.
  expect(approveBy(run.dir, "changes_requested", "顺便改个需求", "2026-09-27T12:04:00.000Z").err).toContain("a bug is waiting");
  expect(approveBy(run.dir, "workflow_merge_approved", "同意合入", "2026-09-27T12:05:00.000Z").err).toContain("a bug is waiting");
  expect(JSON.parse(run.ok("apply-bug").out)).toMatchObject({ from: "merge_approval", stage: "test_fix" });
  expect(run.read()).toMatchObject({ route: "test_loop", recheck: { trigger: "bug_reported", stages: ["e2e_verify"], then: { after: "e2e_verify" } } });
  // The coordinator records a bug the user reports in testing the same way.
  const again = run.read(); again.stage = "e2e_verify"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(again));
  run.ok("bug", "--text", "设置页点连接没反应", "--actor", "owner", "--channel", "conversation");
  expect(JSON.parse(run.ok("apply-bug").out)).toMatchObject({ from: "e2e_verify", stage: "test_fix" });
  // A requirement the user asks, in testing, to land directly goes the same way, marked as a change; only in their own words.
  const landing = run.read(); landing.stage = "e2e_verify"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(landing));
  expect(cli(run.dir, "bug", "--kind", "change", "--text", "x", "--actor", "owner", "--channel", "coordinator").err).toContain("the user's or the initiator's own words");
  run.ok("bug", "--kind", "change", "--text", "用法里再加一行示例", "--actor", "owner", "--channel", "conversation");
  expect(run.read().bugs.at(-1)).toMatchObject({ kind: "change", text: "用法里再加一行示例" });
  // A bug and a change to land waiting together go one event at a time, each its own event's way.
  run.ok("bug", "--text", "还有个 bug", "--actor", "owner", "--channel", "conversation");
  expect(JSON.parse(run.ok("apply-bug").out)).toMatchObject({ from: "e2e_verify", stage: "test_fix", outcome: "change_landed", bugs: 1 });
  expect(run.read().bugs.filter((bug: any) => !bug.applied_at).map((bug: any) => bug.text)).toEqual(["还有个 bug"]);
  expect(JSON.parse(run.ok("apply-bug").out)).toMatchObject({ outcome: "bug_reported", bugs: 1 });
  // Where each may be raised and where it goes is workflow.yaml's events.
  // A change to land is taken from implementation onward: before it, not at all; while the Plan's code is being
  // written, recorded and applied only once that code is in (at the unit tests), still in the standard order.
  const early2 = run.read(); early2.stage = "implementation_approval"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(early2));
  expect(cli(run.dir, "bug", "--kind", "change", "--text", "x", "--actor", "owner", "--channel", "conversation").err).toContain("events.change_landed.accepted_at, waits_at");
  const writing = run.read(); writing.stage = "implement"; delete writing.route; delete writing.route_until; delete writing.recheck; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(writing));
  run.ok("bug", "--kind", "change", "--text", "再加个 --upper", "--actor", "owner", "--channel", "conversation");
  expect(cli(run.dir, "apply-bug").err).toContain("cannot apply a change to land at implement");
  const tested = run.read(); tested.stage = "unit_verify"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(tested));
  expect(cli(run.dir, "apply-bug").err).toContain("cannot apply a change to land at unit_verify");
  tested.stage = "e2e_verify"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(tested));
  expect(JSON.parse(run.ok("apply-bug").out)).toMatchObject({ from: "e2e_verify", outcome: "change_landed", stage: "test_fix" });
  expect(run.read()).toMatchObject({ route: "test_loop", route_until: "docs_update", recheck: { stages: ["e2e_verify"], then: { after: "e2e_verify" } } });
  // Before the real-environment check, code is still being written and reviewed: no bug to take.
  const early = run.read(); early.stage = "implement"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(early));
  expect(cli(run.dir, "bug", "--text", "x", "--actor", "owner", "--channel", "conversation").err).toContain("bugs are not taken at implement (workflow.yaml: events.bug_reported.accepted_at, waits_at)");
});

test("a Spec with the docs stage's status section appended still passes every gate that checks the accepted Spec", () => {
  const run = approvedRun();
  const at = (r: ReturnType<typeof approvedRun>, stage: string, docsReached: boolean) => { const state = r.read(); state.stage = stage;
    if (docsReached) state.history.push({ at: new Date().toISOString(), from: "test_acceptance", outcome: "pass", to: "docs_update" });
    writeFileSync(join(r.dir, "workflow-state.json"), JSON.stringify(state)); };
  writeFileSync(run.spec, readFileSync(run.spec, "utf8") + "\n## 最终状态\n\n已交付；实现中补记：用法里加了示例。\n");
  // Before the docs stage, a section added to the Spec is an edit of what was approved.
  at(run, "e2e_verify", false);
  run.ok("record", "--artifact", "e2e_results", "--file", run.file("e2e.md", "pass"));
  expect(cli(run.dir, "transition", "--outcome", "pass").err).toContain("artifact spec changed");
  // Once the docs stage has run (a bug back into the test loop afterwards), every gate takes it.
  at(run, "e2e_verify", true);
  expect(JSON.parse(run.ok("transition", "--outcome", "pass").out).stage).toBe("code_review");
  // It is not an amendment.
  expect(cli(run.dir, "amend", "--artifact", "spec", "--reason", "x").err).toContain("not an amendment");
  // A change starts from the accepted text, without the status section of the round it changes.
  run.ok("change", "--text", "再改一处", "--actor", "owner", "--channel", "conversation");
  run.ok("apply-change");
  expect(readFileSync(run.read().change_request.spec, "utf8")).toBe("REQ-1 句号是切点\n");
  // A Run from before accepted copies were kept: the accepted text is found by its digest and kept from then on.
  const old = approvedRun();
  for (const name of readdirSync(join(old.dir, "accepted"))) require("node:fs").rmSync(join(old.dir, "accepted", name));
  writeFileSync(old.spec, readFileSync(old.spec, "utf8") + "\n## 最终状态\n已交付\n");
  at(old, "e2e_verify", true);
  old.ok("change", "--text", "老 Run 的变更", "--actor", "owner", "--channel", "conversation");
  old.ok("apply-change");
  expect(readFileSync(old.read().change_request.spec, "utf8")).toBe("REQ-1 句号是切点\n");
  // After a requirement change the new Spec has its own round: a status section appended before its docs stage is an edit.
  writeFileSync(run.read().change_request.spec, "REQ-1 句号是切点\nREQ-2 再改一处\n");
  run.ok("record", "--artifact", "change_proposal", "--file", run.file("cp.md", "## 给用户的摘要\n再改一处\n")); run.ok("transition", "--outcome", "done");
  expect(approveBy(run.dir, "change_develop", "按变更开发", "2026-10-06T09:00:00.000Z").code).toBe(0);
  writeFileSync(run.spec, readFileSync(run.spec, "utf8") + "\n## 最终状态\n已交付\n");
  const redo = run.read(); redo.stage = "e2e_verify"; writeFileSync(join(run.dir, "workflow-state.json"), JSON.stringify(redo));
  run.ok("record", "--artifact", "e2e_results", "--file", run.file("e2e2.md", "pass"));
  expect(cli(run.dir, "transition", "--outcome", "pass").err).toContain("artifact spec changed");
  // An edit of the accepted text itself still stops the gate.
  const edited = approvedRun();
  writeFileSync(edited.spec, "REQ-1 句号和问号是切点\n\n## 最终状态\n已交付\n");
  at(edited, "e2e_verify", true);
  edited.ok("record", "--artifact", "e2e_results", "--file", edited.file("e2e.md", "pass"));
  expect(cli(edited.dir, "transition", "--outcome", "pass").err).toContain("artifact spec changed");
});


for (const missingInput of [false, true]) {
  test(`change approval skip preflight preserves files and ${missingInput ? "rejects missing inputs before writes" : "commits only after validation"}`, () => {
    const { dir, file } = fixture();
    const workflow = file("skip-preview-workflow.yaml", readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8")
      .replace("  implement:\n    type: dispatch_dag\n    input: plan", `  implement:\n    type: dispatch_dag\n    input: ${missingInput ? "[plan, unit_results]" : "plan"}`));
    expect(cli(dir, "init", "--request", "用户接受跳过变更审批", "--workflow", workflow).code).toBe(0);
    const path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
    state.stage = "change_approval";
    const spec = file("accepted-spec.md", "old spec"), plan = file("accepted-plan.md", "old plan");
    state.artifacts.spec = { path: spec, sha256: sha("old spec") };
    state.artifacts.plan = { path: plan, sha256: sha("old plan") };
    state.change_request = { round: 1, from: "e2e_verify", dir, spec: file("draft-spec.md", "new spec"), plan: file("draft-plan.md", "new plan") };
    writeFileSync(path, JSON.stringify(state));
    const parallel = file("parallel-implementation.json", "{\"packages\":{}}");
    authorizeTestSkip(dir, "change_approval");
    const before = readFileSync(path, "utf8"), priorFiles = readdirSync(dir).sort();
    const checked = cli(dir, "skip-stage", "--stage", "change_approval", "--reason", "用户明确省略审批", "--check-only");
    expect(checked.code, checked.err).toBe(missingInput ? 1 : 0);
    if (missingInput) expect(checked.err).toContain("missing artifact unit_results");
    else expect(JSON.parse(checked.out)).toMatchObject({ outcome: "validated", stage: "implement" });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readFileSync(spec, "utf8")).toBe("old spec");
    expect(readFileSync(plan, "utf8")).toBe("old plan");
    expect(readFileSync(parallel, "utf8")).toBe("{\"packages\":{}}");
    expect(readdirSync(dir).sort()).toEqual(priorFiles);
    const applied = cli(dir, "skip-stage", "--stage", "change_approval", "--reason", "用户明确省略审批");
    expect(applied.code, applied.err).toBe(missingInput ? 1 : 0);
    if (missingInput) {
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(readFileSync(spec, "utf8")).toBe("old spec");
      expect(readFileSync(plan, "utf8")).toBe("old plan");
      expect(existsSync(parallel)).toBe(true);
      expect(listSkipResults(dir)).toEqual([]);
    } else {
      const after = JSON.parse(readFileSync(path, "utf8"));
      expect(after.stage).toBe("implement");
      expect(after.artifacts.spec.sha256).toBe(sha("new spec"));
      expect(after.artifacts.plan.sha256).toBe(sha("new plan"));
      expect(readFileSync(spec, "utf8")).toBe("new spec");
      expect(readFileSync(plan, "utf8")).toBe("new plan");
      expect(existsSync(parallel)).toBe(false);
      expect(existsSync(join(dir, "parallel-implementation.superseded-1.json"))).toBe(true);
      const accepted = readdirSync(join(dir, "accepted"));
      expect(accepted).toHaveLength(2);
      expect(accepted.map(name => readFileSync(join(dir, "accepted", name), "utf8")).sort()).toEqual(["new plan", "new spec"]);
    }
    expect(existsSync(join(dir, "change-application.json"))).toBe(false);
  });
}

test("the user's merge pre-authorization is recorded after implementation approval, approves each commit once, and can be revoked", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflowctl-preauthorize-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, ctl, ...args, "--run-dir", dir]);
  expect(run("init", "--request", "request").exitCode).toBe(0);
  const words = ["--channel", "conversation", "--actor", "用户", "--source-text", "CI 过了就直接合", "--source-time", "2026-10-18T10:00:00Z"];
  const early = run("preauthorize-merge", ...words);
  expect(early.exitCode).toBe(1);
  expect(early.stderr.toString()).toContain("after implementation is approved");
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  const prPath = join(dir, "pr.json"), approval = join(dir, "approval.json");
  writeFileSync(approval, "{}");
  const pr = (head: string) => { writeFileSync(prPath, JSON.stringify({ url: "https://github.com/example/repo/pull/12", head_commit: head }));
    return { path: prPath, sha256: createHash("sha256").update(readFileSync(prPath)).digest("hex") }; };
  writeFileSync(statePath, JSON.stringify({ ...state, stage: "create_pr", artifacts: { ...state.artifacts, approval: { path: approval, sha256: createHash("sha256").update("{}").digest("hex") } } }));
  expect(run("preauthorize-merge", ...words).exitCode).toBe(0);
  const atMerge = (head: string) => { const now = JSON.parse(readFileSync(statePath, "utf8")); writeFileSync(statePath, JSON.stringify({ ...now, stage: "merge_approval", artifacts: { ...now.artifacts, pr: pr(head) } })); };
  atMerge("1".repeat(40));
  const first = run("approve", "--decision", "workflow_merge_approved", "--preauthorized");
  expect(first.exitCode, first.stderr.toString()).toBe(0);
  // The same words for the same commit again: refused; for the repaired commit: approved.
  atMerge("1".repeat(40));
  expect(run("approve", "--decision", "workflow_merge_approved", "--preauthorized").stderr.toString()).toContain("already used");
  atMerge("2".repeat(40));
  expect(run("approve", "--decision", "workflow_merge_approved", "--preauthorized").exitCode).toBe(0);
  // Only the merge, and only while it stands.
  atMerge("3".repeat(40));
  expect(run("approve", "--decision", "fix_requested", "--preauthorized").stderr.toString()).toContain("approves the merge only");
  atMerge("4".repeat(40));
  // Revoked after a merge was approved on those words but before it was done: back to waiting for the user.
  expect(run("approve", "--decision", "workflow_merge_approved", "--preauthorized").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("merge");
  expect(run("preauthorize-merge", "--revoke", "--reason", "用户说先别合").exitCode).toBe(0);
  const revoked = JSON.parse(readFileSync(statePath, "utf8"));
  expect(revoked.stage).toBe("merge_approval");
  expect(revoked.artifacts.merge_approval).toBeUndefined();
  expect(run("approve", "--decision", "workflow_merge_approved", "--preauthorized").stderr.toString()).toContain("has not pre-authorized");
  // Recorded again, then the Plan is rewritten (its approval dropped): the earlier words no longer stand.
  expect(run("preauthorize-merge", ...words).exitCode).toBe(0);
  const planFile = join(dir, "plan.md"); writeFileSync(planFile, "# 新方案\n");
  const now = JSON.parse(readFileSync(statePath, "utf8"));
  writeFileSync(statePath, JSON.stringify({ ...now, stage: "plan" }));
  const recorded = run("record", "--artifact", "plan", "--file", planFile);
  expect(recorded.exitCode, recorded.stderr.toString()).toBe(0);
  const back = JSON.parse(readFileSync(statePath, "utf8"));
  expect(back.artifacts.approval).toBeUndefined();
  expect(back.merge_preauthorization).toBeUndefined();
  expect(back.history.at(-1)).toMatchObject({ outcome: "merge_preauthorization_dropped", details: { reason: "the plan changed" } });
});
