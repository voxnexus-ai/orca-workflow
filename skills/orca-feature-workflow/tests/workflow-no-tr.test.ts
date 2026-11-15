import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nextStage, publishedWorkflow, readWorkflow, routeDevelopmentStage, upgrade, type FlowState } from "../scripts/workflow-flow";

const workflow = readWorkflow(publishedWorkflow());

test("all modes omit independent TR and recovery from the stage graph", () => {
  expect(workflow.stages.test_acceptance).toBeUndefined();
  expect(workflow.stages.tr_recovery).toBeUndefined();
  expect(workflow.stages.e2e_verify.checks).toEqual(["acceptance_coverage", "assertion_quality", "evidence_version", "mock_or_environment_alternatives", "real_link_requirements"]);
  for (const mode of Object.values(workflow.development_modes ?? {})) {
    expect(mode.omit_stages).not.toContain("test_acceptance");
    expect(mode.omit_stages).not.toContain("tr_recovery");
  }
  expect(nextStage(workflow, { stage: "e2e_verify" }, "e2e_verify", "pass").stage).toBe("code_review");
});

test("QA repair checks the real scenario, reviews changed code, then leaves the loop", () => {
  const state: FlowState = { stage: "e2e_verify" };
  state.stage = nextStage(workflow, state, state.stage, "fail").stage;
  expect(state.stage).toBe("test_fix");
  state.stage = nextStage(workflow, state, state.stage, "substantive_logic_change").stage;
  expect(state.stage).toBe("e2e_verify");
  state.stage = nextStage(workflow, state, state.stage, "pass").stage;
  expect(state.stage).toBe("code_review");
  state.stage = nextStage(workflow, state, state.stage, "pass").stage;
  expect(state.stage).toBe("docs_update");
  expect(state.route).toBeUndefined();
});

test("old loop and frozen mode references route around retired stages", () => {
  const old: FlowState = { stage: "test_fix", test_loop: true,
    development_profile: { omit_stages: ["e2e_verify", "test_acceptance", "tr_recovery", "docs_review"] } };
  upgrade(old);
  expect(old.route_until).toBe("docs_update");
  expect(routeDevelopmentStage(workflow, old, "tr_recovery")).toBe("code_review");
  expect(routeDevelopmentStage(workflow, old, "test_acceptance")).toBe("docs_update");
});

test("an old recheck list cannot reintroduce retired TR or repeat QA forever", () => {
  const state: FlowState = { stage: "e2e_verify", route: "test_loop", route_until: "test_acceptance",
    recheck: { trigger: "old", stages: ["e2e_verify", "test_acceptance", "docs_update"], then: { from: "create_pr" } } };
  upgrade(state);
  state.stage = nextStage(workflow, state, state.stage, "pass").stage;
  expect(state.stage).toBe("docs_update");
  expect(state.recheck?.stages).toEqual(["e2e_verify", "docs_update"]);
  state.stage = nextStage(workflow, state, state.stage, "done").stage;
  expect(state.stage).toBe("create_pr");
  expect(state.recheck).toBeUndefined();
});

test("old TR stages migrate without new TR tasks and keep their historical artifacts", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-no-tr-"));
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), ...args, "--run-dir", dir]);
  expect(cli("init", "--request", "legacy run").exitCode).toBe(0);
  const path = join(dir, "workflow-state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  state.stage = "test_acceptance";
  const oldReport = JSON.stringify({ outcome: "supplement", gaps: [{ id: "G-1", description: "missing scenario" }] });
  writeFileSync(join(dir, "old-tr.json"), oldReport);
  state.artifacts.test_acceptance = { path: join(dir, "old-tr.json"), sha256: createHash("sha256").update(oldReport).digest("hex") };
  writeFileSync(path, JSON.stringify(state));
  const old = cli("continue-retired-test");
  expect(old.exitCode, old.stderr.toString()).toBe(0);
  const migrated = JSON.parse(readFileSync(path, "utf8"));
  expect(migrated.stage).toBe("e2e_verify");
  expect(migrated.artifacts.test_acceptance).toEqual(state.artifacts.test_acceptance);
  expect(migrated.history.at(-1)).toMatchObject({ from: "test_acceptance", to: "e2e_verify", outcome: "retired_retired" });

  migrated.stage = "test_acceptance";
  writeFileSync(path, JSON.stringify(migrated));
  expect(cli("continue-retired-test", "--outcome", "pass").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).stage).toBe("e2e_verify");

  migrated.stage = "test_acceptance";
  writeFileSync(path, JSON.stringify(migrated));
  expect(cli("continue-retired-test", "--outcome", "supplement").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).stage).toBe("e2e_verify");

  const missingReport = { ...migrated, stage: "tr_recovery", artifacts: { ...migrated.artifacts } };
  delete missingReport.artifacts.test_acceptance;
  writeFileSync(path, JSON.stringify(missingReport));
  expect(cli("continue-retired-test", "--outcome", "done").exitCode).toBe(1);

  migrated.stage = "tr_recovery";
  writeFileSync(path, JSON.stringify(migrated));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "tr_recovery", task: "task_original", accepted: false }));
  expect(cli("continue-retired-test", "--outcome", "done").exitCode).toBe(1);
  const recovery = cli("continue-retired-test", "--outcome", "done", "--task", "task_original");
  expect(recovery.exitCode, recovery.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).stage).toBe("e2e_verify");
});

test("an old blocked TR can resume through QA without reviving its removed stage", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-no-tr-blocked-"));
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflowctl.ts"), ...args, "--run-dir", dir]);
  expect(cli("init", "--request", "legacy blocked run").exitCode).toBe(0);
  const path = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(path, "utf8"));
  state.stage = "blocked";
  state.history = [{ at: new Date().toISOString(), from: "test_acceptance", outcome: "external_block", to: "blocked" }];
  writeFileSync(path, JSON.stringify(state));
  const result = cli("back", "--to", "test_acceptance", "--reason", "environment restored");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(path, "utf8")).stage).toBe("e2e_verify");
});
