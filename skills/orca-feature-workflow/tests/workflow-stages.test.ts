import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { outcomes, outputs } from "../scripts/workflow-stages";
import { nextStage } from "../scripts/workflow-flow";

const workflow = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8")) as any;
const known = new Set([...Object.keys(workflow.stages), ...workflow.terminal_states]);

// A hand-in the runner accepts must lead somewhere: rules added one at a time must not leave a Run
// with an accepted outcome the workflow has no next step for, or an artifact the controller refuses.
test("every outcome the runner accepts has a next step in workflow.yaml", () => {
  const deadEnds: string[] = [];
  for (const [stage, list] of Object.entries(outcomes)) {
    const config = workflow.stages[stage];
    if (!config) { deadEnds.push(`${stage}: not in workflow.yaml`); continue; }
    // In either mode, and whether or not checks are being run again.
    for (const outcome of list) for (const route of [undefined, "test_loop"]) for (const recheck of [undefined, { trigger: "t", stages: ["unit_verify"], then: { after: "unit_verify" } }]) {
      let target: string | undefined;
      try { target = nextStage(workflow, { stage, route, recheck: recheck && { ...recheck } }, stage, outcome).stage; } catch { /* none */ }
      if (!target || !known.has(target)) deadEnds.push(`${stage} ${outcome}${route ? ` (${route})` : ""}`);
    }
  }
  expect(deadEnds).toEqual([]);
});

test("every artifact the runner records for a stage is one workflow.yaml lets that stage produce", () => {
  const refused: string[] = [];
  for (const [stage, keys] of Object.entries(outputs)) {
    const config = workflow.stages[stage] ?? {};
    const produced = [config.output, ...(config.outputs ?? [])].filter(Boolean);
    for (const key of keys) if (!produced.includes(key)) refused.push(`${stage} ${key}`);
  }
  expect(refused).toEqual([]);
});

test("every stage the runner dispatches to a worker accepts some outcome", () => {
  const stages = Object.entries(workflow.stages).filter(([, config]: any) => !["approval", "user_question", "linked_issue"].includes(config.type)).map(([name]) => name);
  expect(stages.filter(stage => !outcomes[stage]?.length)).toEqual([]);
});
