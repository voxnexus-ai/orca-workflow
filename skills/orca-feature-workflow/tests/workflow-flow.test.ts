import { test, expect } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptedAt, checkWorkflow, decide, decideEach, decisionPoint, nextStage, publishedWorkflow, readWorkflow, reworkRule, startRework, upgrade, type FlowState } from "../scripts/workflow-flow";
import { outcomes } from "../scripts/workflow-stages";

const workflow = readWorkflow(publishedWorkflow());
// Walks the table from the state's stage with the given outcomes and returns every stage it reaches.
function walk(state: FlowState, outcomesInOrder: string[]) {
  return outcomesInOrder.map(outcome => (state.stage = nextStage(workflow, state, state.stage, outcome).stage));
}
const rework = (state: FlowState, event: string, answer?: string) => (state.stage = startRework(workflow, state, answer ? `${event}.${answer}` : event, reworkRule(workflow, state.stage, event, answer), state.stage));

test("the published table names only stages it has, and every rule follows an outcome a worker can hand in", () => {
  expect(() => checkWorkflow(workflow)).not.toThrow();
  for (const [stage, config] of Object.entries(workflow.stages)) for (const outcome of Object.keys(config.on ?? {})) {
    // Rules on outcomes a worker hands in, or on facts and answers the runner sends (by trigger).
    if (!["main_conflict", "unit_failed_after_review", "code_changed", "ci_failed"].includes(outcome) && config.type !== "approval") expect(outcomes[stage], `${stage}.${outcome}`).toContain(outcome);
  }
  expect(() => checkWorkflow({ ...workflow, stages: { ...workflow.stages, report: { ...workflow.stages.report, next: "merge_aproval" } } })).toThrow("names unknown stage merge_aproval");
  expect(() => checkWorkflow({ ...workflow, events: { ...workflow.events, change_landed: { ...workflow.events.change_landed, waits_at: ["implment"] } } })).toThrow("unknown stage implment");
  const misspelt = (on: object) => () => checkWorkflow({ ...workflow, stages: { ...workflow.stages, code_review: { ...workflow.stages.code_review, on } } });
  expect(misspelt({ fail: { fixx: "implement", recheck: ["code_review"] } })).toThrow("unknown field fixx");
  expect(misspelt({ fail: { fix: "implement", recheck: ["code_review"], mode: "testloop" } })).toThrow("unknown mode testloop");
  expect(misspelt({ fail: { fix: "implement", recheck: ["code_review"], then: { after: "issue_x" } } })).toThrow();
  expect(misspelt({ fail: { fix: { standrad: "implement" }, recheck: ["code_review"] } })).toThrow("fix names unknown mode standrad");
  expect(misspelt({ fail: { standard: { fixx: "implement" }, test_loop: "blocked" } })).toThrow("unknown field fixx");
  expect(() => checkWorkflow({ ...workflow, stages: { ...workflow.stages, spec_review: { ...workflow.stages.spec_review, on: { revise: { recheck: [] } } } } })).toThrow("goes on after spec_review, which has no next");
});

