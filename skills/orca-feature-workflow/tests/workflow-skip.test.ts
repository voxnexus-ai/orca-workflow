import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { authorizeSkip, currentSkipScope, listSkipResults, proposeSkip, proposeSkipGroup, recordSkipResult, requireSkipAuthorization, requireSkipGroupAuthorization, skipScopeStillApplies } from "../scripts/workflow-skip";

const scope = { code_sha256: "code-v1", requirements_sha256: "requirements-v1" };

for (const unborn of [false, true]) {
  test(`skip authorization tracks real files in ${unborn ? "a Git repository without commits" : "a folder without Git"}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-skip-folder-")), folder = join(dir, "project");
    mkdirSync(folder);
    if (unborn) expect(spawnSync("git", ["init", "-q", folder]).status).toBe(0);
    writeFileSync(join(folder, "source.ts"), "export const value = 1;\n");
    const state = { run_id: "controller-folder", request: "用户允许本文件夹跳过QA", stage: "e2e_verify", repo_path: folder, artifacts: {} };
    writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "orca-folder" }));
    const first = currentSkipScope(dir, folder);
    const proposal = proposeSkip(dir, "e2e_verify", "缺本轮QA证据", first);
    authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
      text: "授权本文件夹跳过QA", at: "2026-10-08T00:00:00Z", source_id: "folder-authorization",
      coordinator_reading: { decision: "approve_skip", stage: "e2e_verify" } }, first);
    expect(requireSkipAuthorization(dir, "e2e_verify", currentSkipScope(dir, folder)).proposal_id).toBe(proposal.id);
    writeFileSync(join(folder, "source.ts"), "export const value = 2;\n");
    const changed = currentSkipScope(dir, folder);
    expect(changed.code_sha256).not.toBe(first.code_sha256);
    expect(() => requireSkipAuthorization(dir, "e2e_verify", changed)).toThrow("user authorization");
  });
}
function run() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-skip-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-run-1", stage: "code_review" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "orca-run-1" }));
  return dir;
}
const user = { kind: "user_skip_authorization" as const, actor: "owner", channel: "conversation" as const,
  text: "同意跳过本轮代码审查，接受缺少本轮独立审查的风险", at: "2026-10-07T04:00:00Z", source_id: "message-1",
  coordinator_reading: { decision: "approve_skip" as const, stage: "code_review" } };

test("a proposed skip cannot advance until this user authorizes that exact step", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "本轮缺少独立代码审查", scope);
  expect(proposal.run_id).toBe("orca-run-1");
  expect(() => requireSkipAuthorization(dir, "code_review", scope)).toThrow("user authorization");
  expect(() => recordSkipResult(dir, "code_review", "skipped", scope, { gap: "没有本轮审查" })).toThrow("user authorization");
  authorizeSkip(dir, proposal.id, user);
  expect(requireSkipAuthorization(dir, "code_review", scope).proposal_id).toBe(proposal.id);
  expect(() => requireSkipAuthorization(dir, "docs_review", scope)).toThrow("user authorization");
});

test("one explicit authorization covers exactly the listed steps and records a separate gap for each", () => {
  const dir = run();
  const stages = ["e2e_verify", "test_acceptance"];
  const proposal = proposeSkipGroup(dir, stages, "用户已自行验收；没有本轮 QA 和 TR 报告", scope);
  expect(() => requireSkipGroupAuthorization(dir, stages, scope)).toThrow("user authorization");
  authorizeSkip(dir, proposal.id, { ...user, text: "本轮跳过 QA 和 TR，我已自行验收",
    coordinator_reading: { decision: "approve_skip", stages } });
  expect(requireSkipGroupAuthorization(dir, stages, scope).proposal_id).toBe(proposal.id);
  expect(() => requireSkipGroupAuthorization(dir, ["e2e_verify", "test_acceptance", "docs_update"], scope)).toThrow("user authorization");
  expect(() => requireSkipGroupAuthorization(dir, stages, { ...scope, code_sha256: "changed" })).toThrow("user authorization");
  recordSkipResult(dir, "e2e_verify", "skipped", scope, { gap: "没有本轮 QA 报告" });
  recordSkipResult(dir, "test_acceptance", "skipped", scope, { gap: "没有本轮 TR 报告" });
  expect(listSkipResults(dir).map(result => result.stage).sort()).toEqual([...stages].sort());
  expect(listSkipResults(dir).every(result => result.authorization.proposal_id === proposal.id)).toBe(true);
});

test("a group skip records the authorization selected for that group when another group overlaps", () => {
  const dir = run(), first = ["e2e_verify", "docs_update"], second = ["e2e_verify", "docs_review"];
  const chosen = proposeSkipGroup(dir, first, "skip first", scope);
  authorizeSkip(dir, chosen.id, { ...user, coordinator_reading: { decision: "approve_skip", stages: first } });
  const overlapping = proposeSkipGroup(dir, second, "skip second", scope);
  authorizeSkip(dir, overlapping.id, { ...user, source_id: "message-2", coordinator_reading: { decision: "approve_skip", stages: second } });
  const result = recordSkipResult(dir, first[0], "skipped", scope, { gap: "first group" }, requireSkipGroupAuthorization(dir, first, scope));
  expect(result.authorization.proposal_id).toBe(chosen.id);
});

test("a partly written group skip stays invisible until the Run state commits it", () => {
  const dir = run(), stages = ["e2e_verify", "test_acceptance"];
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.history = []; writeFileSync(statePath, JSON.stringify(state));
  const proposal = proposeSkipGroup(dir, stages, "缺少两个报告", scope);
  authorizeSkip(dir, proposal.id, { ...user, coordinator_reading: { decision: "approve_skip", stages } });
  recordSkipResult(dir, stages[0], "skipped", scope, { gap: "缺少 QA 报告" });
  expect(listSkipResults(dir)).toEqual([]);
  state.history.push({ from: stages[0], outcome: "skipped", details: { skip_proposal: proposal.id } });
  writeFileSync(statePath, JSON.stringify(state));
  expect(listSkipResults(dir).map(result => result.stage)).toEqual([stages[0]]);
});

test("development and merge approvals cannot authorize skipping", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "本轮缺少独立审查", scope);
  for (const kind of ["development_approval", "merge_approval"]) {
    expect(() => authorizeSkip(dir, proposal.id, { ...user, kind } as any)).toThrow("user skip authorization");
  }
  expect(() => authorizeSkip(dir, proposal.id, { ...user, coordinator_reading: { decision: "approved" as any, stage: "code_review" } })).toThrow("explicit approve_skip");
  expect(() => requireSkipAuthorization(dir, "code_review", scope)).toThrow("user authorization");
});

test("authorization is bound to one Run and the current code and requirement versions", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "没有本轮审查", scope);
  authorizeSkip(dir, proposal.id, user);
  expect(() => requireSkipAuthorization(dir, "code_review", { ...scope, code_sha256: "code-v2" })).toThrow("user authorization");
  expect(() => requireSkipAuthorization(dir, "code_review", { ...scope, requirements_sha256: "requirements-v2" })).toThrow("user authorization");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "orca-run-2" }));
  expect(() => requireSkipAuthorization(dir, "code_review", scope)).toThrow("user authorization");
});

test("skipped and carried stay distinct from passed and retain their evidence gaps", () => {
  const dir = run();
  const skipped = proposeSkip(dir, "code_review", "没有本轮审查", scope);
  authorizeSkip(dir, skipped.id, user);
  const result = recordSkipResult(dir, "code_review", "skipped", scope, { gap: "没有本轮审查" });
  expect(result.status).toBe("skipped");
  expect(result.authorization?.proposal_id).toBe(skipped.id);
  expect(result).not.toHaveProperty("passed");
  const carried = proposeSkip(dir, "docs_review", "沿用旧版本审查", scope);
  authorizeSkip(dir, carried.id, { ...user, source_id: "message-2", text: "同意跳过本轮文档审查并沿用旧证据",
    coordinator_reading: { decision: "approve_skip", stage: "docs_review" } });
  recordSkipResult(dir, "docs_review", "carried", scope, { gap: "未重新执行", prior_evidence: { path: "old-review.md", sha256: "old-digest" } });
  expect(listSkipResults(dir).map(item => item.status).sort()).toEqual(["carried", "skipped"]);
  expect(listSkipResults(dir).find(item => item.stage === "docs_review")?.prior_evidence?.sha256).toBe("old-digest");
  expect(() => recordSkipResult(dir, "docs_update", "carried", scope, { gap: "未重新执行" })).toThrow("user authorization");
  expect(readFileSync(join(dir, "workflow-state.json"), "utf8")).toContain('"stage":"code_review"');
});

test("the coordinator must record an affirmative decision bound to the proposal stage", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "没有本轮审查", scope);
  expect(() => authorizeSkip(dir, proposal.id, { ...user, text: "不要跳过代码审查",
    coordinator_reading: { decision: "decline_skip" as any, stage: "code_review" } })).toThrow("explicit approve_skip");
  expect(() => requireSkipAuthorization(dir, "code_review", scope)).toThrow("user authorization");
});

test("authorization for one named step cannot be attached to another step", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "没有本轮代码审查", scope);
  expect(() => authorizeSkip(dir, proposal.id, { ...user, text: "同意跳过文档审查",
    coordinator_reading: { decision: "approve_skip", stage: "docs_review" } })).toThrow("explicit approve_skip decision for code_review");
  expect(() => requireSkipAuthorization(dir, "code_review", scope)).toThrow("user authorization");
});

test("replaying one authorized skip does not create a second result", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "没有本轮审查", scope);
  authorizeSkip(dir, proposal.id, user);
  const first = recordSkipResult(dir, "code_review", "skipped", scope, { gap: "没有本轮审查" });
  const second = recordSkipResult(dir, "code_review", "skipped", scope, { gap: "没有本轮审查" });
  expect(second.id).toBe(first.id);
  expect(listSkipResults(dir)).toHaveLength(1);
  expect(() => recordSkipResult(dir, "code_review", "carried", scope, { gap: "不同结论", prior_evidence: { path: "old", sha256: "old" } })).toThrow("already recorded");
});

test("current scope changes with Git tree, request, Spec, and Plan content", () => {
  const dir = run();
  const repo = join(dir, "repo");
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args]);
    expect(result.status, result.stderr.toString()).toBe(0);
  };
  expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
  git("config", "user.name", "Workflow Test"); git("config", "user.email", "workflow@example.test");
  writeFileSync(join(repo, "source.ts"), "export const value = 1;\n");
  git("add", "source.ts"); git("commit", "-qm", "base");
  const spec = join(dir, "spec.md"), plan = join(dir, "plan.md");
  writeFileSync(spec, "REQ-1: first\n"); writeFileSync(plan, "step one\n");
  const statePath = join(dir, "workflow-state.json");
  const state = { run_id: "controller-run-1", stage: "code_review", request: "用户原话", repo_path: repo,
    artifacts: { spec: { path: spec, sha256: createHash("sha256").update(readFileSync(spec)).digest("hex") },
      plan: { path: plan, sha256: createHash("sha256").update(readFileSync(plan)).digest("hex") } } };
  writeFileSync(statePath, JSON.stringify(state));
  const first = currentSkipScope(dir, repo);
  state.history = [{ at: "2026-10-07T00:00:00Z", to: "docs_update" }]; writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(spec, "REQ-1: first\n\n## 最终状态\n\n已交付\n");
  expect(currentSkipScope(dir, repo).spec_content_sha256).toBe(first.spec_content_sha256);
  writeFileSync(spec, "REQ-1: first\n");
  writeFileSync(join(repo, "README.md"), "documentation only\n");
  expect(skipScopeStillApplies(repo, first, currentSkipScope(dir, repo))).toBe(true);
  writeFileSync(join(repo, "source.ts"), "export const value = 2;\n");
  const codeChanged = currentSkipScope(dir, repo);
  expect(codeChanged.code_sha256).not.toBe(first.code_sha256);
  expect(skipScopeStillApplies(repo, first, codeChanged)).toBe(false);
  expect(skipScopeStillApplies(repo, first, codeChanged, "spec_review")).toBe(true);
  writeFileSync(spec, "REQ-1: changed\n");
  const specChanged = currentSkipScope(dir, repo);
  expect(specChanged.requirements_sha256).not.toBe(codeChanged.requirements_sha256);
  expect(skipScopeStillApplies(repo, codeChanged, specChanged)).toBe(false);
  state.artifacts.spec.sha256 = "changed-spec"; writeFileSync(statePath, JSON.stringify(state));
  expect(skipScopeStillApplies(repo, first, currentSkipScope(dir, repo), "spec_review")).toBe(false);
  writeFileSync(plan, "step two\n");
  const planChanged = currentSkipScope(dir, repo);
  expect(planChanged.requirements_sha256).not.toBe(specChanged.requirements_sha256);
  writeFileSync(statePath, JSON.stringify({ ...state, request: "用户新原话" }));
  expect(currentSkipScope(dir, repo).requirements_sha256).not.toBe(planChanged.requirements_sha256);
  expect(() => currentSkipScope(dir, dir)).toThrow("bound worktree");
});

test("authorization rejects a proposal whose code or requirements are now stale", () => {
  const dir = run();
  const proposal = proposeSkip(dir, "code_review", "没有本轮审查", scope);
  expect(() => authorizeSkip(dir, proposal.id, user, { ...scope, code_sha256: "code-v2" })).toThrow("scope changed");
  expect(() => authorizeSkip(dir, proposal.id, user, { ...scope, requirements_sha256: "requirements-v2" })).toThrow("scope changed");
  expect(authorizeSkip(dir, proposal.id, user, scope).proposal_id).toBe(proposal.id);
});

test("the same explicitly authorized stage set can be supplied in a different order", () => {
  const dir = run(), stages = ["e2e_verify", "docs_update"];
  const proposal = proposeSkipGroup(dir, stages, "只省略这两步，中间步骤照常", scope);
  authorizeSkip(dir, proposal.id, { ...user, coordinator_reading: { decision: "approve_skip", stages: [...stages].reverse() } }, scope);
  expect(requireSkipGroupAuthorization(dir, [...stages].reverse(), scope).proposal_id).toBe(proposal.id);
  expect(() => requireSkipGroupAuthorization(dir, ["e2e_verify", "e2e_verify"], scope)).toThrow("user authorization");
});
