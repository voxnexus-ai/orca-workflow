import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as coordinator from "../scripts/workflow-coordinator";
import { createHash } from "node:crypto";
import { currentSkipScope, proposeSkip, requireSkipAuthorization, recordSkipResult } from "../scripts/workflow-skip";
import { decide, decideEach } from "../scripts/workflow-flow";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-intervention-")), repo = join(dir, "project");
  mkdirSync(repo);
  writeFileSync(join(repo, "input.txt"), "v1");
  const workflow = join(dir, "workflow.yaml");
  writeFileSync(workflow, "schema_version: 3\nartifacts: {}\nstages:\n  verify:\n    decisions:\n      necessity:\n        answers: {reuse: continue, rerun: recheck}\n        default: rerun\n  merge_approval:\n    type: approval\n");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "deliver", repo_path: repo,
    workflow_source: workflow, stage: "verify", artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_coordinator" }));
  mkdirSync(join(dir, "inbox"));
  writeFileSync(join(dir, "inbox", createHash("sha256").update("msg-1").digest("hex") + ".json"), JSON.stringify({
    id: "msg-1", run_id: "run_test", type: "escalation", raw: { body: "verification repeats" }, received_at: new Date().toISOString() }));
  coordinator.claimCoordinatorMessage(dir, "msg-1");
  return { dir, repo };
}
const command = (dir: string, ...args: string[]) => {
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-coordinator.ts"), ...args, "--run-dir", dir]);
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};

test("a coordinator judgment replaces an agent judgment without turning reused evidence into a fresh execution", () => {
  const point = { answers: { reuse: "continue", rerun: "recheck" }, default: "rerun" };
  const result = decide<any>(point, "unused", {}, {}, { answerOf: raw => raw.decision,
    override: { answer: "reuse", reason: "the existing evidence covers these inputs", raw: { checks: [{ status: "carried" }] }, source: "decision-1" } } as any);
  expect(result.answer).toBe("reuse");
  expect(result.action).toBe("continue");
  expect(result.fallback).toBe(false);
  expect(result.raw.checks).toEqual([{ status: "carried" }]);
  const each = decideEach<any>(point, "unused", {}, {}, { items: ["one", "two"], answersOf: raw => raw.files,
    override: { answer: "reuse", reason: "both covered", source: "decision-1" } } as any);
  expect(each.answers).toEqual({ one: "reuse", two: "reuse" });
});

test("an applied coordinator judgment is reusable only for the same Run, decision input and project versions", () => {
  const { dir, repo } = fixture();
  expect(typeof (coordinator as any).recordDecisionInput).toBe("function");
  const scope = currentSkipScope(dir, repo);
  const input = (coordinator as any).recordDecisionInput(dir, "verify", "necessity", scope, { inputs: "v1" });
  const result = command(dir, "decide", "--decision-id", "intervention-1", "--source-id", "msg-1", "--expected-version", coordinator.workflowStateVersion(dir),
    "--action", "override", "--target-stage", "verify", "--point", "necessity", "--answer", "reuse", "--reason", "same inputs already verified", "--verify", "compared inputs and original evidence");
  expect(result.code, result.err).toBe(0);
  expect((coordinator as any).applicableDecisionOverride(dir, input)).toBeUndefined();
  coordinator.settleCoordinatorDecision(dir, "intervention-1", "applied");
  expect((coordinator as any).applicableDecisionOverride(dir, input).answer).toBe("reuse");
  expect((coordinator as any).applicableDecisionOverride(dir, input).source).toBe("intervention-1");
  const different = (coordinator as any).recordDecisionInput(dir, "verify", "necessity", scope, { inputs: "v2" });
  expect((coordinator as any).applicableDecisionOverride(dir, different)).toBeUndefined();
  writeFileSync(join(repo, "input.txt"), "v2");
  const changed = (coordinator as any).recordDecisionInput(dir, "verify", "necessity", currentSkipScope(dir, repo), { inputs: "v1" });
  expect((coordinator as any).applicableDecisionOverride(dir, changed)).toBeUndefined();
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.request = "a new requirement"; writeFileSync(statePath, JSON.stringify(state));
  const newRequirement = (coordinator as any).recordDecisionInput(dir, "verify", "necessity", currentSkipScope(dir, repo), { inputs: "v1" });
  expect((coordinator as any).applicableDecisionOverride(dir, newRequirement)).toBeUndefined();
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "another-run" }));
  expect((coordinator as any).applicableDecisionOverride(dir, input)).toBeUndefined();
});

