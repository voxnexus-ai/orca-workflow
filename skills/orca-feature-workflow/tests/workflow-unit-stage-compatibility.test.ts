import { expect, test } from "bun:test";
import * as flow from "../scripts/workflow-flow";
import { outcomes, outputs } from "../scripts/workflow-stages";

const workflow = flow.readWorkflow(flow.publishedWorkflow());

test("unit evidence belongs to developers while implementation and repair go directly to their next review", () => {
  expect(workflow.stages.unit_verify).toBeUndefined();
  expect(outcomes.unit_verify).toBeUndefined();
  expect(outputs.unit_verify).toBeUndefined();
  expect(workflow.artifacts.unit_results).toBe("verification/unit.json");
  for (const route of [undefined, "test_loop"]) {
    expect(flow.nextStage(workflow, { stage: "implement", route }, "implement", "done").stage).toBe("e2e_verify");
    expect(flow.nextStage(workflow, { stage: "review_fix", route }, "review_fix", "done").stage).toBe("code_review");
    for (const outcome of ["substantive_logic_change", "other_change"]) {
      expect(flow.nextStage(workflow, { stage: "test_fix", route }, "test_fix", outcome).stage).toBe("e2e_verify");
    }
  }
  for (const stage of ["implement", "review_fix", "test_fix"]) {
    expect(outputs[stage]).toContain("unit_results");
    expect(workflow.stages[stage].outputs).toContain("unit_results");
  }
});

test("legacy continuation and explicit rework distinguish received evidence from work still needed", () => {
  expect(typeof (flow as any).legacyUnitTarget).toBe("function");
  const target = (flow as any).legacyUnitTarget;
  // The real-environment check now comes first on every route, so an old unit stage never continues past it.
  expect(target({ stage: "unit_verify" }, "continue")).toBe("e2e_verify");
  expect(target({ stage: "unit_verify", route: "test_loop" }, "continue")).toBe("e2e_verify");
  expect(target({ stage: "unit_verify" }, "rework")).toBe("implement");
  expect(target({ stage: "unit_verify", route: "test_loop" }, "rework")).toBe("test_fix");
});

test("upgrading old rechecks preserves the in-flight unit stage and records no verdict", () => {
  const state: any = { stage: "unit_verify", artifacts: { unit_results: { path: "old.json" } }, history: [],
    recheck: { trigger: "legacy", stages: ["unit_verify", "e2e_verify"], then: { after: "unit_verify" } } };
  flow.upgrade(state);
  expect(state.stage).toBe("unit_verify");
  expect(state.history).toEqual([]);
  expect(state.artifacts.unit_results.path).toBe("old.json");
  expect(state.recheck).toEqual({ trigger: "legacy", stages: ["e2e_verify"], then: { from: "e2e_verify" } });
});

test("legacy continuation is pure and follows outstanding checks only after caller verifies evidence", () => {
  expect(typeof (flow as any).legacyUnitContinuation).toBe("function");
  const continueUnit = (flow as any).legacyUnitContinuation;
  for (const route of [undefined, "test_loop"]) {
    const source: any = { stage: "unit_verify", route, history: [], artifacts: { unit_results: { path: "old.json" } } };
    const before = structuredClone(source), next = continueUnit(workflow, source);
    expect(source).toEqual(before);
    expect(next.stage).toBe("e2e_verify");
    expect(next.history).toEqual([]);
    expect(next.artifacts).toEqual(before.artifacts);
  }
  const rechecking: any = { stage: "unit_verify", route: "test_loop", recheck: {
    trigger: "code_review.high_severity", stages: ["unit_verify"], then: { from: "code_review" } } };
  const next = continueUnit(workflow, rechecking);
  expect(next.stage).toBe("code_review");
  expect(next.recheck).toBeUndefined();
  expect(rechecking.recheck.stages).toEqual(["unit_verify"]);
  expect(continueUnit(workflow, { stage: "unit_verify", route: "test_loop", recheck: {
    trigger: "e2e_verify.fail", stages: ["unit_verify", "e2e_verify"], then: { after: "e2e_verify" } } }).stage).toBe("e2e_verify");
  expect(() => continueUnit(workflow, { stage: "implement" })).toThrow("unit_verify");
});

test("legacy recheck continuations never reintroduce the deleted unit stage", () => {
  const state: flow.FlowState = { stage: "review_fix", recheck: { trigger: "old", stages: ["unit_verify"], then: { after: "unit_verify" } } };
  expect(flow.nextStage(workflow, state, "review_fix", "done").stage).toBe("e2e_verify");
  expect(state.recheck).toBeUndefined();
  const loop: flow.FlowState = { stage: "test_fix", route: "test_loop", recheck: { trigger: "old", stages: ["unit_verify", "e2e_verify"], then: { after: "e2e_verify" } } };
  expect(flow.nextStage(workflow, loop, "test_fix", "other_change").stage).toBe("e2e_verify");
});
