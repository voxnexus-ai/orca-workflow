import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewSettings } from "../scripts/workflow-review";

test("review configuration dispatches distinct models until all independent reviewers finish", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-review-"));
  const workflow = join(dir, "workflow.yaml");
  writeFileSync(workflow, "defaults:\n  reviewer: {min_agents: 1, model: null}\nstages:\n  spec_review:\n    reviewer: {min_agents: 2, model: null}\n");
  const config = { review_models: { spec_review: ["gpt-6-astra", "gpt-6-sol"] } };
  const first = reviewSettings(config, { workflow_source: workflow, reviews: {} }, "spec_review", "spec_review");
  expect(first).toEqual({ minimum: 2, completed: 0, model: "gpt-6-astra" });
  const second = reviewSettings(config, { workflow_source: workflow, reviews: { spec_review: [{ reviewer: "term_first" }] } }, "spec_review", "spec_review");
  expect(second).toEqual({ minimum: 2, completed: 1, model: "gpt-6-sol" });
  const done = reviewSettings(config, { workflow_source: workflow, reviews: { spec_review: [{ reviewer: "term_first" }, { reviewer: "term_second" }] } }, "spec_review", "spec_review");
  expect(done.completed >= done.minimum).toBe(true);
});

test("review configuration rejects unsafe model names", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-review-model-"));
  const workflow = join(dir, "workflow.yaml");
  writeFileSync(workflow, "stages:\n  spec_review:\n    reviewer: {min_agents: 1}\n");
  expect(() => reviewSettings({ review_models: { spec_review: ["gpt-6-sol; touch /tmp/x"] } }, { workflow_source: workflow }, "spec_review", "spec_review")).toThrow("invalid");
});
