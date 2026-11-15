import { isDevelopmentStageEnabled, legacyUnitTarget, type FlowState } from "./workflow-flow";

// The main line a Run can be sent back along, in order, and the stages it can be sent back to.
export const BACK_ORDER = ["spec", "spec_review", "issue", "plan", "plan_review", "implementation_approval", "implement", "unit_verify", "e2e_verify", "test_fix",
  "test_acceptance", "tr_recovery", "code_review", "review_fix", "docs_update", "docs_review", "create_pr", "report", "merge_approval", "merge"];
export const BACK_TARGETS = new Set(["spec", "plan", "implement", "test_fix", "e2e_verify", "docs_update", "create_pr"]);

type BackState = FlowState & { history?: Array<{ from: string; to: string }>; artifacts?: Record<string, unknown> };
export function validateBackTarget(state: BackState, requested: string, config: { stages: Record<string, unknown> }) {
  const target = requested === "unit_verify" ? legacyUnitTarget(state, "rework")
    : ["test_acceptance", "tr_recovery"].includes(requested) && !config.stages[requested] ? "e2e_verify" : requested;
  const blockedAt = state.stage === "blocked" ? [...(state.history ?? [])].reverse().find(x => x.to === "blocked")?.from : undefined;
  const origin = blockedAt ?? state.stage, order = BACK_ORDER.indexOf(origin), to = BACK_ORDER.indexOf(target);
  const implement = BACK_ORDER.indexOf("implement");
  const valid = [...new Set([...BACK_TARGETS, ...(blockedAt ? [blockedAt] : [])])].filter(name => isDevelopmentStageEnabled(state, name) &&
    (name === blockedAt || BACK_ORDER.indexOf(name) < order) &&
    !(state.artifacts?.approval && BACK_ORDER.indexOf(name) < implement && order >= implement));
  const hint = `valid back targets: ${valid.join(", ") || "none"}. ` +
    (blockedAt && valid.includes(blockedAt) ? `To retry the blocked work, use decide --action back --target-stage ${blockedAt} and put repair instructions in --reason and verification scope in --verify; pending means queued, not dispatched. ` : "") +
    "To change an approved Spec or Plan, record a requirement change (change).";
  if (state.stage === "blocked" && !blockedAt) throw new Error(`the blocked Run has no record of the stage that blocked it; ${hint}`);
  if (!isDevelopmentStageEnabled(state, target)) throw new Error(`back target ${target} is omitted by this Run's development mode; ${hint}`);
  if (order < 0) throw new Error(`the Run at ${origin} cannot be sent back; ${hint}`);
  if (!(blockedAt && target === blockedAt) && (to < 0 || !BACK_TARGETS.has(target) || to >= order))
    throw new Error(`back goes to an earlier stage or to ${blockedAt ?? "the blocked stage"}, where it blocked; the Run is at ${origin}; ${hint}`);
  if (state.artifacts?.approval && to < implement && order >= implement)
    throw new Error(`the user approved implementation; record a requirement change (change) instead; ${hint}`);
  return { target, blockedAt, to };
}