test("agent stages cover dispatched work and worker labels name only valid stages", () => {
  expect(() => checkWorkflow({ ...workflow, agents: { ...workflow.agents, PM: { ...workflow.agents.PM, stages: workflow.agents.PM.stages.filter((stage: string) => stage !== "spec") } } })).toThrow("agent missing for spec");
  expect(() => checkWorkflow({ ...workflow, agents: { ...workflow.agents, Research: { ...workflow.agents.Research, stages: [] } } })).toThrow("agent missing for research");
  expect(() => checkWorkflow({ ...workflow, workers: { ...workflow.workers, labels: { ...workflow.workers.labels, spce: "PM" } } })).toThrow("unknown worker stage spce");
  expect(() => checkWorkflow({ ...workflow, workers: { ...workflow.workers, reuse: [...workflow.workers.reuse, "Unknown"] } })).toThrow("unknown reusable role Unknown");
  expect(() => checkWorkflow({ ...workflow, agents: { ...workflow.agents, RD: { ...workflow.agents.RD, stages: [...workflow.agents.RD.stages, "e2e_verfy"] } } })).toThrow("unknown agent stage e2e_verfy");
  expect(() => checkWorkflow({ ...workflow, agents: { ...workflow.agents, RD: { ...workflow.agents.RD, stages: "implement" } } })).toThrow("stages must be a list");
  expect(() => checkWorkflow({ ...workflow, agents: { ...workflow.agents, DR: { ...workflow.agents.DR, stages: [...workflow.agents.DR.stages, "e2e_verify"] } } })).toThrow("belongs to more than one agent");
  expect(() => checkWorkflow({ ...workflow, workers: { ...workflow.workers, release_after: { docs_review: { pass: ["Unknown"] } } } })).toThrow("unknown released role Unknown");
  expect(() => checkWorkflow({ ...workflow, workers: { ...workflow.workers, release_after: { docs_review: { passed: ["QA"] } } } })).toThrow("unknown outcome passed");
});

test("the standard way: developer evidence accompanies fixes and each fix goes directly back to review", () => {
  // The real-environment check comes before the code review, which then covers what that check changed.
  const state: FlowState = { stage: "implement" };
  expect(walk(state, ["done", "pass"])).toEqual(["e2e_verify", "code_review"]);
  expect(walk(state, ["high_severity", "done", "pass"])).toEqual(["review_fix", "code_review", "docs_update"]);
  const nested: FlowState = { stage: "code_review" };
  expect(walk(nested, ["high_severity", "done", "high_severity", "done", "pass"])).toEqual(["review_fix", "code_review", "review_fix", "code_review", "docs_update"]);
  const docs: FlowState = { stage: "docs_review" };
  expect(walk(docs, ["revise", "done", "pass"])).toEqual(["docs_update", "docs_review", "create_pr"]);
  expect(nextStage(workflow, { stage: "e2e_verify", route: "test_loop" }, "e2e_verify", "unavailable").stage).toBe("blocked");
});

test("the test loop: fixed and checked in the real environment until it passes, reviewed once, review fixes never go back to it", () => {
  const state: FlowState = { stage: "e2e_verify" };
  expect(walk(state, ["fail", "substantive_logic_change", "fail", "other_change", "pass"]))
    .toEqual(["test_fix", "e2e_verify", "test_fix", "e2e_verify", "code_review"]);
  expect(state.route).toBe("test_loop");
  expect(nextStage(workflow, { stage: "e2e_verify", route: "test_loop" }, "e2e_verify", "unavailable").stage).toBe("blocked");
  expect(walk(state, ["high_severity", "done", "pass"])).toEqual(["review_fix", "code_review", "docs_update"]);
  expect(state.route).toBeUndefined();
});

