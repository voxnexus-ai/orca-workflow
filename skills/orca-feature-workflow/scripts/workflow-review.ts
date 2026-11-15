import { readFileSync } from "node:fs";
import { workflowOf } from "./workflow-flow";

export const reviewStages = ["spec_review", "plan_review", "docs_review"];

export function reviewSettings(
  config: { review_agents?: Record<string, number>; review_models?: Record<string, string[]> },
  state: { workflow_path?: string; workflow_source?: string; reviews?: Record<string, Array<{ reviewer: string }>> },
  stage: string,
  output: string,
) {
  const workflow = Bun.YAML.parse(readFileSync(workflowOf(state), "utf8")) as any;
  const completed = new Set((state.reviews?.[output] ?? []).map(review => review.reviewer)).size;
  const configured = config.review_agents?.[stage] ?? workflow.stages?.[stage]?.reviewer?.min_agents ?? workflow.defaults?.reviewer?.min_agents ?? 1;
  const minimum = Number(configured);
  if (!Number.isInteger(minimum) || minimum < 1 || minimum > 8) throw new Error(`${stage} reviewer count must be 1..8`);
  const models = config.review_models?.[stage] ?? [];
  const model = models[completed] ?? models[models.length - 1] ?? workflow.stages?.[stage]?.reviewer?.model ?? workflow.defaults?.reviewer?.model ?? undefined;
  if (model !== undefined && (typeof model !== "string" || !/^[A-Za-z0-9._-]+$/.test(model))) throw new Error(`${stage} model name is invalid`);
  return { minimum, completed, model: model as string | undefined };
}

// Review rounds and their limits. A round is a verdict that sent the work back; a pass starts over.
const REWORK = new Set(["revise", "spec_change", "high_severity", "supplement"]);
export const waivableReviews = ["spec_review", "plan_review", "docs_review"]; // past the limit: one last fix, then move on
export const haltingReviews = ["code_review"]; // past the limit: stop and ask the user

export function reviewRounds(history: Array<{ from?: string; outcome?: string }> | undefined, stage: string) {
  let rounds = 0;
  for (const entry of history ?? []) {
    if (entry.from !== stage) continue;
    if (entry.outcome === "pass") rounds = 0;
    else if (REWORK.has(entry.outcome ?? "")) rounds++;
  }
  return rounds;
}

export function reviewLimit(workflow: any, runner: { review_limits?: Record<string, number> } | undefined, stage: string) {
  const value = runner?.review_limits?.[stage] ?? workflow?.defaults?.review_limits?.[stage];
  return Number.isInteger(value) && value > 0 ? value as number : undefined;
}
