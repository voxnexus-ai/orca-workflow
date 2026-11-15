import { expect, test } from "bun:test";
import { readWorkflow } from "../scripts/workflow-flow";
import { mergeGateStatus } from "../scripts/workflow-merge-gates";

const workflow = readWorkflow(new URL("../workflow.yaml", import.meta.url).pathname);

test("merge gates skip the Run's frozen omitted stages and show both change approval paths", () => {
  const status = mergeGateStatus(workflow, {
    stage: "change_approval",
    development_profile: { omit_stages: ["docs_review"] },
    change_request: { from: "implement" },
    merge_preauthorization: { actor: "owner", channel: "conversation", source_text: "CI green then merge", source_time: "2026-11-06T01:00:00Z", recorded_at: "2026-11-06T01:01:00Z" },
  });
  expect(status.branches[0].stages.includes("docs_review")).toBe(false);
  expect(status).toMatchObject({
    message: "已保存授权、尚未满足合入条件",
    preauthorization: expect.objectContaining({ source_text: "CI green then merge",
      recorded_at: "2026-11-06T01:01:00Z" }),
    branches: [
      expect.objectContaining({ decision: "批准变更", stages: expect.arrayContaining(["implement", "merge_approval", "merge"]) }),
      expect.objectContaining({ decision: "不改", stages: expect.arrayContaining(["implement", "merge_approval", "merge"]) }),
    ],
  });
});

test("create_pr and merge_approval expose only the remaining merge gates", () => {
  const profile = { omit_stages: ["docs_review"] };
  const createPr = mergeGateStatus(workflow, { stage: "create_pr", development_profile: profile });
  expect(createPr.gates).toContain("merge_approval");
  expect(createPr.gates).not.toContain("docs_review");
  const approval = mergeGateStatus(workflow, { stage: "merge_approval", development_profile: profile });
  expect(approval.gates).toEqual(["CI", "merge"]);
});

test("preauthorization is displayed as saved source metadata without changing its input", () => {
  const preauthorization = { actor: "owner", channel: "email", source_text: "merge after CI", source_time: "2026-11-06T01:00:00Z", recorded_at: "2026-11-06T01:01:00Z" };
  const state = { stage: "merge_approval", merge_preauthorization: preauthorization };
  const before = structuredClone(state);
  expect(mergeGateStatus(workflow, state).preauthorization).toEqual(preauthorization);
  expect(state).toEqual(before);
});

test("real workflow success edges include reviews and approval after stages with only on.pass", () => {
  const result = mergeGateStatus(workflow, { stage: "implementation_approval" });
  expect(result.gates).toEqual(["implement", "e2e_verify", "code_review", "docs_update", "docs_review", "create_pr", "report", "merge_approval", "CI", "merge"]);
  expect(mergeGateStatus(workflow, { stage: "spec_review" }).gates).toContain("implementation_approval");
});
