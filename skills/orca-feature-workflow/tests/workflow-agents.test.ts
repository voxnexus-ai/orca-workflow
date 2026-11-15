import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codexModel, resolveRdAgent, stageAgent, stageOwner, workerRole, reusableRole, rolesReleasedAfter } from "../scripts/workflow-agents";

const workflow = Bun.YAML.parse(await Bun.file(resolve(import.meta.dir, "../workflow.yaml")).text());

test("a Codex family name means the newest available model of that family; a full name is kept", () => {
  const cache = join(mkdtempSync(join(tmpdir(), "codex-models-")), "models_cache.json");
  writeFileSync(cache, JSON.stringify({ models: [
    { slug: "gpt-7-sol", visibility: "hide", priority: 1 },
    { slug: "gpt-6-astra", visibility: "list", priority: 2 },
    { slug: "gpt-6-sol", visibility: "list", priority: 3 },
    { slug: "gpt-5.6-sol", visibility: "list", priority: 5 },
  ] }));
  expect(codexModel("sol", cache)).toBe("gpt-6-sol");
  expect(codexModel("astra", cache)).toBe("gpt-6-astra");
  expect(codexModel("gpt-5.6-sol", cache)).toBe("gpt-5.6-sol");
  expect(() => codexModel("terra", cache)).toThrow("no Codex model of family");
  expect(codexModel("sol", join(cache, "..", "missing.json"))).toBeUndefined();
});

test("role owners use one provider and model across the stages they reuse", () => {
  const cache = join(mkdtempSync(join(tmpdir(), "codex-home-")), "models_cache.json");
  writeFileSync(cache, JSON.stringify({ models: [{ slug: "gpt-6-astra", priority: 2 }, { slug: "gpt-6-sol", priority: 3 }] }));
  process.env.CODEX_HOME = join(cache, "..");
  const pick = (stage: string) => stageAgent(workflow, {}, stage);
  expect(pick("spec")).toEqual({ agent: "claude", model: "opus" });
  expect(pick("plan")).toEqual({ agent: "claude", model: "opus" });
  expect(pick("spec_review")).toEqual({ agent: "codex", model: "gpt-6-astra" });
  expect(pick("plan_review")).toEqual({ agent: "codex", model: "gpt-6-astra" });
  for (const stage of ["change_proposal", "docs_update"]) expect(pick(stage)).toEqual({ agent: "claude", model: "opus" });
  expect(pick("docs_review")).toEqual({ agent: "codex", model: "gpt-6-astra" });
  for (const stage of ["implement", "review_fix", "e2e_verify", "test_fix", "merge", "code_review"]) expect(pick(stage)).toEqual({ agent: "claude", model: "opus" });
  for (const stage of ["create_pr", "report"]) expect(pick(stage)).toEqual({ agent: "codex", model: "gpt-6-sol" });
  // The Expert runs on Claude Fable and, while Claude cannot run, on its own fallback (Codex Astra), not the shared one (Sol);
  // a role without its own fallback still takes the shared one.
  expect(pick("expert")).toEqual({ agent: "claude", model: "fable" });
  expect(stageAgent(workflow, {}, "expert", agent => agent === "claude")).toEqual({ agent: "codex", model: "gpt-6-astra", fallback: true });
  expect(stageAgent(workflow, {}, "spec", agent => agent === "claude")).toEqual({ agent: "codex", model: "gpt-6-sol", fallback: true });
  // --worker-agent still puts every stage on one agent.
  expect(stageAgent(workflow, { worker_agent: "codex" }, "implement")).toEqual({ agent: "codex", model: "gpt-6-sol" });
  delete process.env.CODEX_HOME;
});

test("stage ownership comes from the agent's stage list", () => {
  expect(stageOwner(workflow, "code_review").role).toBe("RD");
  expect(stageOwner(workflow, "test_fix").role).toBe("RD");
  expect(stageOwner(workflow, "research").role).toBe("Research");
  const changed = structuredClone(workflow);
  changed.agents.RD.stages = changed.agents.RD.stages.filter((stage: string) => stage !== "code_review");
  changed.agents.DR.stages.push("code_review");
  changed.agents.DR.provider = "claude";
  changed.agents.DR.model = "fable";
  expect(stageAgent(changed, {}, "code_review")).toEqual({ agent: "claude", model: "fable" });
  changed.agents.RD.stages.push("code_review");
  expect(() => stageOwner(changed, "code_review")).toThrow("exactly one configured agent");
});