test("reworks and events use developer evidence and rerun only the remaining review and environment stages", () => {
  const bug: FlowState = { stage: "merge_approval" };
  bug.stage = startRework(workflow, bug, "bug_reported", workflow.events!.bug_reported, "merge_approval");
  expect(bug.stage).toBe("test_fix");
  expect(walk(bug, ["substantive_logic_change", "pass", "pass"]))
    .toEqual(["e2e_verify", "code_review", "docs_update"]);
  const ci: FlowState = { stage: "merge" };
  expect(rework(ci, "ci_failed")).toBe("test_fix");
  expect(ci.recheck?.then).toEqual({ after: "e2e_verify" });
  const late: FlowState = { stage: "docs_update" };
  rework(late, "code_changed", "redo");
  expect(late.stage).toBe("e2e_verify");
  expect(walk(late, ["pass", "pass"])).toEqual(["code_review", "docs_update"]);
  const atPr: FlowState = { stage: "create_pr" };
  rework(atPr, "code_changed", "redo");
  expect(walk(atPr, ["pass", "pass", "done", "pass"]))
    .toEqual(["code_review", "docs_update", "docs_review", "create_pr"]);
  const nested: FlowState = { stage: "create_pr" };
  rework(nested, "code_changed", "redo");
  expect(walk(nested, ["fail", "substantive_logic_change", "pass", "pass", "done", "pass"]))
    .toEqual(["test_fix", "e2e_verify", "code_review", "docs_update", "docs_review", "create_pr"]);
  const conflict: FlowState = { stage: "code_review" };
  rework(conflict, "main_conflict");
  expect(walk(conflict, ["done", "pass"])).toEqual(["e2e_verify", "code_review"]);
  const stale: FlowState = { stage: "code_review", route: "test_loop" };
  rework(stale, "unit_failed_after_review");
  expect(stale.stage).toBe("test_fix");
  expect(walk(stale, ["substantive_logic_change", "pass"])).toEqual(["e2e_verify", "code_review"]);
  expect(reworkRule(workflow, "docs_update", "ci_failed")).toBeUndefined();
  expect(reworkRule(workflow, "spec", "bug_reported")).toBeUndefined();
  expect(reworkRule(workflow, "docs_update", "code_changed", "ignore")).toBeUndefined();
});

test("where the user's bug, a change to land and a requirement change may be raised, and where they go, is the table's", () => {
  expect(acceptedAt(workflow, { stage: "implement" }, "bug_reported")).toBe(false);
  expect(acceptedAt(workflow, { stage: "e2e_verify" }, "change_landed")).toBe(true);
  expect(acceptedAt(workflow, { stage: "code_review" }, "bug_reported")).toBe(true);
  expect(acceptedAt(workflow, { stage: "code_review", route: "test_loop" }, "bug_reported")).toBe(true);
  expect(acceptedAt(workflow, { stage: "implement" }, "change_requested")).toBe(true);
  expect(workflow.events!.change_requested.write_up).toBe("change_proposal");
  expect(workflow.stages.merge_approval.on.fix_requested).toEqual({ event: "bug_reported" });
  expect(workflow.stages.change_approval.on.change_rejected).toBe("back");
  // A landed change goes the bug's way.
  const landed: FlowState = { stage: "docs_update" };
  landed.stage = startRework(workflow, landed, "change_landed", workflow.events!.change_landed, "docs_update");
  expect(landed).toMatchObject({ stage: "test_fix", route: "test_loop", recheck: { stages: ["e2e_verify"] } });
  expect(() => checkWorkflow({ ...workflow, stages: { ...workflow.stages, merge_approval: { ...workflow.stages.merge_approval, on: { fix_requested: { event: "bug_reportd" } } } } })).toThrow("records unknown event bug_reportd");
  // A file without them (an older workflow) is refused when read, not left to misbehave.
  const { change_requested, ...withoutChange } = workflow.events!;
  expect(() => checkWorkflow({ ...workflow, events: withoutChange })).toThrow("change_requested");
  expect(() => checkWorkflow({ ...workflow, stages: { ...workflow.stages, report: { ...workflow.stages.report, next: "back" } } })).toThrow("only an approval's decision may");
});

test("Runs started before the table keep their test loop", () => {
  const old: FlowState = { stage: "test_fix", test_loop: true };
  upgrade(old);
  expect(old).toEqual({ stage: "test_fix", route: "test_loop", route_until: "docs_update", recheck: { trigger: "e2e_verify.fail", stages: ["e2e_verify"], then: { after: "e2e_verify" } } });
  const reviewing: FlowState = { stage: "review_fix", review_after_tests: true };
  upgrade(reviewing);
  expect(walk(reviewing, ["done", "pass"])).toEqual(["code_review", "docs_update"]);
});

