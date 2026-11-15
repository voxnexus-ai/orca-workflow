import { nextStage, type FlowState, type Workflow } from "./workflow-flow";

type MergeGateState = FlowState & {
  merge_preauthorization?: Record<string, unknown>;
  change_request?: { from?: string };
};

// Follow the same success edges and frozen omissions as the controller, on a copy:
// resolving a recheck may consume route state, and status must remain read-only.
function gatesFrom(workflow: Workflow, input: MergeGateState, start: string, includeStart = true): string[] {
  const state = structuredClone(input), gates: string[] = [], seen = new Set<string>();
  let stage = start, first = true;
  while (!["complete", "cancelled"].includes(stage)) {
    if (seen.has(stage)) throw new Error(`workflow loops while finding merge gates at ${stage}`);
    seen.add(stage);
    if (stage === "merge") return [...gates, "merge"];
    if (stage === "merge_approval") return [...gates, ...(includeStart || !first ? [stage] : []), "CI", "merge"];
    if ((includeStart || !first) && !state.development_profile?.omit_stages.includes(stage)) gates.push(stage);
    first = false;
    const definition = workflow.stages[stage];
    if (!definition) break;
    const outcome = stage === "implementation_approval" ? "approved" : stage === "change_approval" ? "change_develop" :
      definition.on?.pass ? "pass" : "done";
    // Paused/clarification states have no success edge until a decision is made.
    if (!definition.next && !definition.on?.[outcome]) break;
    stage = nextStage(workflow, state, stage, outcome).stage;
    state.stage = stage;
  }
  return gates;
}

/** A description only; it never edits the workflow or Run state. */
export function mergeGateStatus(workflow: Workflow, state: MergeGateState) {
  const preauthorization = state.merge_preauthorization ?? null;
  const common = { ...(preauthorization ? { message: "已保存授权、尚未满足合入条件" } : {}), preauthorization };
  if (["change_approval", "change_proposal"].includes(state.stage)) {
    const approved = structuredClone(state);
    delete approved.route; delete approved.route_until; delete approved.recheck;
    return { ...common, branches: [
      { decision: "批准变更", stages: gatesFrom(workflow, approved, "implement") },
      { decision: "不改", stages: state.change_request?.from ? gatesFrom(workflow, state, state.change_request.from) : ["back"] },
    ] };
  }
  return { ...common, gates: gatesFrom(workflow, state, state.stage, false) };
}