test("configured roles reuse the requested sessions and keep independent stages separate", () => {
  for (const stage of ["spec", "plan", "change_proposal", "docs_update"]) expect(workerRole(workflow, stage)).toBe("PM");
  for (const stage of ["spec_review", "plan_review", "docs_review"]) expect(workerRole(workflow, stage)).toBe("DR");
  for (const stage of ["implement", "review_fix", "merge"]) expect(workerRole(workflow, stage)).toBe("RD");
  expect(workerRole(workflow, "test_fix")).toBe("QA");
  for (const stage of ["create_pr", "report"]) expect(workerRole(workflow, stage)).toBe("Maintainer");
  expect(workerRole(workflow, "e2e_verify")).toBe("QA");
  expect(workerRole(workflow, "code_review")).toBe("CR");
  for (const stage of ["spec", "spec_review", "implement", "create_pr"]) expect(reusableRole(workflow, stage)).toBe(workerRole(workflow, stage));
  expect(reusableRole(workflow, "e2e_verify")).toBe("RD");
  expect(reusableRole(workflow, "code_review")).toBe("RD");
  expect(rolesReleasedAfter(workflow, "e2e_verify", "pass")).toEqual([]);
});

test("RD, CR, and QA keep their stages while sharing the implementation session", () => {
  for (const stage of ["implement", "review_fix", "code_review", "e2e_verify", "test_fix", "merge"])
    expect(reusableRole(workflow, stage)).toBe("RD");
  expect(workerRole(workflow, "code_review")).toBe("CR");
  expect(workerRole(workflow, "e2e_verify")).toBe("QA");
});

test("only RD may be auto: it takes the Run's choice, Claude on RD's model or Codex on the shared one, and other roles keep theirs", () => {
  const cache = join(mkdtempSync(join(tmpdir(), "codex-home-")), "models_cache.json");
  writeFileSync(cache, JSON.stringify({ models: [{ slug: "gpt-6-astra", priority: 2 }, { slug: "gpt-6-sol", priority: 3 }] }));
  process.env.CODEX_HOME = join(cache, "..");
  expect(workflow.agents.RD.provider).toBe("auto");
  const codex = resolveRdAgent(workflow, "codex"), claude = resolveRdAgent(workflow, "claude");
  for (const stage of ["implement", "review_fix", "code_review", "e2e_verify", "test_fix", "merge"]) {
    expect(stageAgent(codex, {}, stage)).toEqual({ agent: "codex", model: "gpt-6-sol" });
    expect(stageAgent(claude, {}, stage)).toEqual({ agent: "claude", model: "opus" });
    // Not resolved (an old Run, or a reader without the Run's choice): Claude, as before.
    expect(stageAgent(workflow, {}, stage)).toEqual({ agent: "claude", model: "opus" });
  }
  // Codex out of quota: Claude on RD's own model.
  expect(stageAgent(codex, {}, "implement", agent => agent === "codex")).toEqual({ agent: "claude", model: "opus", fallback: true });
  // Every other role, and RD's sub-agents, stay as written.
  for (const role of Object.keys(workflow.agents).filter(role => role !== "RD")) expect(codex.agents[role]).toEqual(workflow.agents[role]);
  expect(codex.agents.RD.subagents).toEqual(workflow.agents.RD.subagents);
  // A provider written in, and --worker-agent, win over the choice.
  const written = structuredClone(workflow); written.agents.RD.provider = "codex"; written.agents.RD.model = "sol";
  expect(resolveRdAgent(written, "claude")).toBe(written);
  expect(stageAgent(resolveRdAgent(workflow, "claude"), { worker_agent: "codex" }, "implement")).toEqual({ agent: "codex", model: "gpt-6-sol" });
  // auto belongs to RD alone.
  const other = structuredClone(workflow); other.agents.DR.provider = "auto";
  expect(() => stageOwner(other, "spec_review")).toThrow("DR provider is invalid");
  delete process.env.CODEX_HOME;
});