test("the published light and fast modes: light walks the standard path, fast goes from the code to its review to the PR", () => {
  const published = readWorkflow(publishedWorkflow()) as any;
  expect(published.development_modes.light).toMatchObject({ omit_stages: ["spec_review", "plan_review", "docs_review"], documents: "light" });
  expect(published.development_modes.fast).toMatchObject({ omit_stages: ["spec_review", "plan_review", "e2e_verify", "docs_update", "docs_review"],
    documents: "note", owners: { spec: "RD", plan: "RD" }, approval: "auto", code_review: { later_rounds: "one_reviewer" } });
  const at = (mode: string, stage: string, route?: string): FlowState =>
    ({ stage, development_mode: mode, development_profile: { omit_stages: [...published.development_modes[mode].omit_stages], workflow_sha256: "frozen" }, ...(route ? { route } : {}) });
  for (const [stage, outcome, next] of [["spec", "done", "issue"], ["plan", "done", "implementation_approval"], ["implement", "done", "e2e_verify"], ["e2e_verify", "pass", "code_review"], ["code_review", "pass", "docs_update"], ["docs_update", "done", "create_pr"]])
    expect(nextStage(published, at("light", stage), stage, outcome).stage).toBe(next);
  // Fast: no real-environment check, a code review, no documents stage.
  for (const [stage, outcome, next] of [["spec", "done", "issue"], ["plan", "done", "implementation_approval"], ["implement", "done", "code_review"], ["code_review", "pass", "create_pr"], ["create_pr", "done", "report"]])
    expect(nextStage(published, at("fast", stage), stage, outcome).stage).toBe(next);
  // A repair in the fast mode's test loop (a failed PR check) comes back through the review to the PR, with the loop's route cleared.
  const loop = at("fast", "test_fix", "test_loop"); loop.route_until = "docs_update";
  expect(nextStage(published, loop, "test_fix", "substantive_logic_change").stage).toBe("code_review");
  expect(nextStage(published, loop, "code_review", "pass").stage).toBe("create_pr");
  expect(loop.route).toBeUndefined();
});

test("the agent a stage's split-off work goes to: the role's, one named for the stage, or none", async () => {
  const { stageSubagent } = await import("../scripts/workflow-agents");
  const published = readWorkflow(publishedWorkflow()) as any;
  // The published workflow names one for each stage that gives work away: research for the documents on the stronger
  // models, development and the two repairs on the lighter ones.
  for (const stage of ["spec", "plan", "change_proposal"]) expect(stageSubagent(published, stage)).toEqual({ provider: "codex", model: "sol", fallback: { provider: "claude", model: "opus" } });
  const codexThenSonnet = { provider: "codex", model: "luna", fallback: { provider: "claude", model: "sonnet" } };
  for (const stage of ["implement", "review_fix", "test_fix"]) expect(stageSubagent(published, stage)).toEqual(codexThenSonnet);
  // Stages not named (QA among them: it can be named, and is not by default), and roles that give no work away, name nobody.
  for (const stage of ["e2e_verify", "docs_update", "code_review", "merge", "spec_review", "create_pr"]) expect(stageSubagent(published, stage)).toBeUndefined();
  const withQa = { ...published, agents: { ...published.agents, RD: { ...published.agents.RD, subagents: { ...published.agents.RD.subagents, e2e_verify: { provider: "codex", model: "luna" } } } } };
  expect(stageSubagent(withQa, "e2e_verify")).toEqual({ provider: "codex", model: "luna" });
  // Each stage has its own: changing one leaves the others; a role-wide "subagent" stands for the stages not named.
  const custom = { ...published, agents: { ...published.agents,
    RD: { ...published.agents.RD, subagent: { provider: "claude", model: "haiku" }, subagents: { implement: codexThenSonnet, test_fix: { provider: "codex", model: "luna" } } },
    PM: { ...published.agents.PM, subagents: undefined } } };
  expect(stageSubagent(custom, "test_fix")).toEqual({ provider: "codex", model: "luna" });
  expect(stageSubagent(custom, "implement")).toEqual(codexThenSonnet);
  expect(stageSubagent(custom, "review_fix")).toEqual({ provider: "claude", model: "haiku" });
  expect(stageSubagent(custom, "spec")).toBeUndefined();
  // A setting that names no usable agent is refused, not guessed at.
  const broken = { ...published, agents: { ...published.agents, RD: { ...published.agents.RD, subagents: { implement: { provider: "gemini", model: "x" } } } } };
  expect(() => stageSubagent(broken, "implement")).toThrow("the sub-agent setting for implement is invalid");
  // Both mistakes are caught when the workflow is read: a setting no agent can be made of, and one for a stage that is not the agent's.
  expect(() => checkWorkflow(broken)).toThrow("RD sub-agent for implement is invalid");
  expect(() => checkWorkflow({ ...published, agents: { ...published.agents, RD: { ...published.agents.RD, subagents: { implemnt: codexThenSonnet } } } })).toThrow("RD names a sub-agent for implemnt, which is not a stage");
  expect(() => checkWorkflow(published)).not.toThrow();
  // A role's own fallback is checked the same way.
  expect(() => checkWorkflow({ ...published, agents: { ...published.agents, Expert: { ...published.agents.Expert, fallback: { provider: "codex" } } } })).toThrow("Expert fallback is invalid");
  expect(() => checkWorkflow({ ...published, agents: { ...published.agents, Expert: { ...published.agents.Expert, fallback: { provider: "claude", model: "opus" } } } })).toThrow("Expert fallback is invalid");
});