test("a coordinator can authorize a version-bound skip with an honest coordinator source, but cannot skip user approval", () => {
  const { dir, repo } = fixture(), scope = currentSkipScope(dir, repo);
  const proposal = proposeSkip(dir, "verify", "no new verification is executed", scope);
  const result = command(dir, "skip-authorize", "--proposal-id", proposal.id, "--coordinator", "--source-id", "msg-1",
    "--reason", "the step adds no delivery value", "--verify", "read the original evidence and checked applicability");
  expect(result.code, result.err).toBe(0);
  const authorization = requireSkipAuthorization(dir, "verify", scope);
  expect((authorization as any).user_source).toBeUndefined();
  expect((authorization as any).coordinator_source.source_id).toBe("msg-1");
  const recorded = recordSkipResult(dir, "verify", "skipped", scope, { gap: "no new verification is executed" });
  expect(recorded.status).toBe("skipped");
  writeFileSync(join(repo, "input.txt"), "v2");
  expect(() => requireSkipAuthorization(dir, "verify", currentSkipScope(dir, repo))).toThrow();
  const approval = proposeSkip(dir, "merge_approval", "no approval", currentSkipScope(dir, repo));
  const denied = command(dir, "skip-authorize", "--proposal-id", approval.id, "--coordinator", "--source-id", "msg-1",
    "--reason", "faster", "--verify", "read");
  expect(denied.code).not.toBe(0);
  expect(denied.err).toContain("user");
});

test("invalid or stale override requests leave their source available for a corrected decision", () => {
  for (const stale of [false, true]) {
    const { dir, repo } = fixture();
    coordinator.recordDecisionInput(dir, "verify", "necessity", currentSkipScope(dir, repo), { inputs: "v1" });
    if (stale) writeFileSync(join(repo, "input.txt"), "v2");
    const result = command(dir, "decide", "--decision-id", "invalid", "--source-id", "msg-1", "--expected-version", coordinator.workflowStateVersion(dir),
      "--action", "override", "--target-stage", "verify", "--point", "necessity", "--answer", stale ? "reuse" : "not-configured",
      "--reason", "examined", "--verify", "compared inputs");
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(stale ? "input changed" : "not on");
    expect(coordinator.pendingCoordinatorDecisions(dir)).toHaveLength(0);
  }
});

test("the controller executes a coordinator skip and preserves skipped status without a passing artifact", () => {
  const { dir, repo } = fixture(), statePath = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.workflow_source = resolve(import.meta.dir, "../workflow.yaml");
  state.stage = "docs_review"; state.history = []; state.reviews = {};
  writeFileSync(statePath, JSON.stringify(state));
  const proposal = proposeSkip(dir, "docs_review", "no new document review", currentSkipScope(dir, repo));
  const authorized = command(dir, "skip-authorize", "--proposal-id", proposal.id, "--coordinator", "--source-id", "msg-1",
    "--reason", "existing evidence is sufficient", "--verify", "read the documents and review evidence");
  expect(authorized.code, authorized.err).toBe(0);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), "skip-stage", "--run-dir", dir,
    "--stage", "docs_review", "--reason", "no new document review"]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const next = JSON.parse(readFileSync(statePath, "utf8"));
  expect(next.stage).toBe("create_pr");
  expect(next.history.at(-1).outcome).toBe("skipped");
  expect(next.artifacts.docs_review).toBeUndefined();
  expect(next.reviews.docs_review).toBeUndefined();
});
