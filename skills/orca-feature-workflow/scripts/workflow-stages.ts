// What a worker may hand in at each stage: the outcomes the runner accepts and the artifacts it records.
// tests/workflow-stages.test.ts checks these against workflow.yaml, so no accepted hand-in leads nowhere.
export const outcomes: Record<string, string[]> = {
  spec: ["done", "needs_user"], spec_review: ["pass", "revise", "needs_user", "blocked"],
  plan: ["done", "needs_user"], plan_review: ["pass", "revise", "spec_change", "needs_user", "blocked"],
  implement: ["done"],
  code_review: ["pass", "high_severity"], review_fix: ["done"],
  e2e_verify: ["pass", "fail", "unavailable"], test_fix: ["substantive_logic_change", "other_change"],
  docs_update: ["done"],
  docs_review: ["pass", "revise", "blocked"], create_pr: ["done"], report: ["done"], merge: ["done"], change_proposal: ["done"],
};
export const outputs: Record<string, string[]> = {
  spec: ["spec"], spec_review: ["spec_review"], issue: ["issue"], plan: ["plan"], plan_review: ["plan_review"],
  implement: ["implementation", "unit_results"], review_fix: ["unit_results"], test_fix: ["unit_results"], code_review: ["code_review"],
  e2e_verify: ["e2e_results"],
  docs_update: ["functional_spec", "project_design", "related_docs", "changelog"],
  docs_review: ["docs_review"], create_pr: ["pr"], report: ["delivery"], change_proposal: ["change_proposal"],
};