test("frozen development profiles prune only configured stages, independently of the test-loop route", () => {
  const profiles = {
    full: { omit_stages: [] },
    standard: { omit_stages: ["spec_review", "plan_review", "docs_review"] },
    light: { omit_stages: ["spec_review", "plan_review", "docs_review", "e2e_verify"] },
    fast: { omit_stages: ["spec_review", "plan_review", "docs_review", "e2e_verify", "code_review"] },
  };
  const configured = { ...workflow, development_modes: profiles };
  const state = (name: keyof typeof profiles, stage: string, route?: string): FlowState =>
    ({ stage, development_mode: name, development_profile: { omit_stages: [...profiles[name].omit_stages], workflow_sha256: "frozen" }, ...(route ? { route } : {}) });
  expect(nextStage(configured, { stage: "spec" }, "spec", "done").stage).toBe("spec_review"); // old Run remains full
  expect(nextStage(configured, state("full", "spec"), "spec", "done").stage).toBe("spec_review");
  expect(nextStage(configured, state("standard", "spec"), "spec", "done").stage).toBe("issue");
  expect(nextStage(configured, state("standard", "plan"), "plan", "done").stage).toBe("implementation_approval");
  expect(nextStage(configured, state("standard", "implement"), "implement", "done").stage).toBe("e2e_verify");
  expect(nextStage(configured, state("light", "implement"), "implement", "done").stage).toBe("code_review");
  expect(nextStage(configured, state("light", "code_review"), "code_review", "pass").stage).toBe("docs_update");
  expect(nextStage(configured, state("fast", "implement"), "implement", "done").stage).toBe("docs_update");
  const loop = state("light", "test_fix", "test_loop");
  loop.route_until = "docs_update";
  expect(nextStage(configured, loop, "test_fix", "substantive_logic_change").stage).toBe("code_review");
  expect(nextStage(configured, loop, "code_review", "pass").stage).toBe("docs_update");
  expect(loop.route).toBeUndefined(); // reaching docs_update resets routing
  const changedConfig = { ...configured, development_modes: { ...profiles, fast: { omit_stages: [] } } };
  expect(nextStage(changedConfig, state("fast", "implement"), "implement", "done").stage).toBe("docs_update");
});

test("agent decisions are authoritative without read-list policing; missing conclusions require an agent, not a default route", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-flow-decide-"));
  const fake = join(dir, "judge");
  writeFileSync(fake, `#!/bin/sh\ncat > /dev/null\n[ -z "$CALLS" ] || echo call >> "$CALLS"\necho "$ANSWER"\n`); chmodSync(fake, 0o755);
  const point = decisionPoint(workflow, "docs_update", "code_changed");
  // The stand-in judge every other test uses is put back afterwards.
  const original = process.env.ORCA_WORKFLOW_JUDGE_BIN;
  const restore = () => { if (original === undefined) delete process.env.ORCA_WORKFLOW_JUDGE_BIN; else process.env.ORCA_WORKFLOW_JUDGE_BIN = original; delete process.env.ANSWER; delete process.env.CALLS; };
  const ask = (answer: object, mustRead?: string[]) => {
    process.env.ORCA_WORKFLOW_JUDGE_BIN = fake; process.env.ANSWER = JSON.stringify({ result: JSON.stringify(answer) });
    try { return decide<any>(point, "task", { "a.ts": "diff" }, {}, { answerOf: raw => raw.decision, mustRead }); }
    finally { restore(); }
  };
  expect(ask({ decision: "ignore", reason: "a log" })).toMatchObject({ answer: "ignore", action: "continue", fallback: false });
  expect(() => ask({ decision: "skip it" })).toThrow("agent decision");
  expect(() => ask({})).toThrow("agent decision");
  expect(ask({ decision: "ignore", read: [] }, ["a.ts"])).toMatchObject({ answer: "ignore", fallback: false });
  const calls = join(dir, "calls.log"); writeFileSync(calls, ""); process.env.CALLS = calls;
  expect(ask({ decision: "redo", read: [] }, ["a.ts"])).toMatchObject({ answer: "redo", fallback: false });
  expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
  expect(ask({ decision: "review_changes", read: ["a.ts"] }, ["a.ts"])).toMatchObject({ action: "review_this_change" });
  // Points used in several stages live in defaults; others under their stage.
  expect(decisionPoint(workflow, undefined, "reach").default).toBe("all");
  expect(decisionPoint(workflow, "change_approval", "small_change").default).toBe("not_small");
  expect(() => decisionPoint(workflow, "report", "small_change")).toThrow("no decision point");
  process.env.ORCA_WORKFLOW_JUDGE_BIN = fake; process.env.ANSWER = JSON.stringify({ result: JSON.stringify({ files: { "a.ts": "formatting", "b.ts": "code", "c.ts": "code" } }) });
  try {
    const each = decideEach<any>(decisionPoint(workflow, "create_pr", "shipped_difference"), "task", {}, {}, { items: ["a.ts", "b.ts"], answersOf: raw => raw.files });
    expect(each.answers).toEqual({ "a.ts": "formatting", "b.ts": "code" });
    expect(each.action("formatting")).toBe("accept");
    expect(each.default).toBe("code");
  } finally { restore(); }
});

test("the published workflow leaves RD alone on auto; other values and auto on any other role are refused", () => {
  const published = readWorkflow(publishedWorkflow()) as any;
  expect(published.agents.RD.provider).toBe("auto");
  expect(Object.entries(published.agents).filter(([, agent]: [string, any]) => agent.provider === "auto").map(([role]) => role)).toEqual(["RD"]);
  expect(() => checkWorkflow(published)).not.toThrow();
  const withRd = (provider: string) => ({ ...published, agents: { ...published.agents, RD: { ...published.agents.RD, provider } } });
  expect(() => checkWorkflow(withRd("claude"))).not.toThrow();
  expect(() => checkWorkflow(withRd("gpt"))).toThrow("RD provider is invalid");
  expect(() => checkWorkflow({ ...published, agents: { ...published.agents, PM: { ...published.agents.PM, provider: "auto" } } })).toThrow("PM provider is invalid");
});
