// Reads workflow.yaml, the one table of stages, and says where a Run goes: each stage's next, what each outcome leads
// to (a stage, or a fix and the checks to run again), and the outside agent's decision points. A Run follows the
// published file, so Runs already started follow the latest rules; the copy kept when it started is only a record.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { judge } from "./workflow-judge";

export type Workflow = { schema_version: number; entry: string; terminal_states: string[]; artifacts: Record<string, string>; defaults?: any; agents?: any; workers?: any;
  stages: Record<string, any>; events?: Record<string, any>; development_modes?: Record<string, { omit_stages: string[] }> };
// Where the Run continues once the checks have run again: after a stage (its next) or from a stage (that stage).
type Continue = { after?: string; from?: string };
// What the Run state keeps: the mode (absent: standard) and the checks still to run again after a rework, with where it goes on.
export type Recheck = { trigger: string; stages: string[]; then: Continue };
export type FlowState = { stage: string; route?: string; route_until?: string; recheck?: Recheck; test_loop?: boolean; review_after_tests?: boolean;
  development_mode?: string; development_profile?: { omit_stages: string[]; workflow_sha256?: string } };

// The selected profile is copied into the Run at creation. A Run without one predates modes and follows the full table.
export const developmentOmissions = (state: FlowState): Set<string> => new Set(state.development_profile?.omit_stages ?? []);
export const activeDevelopmentProfile = (_workflow: Workflow, state: FlowState): { omit_stages: string[] } =>
  state.development_profile ?? { omit_stages: [] };
export const isDevelopmentStageEnabled = (state: FlowState, stage: string): boolean => !developmentOmissions(state).has(stage);
export function routeDevelopmentStage(workflow: Workflow, state: FlowState, target: string): string {
  const omitted = developmentOmissions(state), seen = new Set<string>();
  let stage = retiredTestTarget(workflow, target);
  while (omitted.has(stage)) {
    if (seen.has(stage)) throw new Error(`development profile loops at ${stage}`);
    seen.add(stage);
    if (state.route_until === stage) { delete state.route; delete state.route_until; }
    const direct = nextOf(workflow, state, stage);
    const passed = perMode(workflow.stages[stage]?.on?.pass ?? workflow.stages[stage]?.on?.done, state);
    const target = direct ?? passed;
    if (typeof target !== "string" || target === "next") throw new Error(`omitted stage ${stage} has no direct pass continuation`);
    stage = retiredTestTarget(workflow, target);
  }
  if (state.route_until === stage) { delete state.route; delete state.route_until; }
  return stage;
}

// Runs started before TR removal can still hold an old stage name in a frozen profile or recheck.
// The old recovery work is verified by QA when that stage is enabled; no replacement TR Task is created.
const retiredTestTarget = (workflow: Workflow, stage: string): string =>
  !workflow.stages.test_acceptance && stage === "test_acceptance" ? "docs_update"
    : !workflow.stages.tr_recovery && stage === "tr_recovery" ? "e2e_verify" : stage;

export const publishedWorkflow = () => process.env.ORCA_WORKFLOW_FILE || resolve(import.meta.dir, "..", "workflow.yaml");
// The file a Run follows: the published one, or the file it was started from with --workflow (kept as workflow_source).
export const workflowOf = (state: { workflow_source?: string }) => state.workflow_source ?? publishedWorkflow();
export function readWorkflow(path: string): Workflow {
  const workflow = Bun.YAML.parse(readFileSync(path, "utf8")) as Workflow;
  if (workflow?.schema_version !== 3 || !workflow.stages || !workflow.artifacts) throw new Error(`expected workflow schema_version: 3 in ${path}`);
  return workflow;
}

// A value written per mode ({standard: …, test_loop: …}) gives the one for the Run's mode.
const perMode = (value: any, state: FlowState) => value && typeof value === "object" && !Array.isArray(value) && ("standard" in value || "test_loop" in value)
  ? value[state.route ?? "standard"] ?? value.standard : value;
export const nextOf = (workflow: Workflow, state: FlowState, stage: string): string | undefined => perMode(workflow.stages[stage]?.next, state);
const isRework = (rule: any) => !!rule && typeof rule === "object" && !Array.isArray(rule) && ("fix" in rule || "recheck" in rule);
const walk = (workflow: Workflow, state: FlowState, then: Continue) => then.from ?? nextOf(workflow, state, then.after!)!;

// Every stage the table names exists, so a typo fails when the file is read, not when a Run reaches it.
export function checkWorkflow(workflow: Workflow) {
  const known = new Set([...Object.keys(workflow.stages), ...workflow.terminal_states]);
  if (!known.has(workflow.entry)) throw new Error(`unknown entry stage ${workflow.entry}`);
  if (workflow.development_modes) {
    const required = ["full", "standard", "light", "fast"];
    if (required.some(name => !Object.hasOwn(workflow.development_modes!, name))) throw new Error("development_modes must define full, standard, light and fast");
    for (const [name, profile] of Object.entries(workflow.development_modes)) {
      if (!Array.isArray(profile?.omit_stages) || new Set(profile.omit_stages).size !== profile.omit_stages.length ||
          profile.omit_stages.some(stage => !workflow.stages[stage])) throw new Error(`development mode ${name} has unknown or duplicate omitted stage`);
      // The mode's other settings are frozen into every Run of it: a wrong one is caught here, not at a Run's first dispatch.
      const settings = profile as any, roles = Object.keys((workflow as any).agents ?? {});
      for (const [stage, role] of Object.entries(settings.owners ?? {}))
        if (!workflow.stages[stage] || !roles.includes(String(role))) throw new Error(`development mode ${name} gives ${stage} to ${role}: an unknown stage or agent`);
      if (settings.approval !== undefined && settings.approval !== "auto") throw new Error(`development mode ${name} has unknown approval ${settings.approval}`);
      if (settings.documents !== undefined && !["light", "note"].includes(settings.documents)) throw new Error(`development mode ${name} has unknown documents ${settings.documents}`);
      if (settings.code_review !== undefined && settings.code_review?.later_rounds !== "one_reviewer") throw new Error(`development mode ${name} has an unknown code_review setting`);
    }
    if (workflow.development_modes.full.omit_stages.length) throw new Error("full development mode cannot omit stages");
  }
  const workerTypes = new Set(["produce", "independent_review", "dispatch_dag", "code_review_double", "repair", "real_environment_verify", "delivery", "notify"]);
  const agents = workflow.agents ?? {};
  const roleConfig = Object.keys(agents).length > 0 &&
    !["default_agent", "models", "planning"].some(key => key in agents) && !Array.isArray(agents.codex);
  if (roleConfig) {
    for (const provider of ["claude", "codex"]) {
      const model = workflow.defaults?.agent_fallback_models?.[provider];
      if (typeof model !== "string" || !/^[A-Za-z0-9._-]+$/.test(model)) throw new Error(`${provider} fallback model name is invalid`);
    }
    const agentStages = new Map<string, string>();
    for (const [agent, config] of Object.entries(workflow.agents ?? {}) as Array<[string, any]>) {
      // RD alone may be "auto": the Run picks claude or codex when it starts (runner.json rd_agent).
      if (config?.provider !== "claude" && config?.provider !== "codex" && !(agent === "RD" && config?.provider === "auto")) throw new Error(`${agent} provider is invalid`);
      // Who the agent gives split-off work to: a wrong name fails when the file is read, not when a Run reaches that stage.
      const usable = (choice: any) => (choice?.provider === "claude" || choice?.provider === "codex") && typeof choice.model === "string" && /^[A-Za-z0-9._-]+$/.test(choice.model) &&
        (choice.fallback === undefined || (choice.fallback?.provider === "claude" || choice.fallback?.provider === "codex") && typeof choice.fallback.model === "string" && /^[A-Za-z0-9._-]+$/.test(choice.fallback.model));
      if (config.fallback !== undefined && (!usable(config.fallback) || config.fallback.provider === config.provider)) throw new Error(`${agent} fallback is invalid: it needs the other provider (claude or codex) and a model name`);
      if (config.subagent !== undefined && !usable(config.subagent)) throw new Error(`${agent} subagent is invalid: it needs provider claude or codex and a model name`);
      for (const [stage, choice] of Object.entries(config.subagents ?? {})) {
        if (!workflow.stages[stage]) throw new Error(`${agent} names a sub-agent for ${stage}, which is not a stage`);
        if (!usable(choice)) throw new Error(`${agent} sub-agent for ${stage} is invalid: it needs provider claude or codex and a model name`);
      }
      if (typeof config.model !== "string" || !/^[A-Za-z0-9._-]+$/.test(config.model)) throw new Error(`${agent} model name is invalid`);
      if (!Array.isArray(config.stages)) throw new Error(`${agent} stages must be a list`);
      for (const stage of config.stages) {
        if (typeof stage !== "string") throw new Error(`${agent} stage name is invalid`);
        if (stage !== "research" && stage !== "expert" && (!workflow.stages[stage] || !workerTypes.has(workflow.stages[stage].type))) throw new Error(`unknown agent stage ${stage}`);
        if (agentStages.has(stage)) throw new Error(`${stage} belongs to more than one agent`);
        agentStages.set(stage, agent);
      }
    }
    for (const [stage, config] of Object.entries(workflow.stages) as Array<[string, any]>)
      if (workerTypes.has(config.type) && !agentStages.has(stage)) throw new Error(`agent missing for ${stage}`);
    if (!agentStages.has("research")) throw new Error("agent missing for research");
    if (workflow.workers) {
      const roles = workflow.workers.labels ?? {};
      for (const [stage, role] of Object.entries(roles)) {
        if (!workflow.stages[stage] || !workerTypes.has(workflow.stages[stage].type)) throw new Error(`unknown worker stage ${stage}`);
        if (typeof role !== "string" || !role.trim()) throw new Error(`worker label missing for ${stage}`);
      }
      const roleNames = new Set(Object.keys(workflow.agents ?? {}));
      for (const role of workflow.workers.reuse ?? []) if (!roleNames.has(role)) throw new Error(`unknown reusable role ${role}`);
      if (workflow.workers.session_groups) throw new Error("session_groups is obsolete; assign shared stages to one agent");
      for (const [stage, outcomes] of Object.entries(workflow.workers.release_after ?? {}) as Array<[string, Record<string, string[]>]>) {
        if (!workflow.stages[stage]) throw new Error(`unknown release stage ${stage}`);
        for (const [outcome, released] of Object.entries(outcomes)) {
          if (!(outcome in (workflow.stages[stage].on ?? {})) && !(workflow.stages[stage].next && ["pass", "done"].includes(outcome))) throw new Error(`unknown outcome ${outcome} for ${stage}`);
          for (const role of released) if (!roleNames.has(role)) throw new Error(`unknown released role ${role}`);
        }
      }
    }
  } else if (workflow.workers) {
    // Existing --workflow files keep the earlier provider lists and stage-to-session mapping.
    const roles = workflow.workers.roles ?? {};
    for (const [stage, config] of Object.entries(workflow.stages) as Array<[string, any]>)
      if (workerTypes.has(config.type) && (typeof roles[stage] !== "string" || !roles[stage].trim())) throw new Error(`worker role missing for ${stage}`);
    for (const [stage, role] of Object.entries(roles)) {
      if (!workflow.stages[stage] || !workerTypes.has(workflow.stages[stage].type)) throw new Error(`unknown worker stage ${stage}`);
      if (typeof role !== "string" || !role.trim()) throw new Error(`worker role missing for ${stage}`);
    }
    const roleNames = new Set(Object.values(roles));
    for (const role of workflow.workers.reuse ?? []) if (!roleNames.has(role)) throw new Error(`unknown reusable role ${role}`);
    for (const [stage, role] of Object.entries(workflow.workers.session_groups ?? {})) {
      if (!workflow.stages[stage] || !workerTypes.has(workflow.stages[stage].type)) throw new Error(`unknown session group stage ${stage}`);
      if (typeof role !== "string" || !roleNames.has(role) || !(workflow.workers.reuse ?? []).includes(role))
        throw new Error(`unknown reusable session role ${role}`);
    }
    for (const [stage, outcomes] of Object.entries(workflow.workers.release_after ?? {}) as Array<[string, Record<string, string[]>]>) {
      if (!workflow.stages[stage]) throw new Error(`unknown release stage ${stage}`);
      for (const [outcome, released] of Object.entries(outcomes)) {
        if (!(outcome in (workflow.stages[stage].on ?? {})) && !(workflow.stages[stage].next && ["pass", "done"].includes(outcome))) throw new Error(`unknown outcome ${outcome} for ${stage}`);
        for (const role of released) if (!roleNames.has(role)) throw new Error(`unknown released role ${role}`);
      }
    }
  }
  const actions = new Set(["next", "continue", "review_this_change", "back"]);
  const names = (value: any): string[] => value === undefined || value === null ? [] : typeof value === "string" ? [value]
    : Array.isArray(value) ? value.flatMap(names) : Object.entries(value).flatMap(([key, inner]) =>
      key === "answers" ? Object.values(inner as object).filter(answer => typeof answer !== "string").flatMap(names)
        : ["judged_by", "default", "must_read", "mode", "event"].includes(key) ? [] : names(inner));
  const rules = [...Object.entries(workflow.stages).map(([name, stage]) => [name, [stage.next, stage.on]] as const),
    ...Object.entries(workflow.events ?? {}).map(([name, rule]) => [`event ${name}`, [rule]] as const)];
  for (const [name, values] of rules) for (const target of names(values)) if (!known.has(target) && !actions.has(target)) throw new Error(`${name} names unknown stage ${target}`);
  // A rework's fields, modes and continuation are what this file reads; a misspelling fails here, not when a Run reaches it.
  const fields = new Set(["judged_by", "fix", "recheck", "then", "mode", "mode_until", "accepted_at", "waits_at", "write_up", "replace_recheck"]), modes = new Set(["standard", "test_loop"]);
  const reworks = [...Object.entries(workflow.stages).flatMap(([name, stage]) => Object.entries(stage.on ?? {}).flatMap(([outcome, rule]: [string, any]) =>
    (rule?.answers ? Object.values(rule.answers) : [rule]).map(inner => [`${name}.${outcome}`, inner] as const))),
    ...Object.entries(workflow.events ?? {}).map(([name, rule]) => [`event ${name}`, rule] as const)];
  const perModeOnly = (value: any) => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => modes.has(key));
  const checkRework = (name: string, rule: any, at?: string) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return;
    // An outcome that records an event (an approval's decision): the event must exist.
    if ("event" in rule) { if (Object.keys(rule).length !== 1 || !workflow.events?.[rule.event]) throw new Error(`${name} records unknown event ${rule.event}`); return; }
    // A target or a rework per mode: each mode's value is checked as one.
    if (perModeOnly(rule)) { for (const inner of Object.values(rule)) checkRework(name, inner, at); return; }
    for (const key of Object.keys(rule)) if (!fields.has(key)) throw new Error(`${name} has unknown field ${key}`);
    if (rule.replace_recheck !== undefined && typeof rule.replace_recheck !== "boolean") throw new Error(`${name} replace_recheck must be boolean`);
    if (rule.mode && !modes.has(rule.mode)) throw new Error(`${name} names unknown mode ${rule.mode}`);
    for (const key of ["fix", "recheck", "accepted_at"]) if (rule[key] && typeof rule[key] === "object" && !Array.isArray(rule[key]) && !perModeOnly(rule[key])) throw new Error(`${name} ${key} names unknown mode ${Object.keys(rule[key]).find(mode => !modes.has(mode))}`);
    // Where it goes on: after a stage that has a next for every mode (or from a stage).
    const after = rule.then ? rule.then.after : rule.then === undefined && !rule.write_up ? at : undefined;
    const next = after ? workflow.stages[after]?.next : "x";
    if (after && !(typeof next === "string" || perModeOnly(next) && [...modes].every(mode => typeof (next[mode] ?? next.standard) === "string"))) throw new Error(`${name} goes on after ${after}, which has no next`);
  };
  for (const [name, rule] of reworks) checkRework(name, rule, name.startsWith("event ") ? undefined : name.split(".")[0]);
  for (const [name, stage] of Object.entries(workflow.stages)) if (stage.next && typeof stage.next === "object") for (const key of Object.keys(stage.next)) if (!modes.has(key)) throw new Error(`${name} next names unknown mode ${key}`);
  // back (where a requirement change interrupted the Run) is an approval's decision only.
  for (const [name, stage] of Object.entries(workflow.stages)) if (stage.next === "back" || stage.type !== "approval" && Object.values(stage.on ?? {}).includes("back")) throw new Error(`${name} goes back, which only an approval's decision may`);
  // The user's bug, a change to land and a requirement change: each says where it is taken (a list, or one per mode) and the change where it is written up.
  for (const event of ["bug_reported", "change_landed", "change_requested"]) {
    const at = workflow.events?.[event]?.accepted_at;
    if (!(Array.isArray(at) || perModeOnly(at) && Object.values(at).every(Array.isArray))) throw new Error(`events.${event} needs accepted_at: the stages where it is taken`);
  }
  for (const [event, rule] of Object.entries(workflow.events ?? {}) as Array<[string, any]>) {
    if (rule.waits_at !== undefined && !(Array.isArray(rule.waits_at) && rule.waits_at.every((stage: unknown) => typeof stage === "string" && workflow.stages[stage as string]))) throw new Error(`events.${event} waits_at names stages that do not exist`);
  }
  if (!workflow.events?.change_requested?.write_up) throw new Error("events.change_requested needs write_up: the stage that writes a change up");
}

// Starts a rework at stage `at`: the mode it enters, the checks to run again and where the Run goes now (the fix, or the first check).
export function startRework(workflow: Workflow, state: FlowState, name: string, rule: any, at: string): string {
  // Entering another mode starts its own order of checks; the stages after it are reached by walking on.
  const entering = !!rule.mode && rule.mode !== (state.route ?? "standard");
  // A mode lasts until the Run reaches the stage named in mode_until (the test loop: until acceptance).
  if (rule.mode) { state.route = rule.mode; if (rule.mode_until) state.route_until = rule.mode_until; else delete state.route_until; }
  const stages: string[] = (perMode(rule.recheck, state) ?? []).filter((stage: string) => isDevelopmentStageEnabled(state, stage));
  // A failure inside checks already running again (the unit tests after a fix) runs those again from the start,
  // keeping where they go on: a smaller rework never cuts a larger one short.
  const active = state.recheck;
  if (rule.replace_recheck === true || entering || !(active && stages.every(stage => active.stages.includes(stage)))) state.recheck = { trigger: name, stages, then: rule.then ?? { after: at } };
  const fix = perMode(rule.fix, state);
  if (fix) return routeDevelopmentStage(workflow, state, fix);
  if (state.recheck!.stages.length) return routeDevelopmentStage(workflow, state, state.recheck!.stages[0]);
  const next = walk(workflow, state, state.recheck!.then);
  delete state.recheck;
  return routeDevelopmentStage(workflow, state, next);
}

// The way on after a stage finished well: the next check still to run again, or where the rework goes on, or the stage's next.
function forward(workflow: Workflow, state: FlowState, from: string) {
  const recheck = state.recheck;
  if (recheck) {
    recheck.stages = recheck.stages.filter(stage => isDevelopmentStageEnabled(state, stage));
    const index = recheck.stages.indexOf(from);
    // A fix has finished: the checks run again from the first.
    if (index < 0 && recheck.stages.length) return routeDevelopmentStage(workflow, state, recheck.stages[0]);
    if (index >= 0 && index < recheck.stages.length - 1) return routeDevelopmentStage(workflow, state, recheck.stages[index + 1]);
    delete state.recheck;
    return routeDevelopmentStage(workflow, state, walk(workflow, state, recheck.then));
  }
  return routeDevelopmentStage(workflow, state, nextOf(workflow, state, from) ?? (() => { throw new Error(`${from} has no next stage`); })());
}

// Where a stage goes on an outcome: its rule under "on" (per mode), and for done or pass without one, its next.
export function nextStage(workflow: Workflow, state: FlowState, from: string, outcome: string): { stage: string; rework?: string } {
  if (!workflow.stages.unit_verify) normalizeLegacyUnitReferences(state);
  normalizeRetiredTestReferences(workflow, state);
  const result = ruleFor(workflow, state, from, outcome);
  result.stage = routeDevelopmentStage(workflow, state, result.stage);
  if (state.route_until && result.stage === state.route_until) { delete state.route; delete state.route_until; }
  return result;
}
function ruleFor(workflow: Workflow, state: FlowState, from: string, outcome: string): { stage: string; rework?: string } {
  let rule = perMode(workflow.stages[from]?.on?.[outcome], state);
  if (rule === undefined && ["done", "pass"].includes(outcome) && workflow.stages[from]?.next !== undefined) rule = "next";
  if (rule === undefined) throw new Error(`outcome ${outcome} is invalid for ${from}`);
  if (isRework(rule)) return { stage: startRework(workflow, state, `${from}.${outcome}`, rule, from), rework: `${from}.${outcome}` };
  if (rule === "next") return { stage: forward(workflow, state, from) };
  if (typeof rule !== "string") throw new Error(`outcome ${outcome} of ${from} needs a decision first`);
  return { stage: rule };
}

// A rework that follows from facts or an answer, not a hand-in: only the stage's own "on" entry (with the decision's
// answer). Events (the user's bug) go through their own command, which knows when they may happen.
export function reworkRule(workflow: Workflow, stage: string, event: string, answer?: string) {
  const own = workflow.stages[stage]?.on?.[event];
  const rule = answer !== undefined ? own?.answers?.[answer] : own;
  return isRework(rule) ? rule : undefined;
}

// Whether an event (the user's bug, a change to land, a requirement change) may be raised where the Run is now.
// Taken at the stage, or recorded there to be taken at the next stage that takes it (waits_at: the work in flight comes first).
export const recordedAt = (workflow: Workflow, state: FlowState, event: string) =>
  acceptedAt(workflow, state, event) || (workflow.events?.[event]?.waits_at ?? []).includes(state.stage);
export const acceptedAt = (workflow: Workflow, state: FlowState, event: string) => {
  const stages = perMode(workflow.events?.[event]?.accepted_at, state);
  return Array.isArray(stages) && stages.includes(state.stage);
};

// Runs started before the table kept the test loop as two marks; they are read as the same thing.
export function upgrade(state: FlowState) {
  if (state.test_loop) {
    state.route = "test_loop"; state.route_until = "docs_update";
    state.recheck ??= { trigger: "e2e_verify.fail", stages: ["unit_verify", "e2e_verify"], then: { after: "e2e_verify" } };
  }
  if (state.review_after_tests) {
    state.route = "test_loop"; state.route_until = "docs_update";
    if (["review_fix", "unit_verify"].includes(state.stage)) state.recheck ??= { trigger: "code_review.high_severity", stages: ["unit_verify"], then: { from: "code_review" } };
  }
  delete state.test_loop; delete state.review_after_tests;
  if (state.route_until === "test_acceptance") state.route_until = "docs_update";
  normalizeLegacyUnitReferences(state);
}

// Continuing an old unit stage requires evidence verification by the caller.
// Going back there requires a developer to produce evidence, rather than treating it as passed.
export function legacyUnitTarget(state: FlowState, intent: "continue" | "rework"): string {
  const loop = state.route === "test_loop" || state.test_loop || state.review_after_tests;
  return intent === "rework" ? loop ? "test_fix" : "implement" : "e2e_verify";
}

function normalizeLegacyUnitReferences(state: FlowState) {
  if (!state.recheck) return;
  state.recheck.stages = state.recheck.stages.filter(stage => stage !== "unit_verify");
  if (state.recheck.then.after === "unit_verify" || state.recheck.then.from === "unit_verify")
    state.recheck.then = { from: legacyUnitTarget(state, "continue") };
}

function normalizeRetiredTestReferences(workflow: Workflow, state: FlowState) {
  if (!state.recheck) return;
  const retired = (stage: string) => stage === "test_acceptance" && !workflow.stages.test_acceptance ||
    stage === "tr_recovery" && !workflow.stages.tr_recovery;
  state.recheck.stages = state.recheck.stages.filter(stage => !retired(stage));
  if (state.recheck.then.after && retired(state.recheck.then.after) ||
      state.recheck.then.from && retired(state.recheck.then.from))
    state.recheck.then = { from: "docs_update" };
}

// Pure continuation only: no history, verdict, artifact or in-flight Task is created or removed.
// Call only after the old unit evidence has been received and verified; upgrade alone keeps its stage.
export function legacyUnitContinuation<T extends FlowState>(workflow: Workflow, state: T): T {
  if (state.stage !== "unit_verify") throw new Error("legacy unit continuation requires unit_verify");
  const next = structuredClone(state);
  upgrade(next);
  next.stage = routeDevelopmentStage(workflow, next, next.recheck ? forward(workflow, next, "unit_verify") : legacyUnitTarget(next, "continue"));
  if (next.route_until && next.stage === next.route_until) { delete next.route; delete next.route_until; }
  return next;
}

// A decision point: under the stage it belongs to (its decisions, or an "on" entry with answers), else in defaults.decisions.
export type Point = { answers: Record<string, any>; default: string; must_read?: string; name?: string; stage?: string };
export function decisionPoint(workflow: Workflow | undefined, stage: string | undefined, name: string): Point {
  const own = stage ? workflow?.stages[stage]?.decisions?.[name] ?? (workflow?.stages[stage]?.on?.[name]?.answers ? workflow.stages[stage].on[name] : undefined) : undefined;
  const point = own ?? workflow?.defaults?.decisions?.[name];
  if (!point?.answers || !(point.default in point.answers)) throw new Error(`no decision point ${name}${stage ? ` at ${stage}` : ""} in the workflow`);
  return { ...point, name, stage };
}

// An agent owns the judgment. Map its executable answer to the configured action; a missing answer needs
// clarification, never a default route. Auxiliary read-list metadata cannot overrule the conclusion.
export type Decision<T> = { answer: string; action: any; reason: string; fallback: boolean; raw?: T };
export type DecisionOverride<T = unknown> = { answer: string; reason: string; raw?: T; source: string };
export class AgentDecisionUnavailable extends Error {
  constructor(reason: string, readonly raw?: unknown) { super(`agent decision needs clarification: ${reason}`); this.name = "AgentDecisionUnavailable"; }
}
export function judgeReadingEvery<T extends { read?: unknown }>(task: string, material: Record<string, string>,
  reader: Parameters<typeof judge>[2], _paths: string[], _wouldUse: (raw: T) => boolean): T {
  return judge<T>(task + READ_EVERY, material, reader);
}
export function decide<T extends { reason?: unknown; read?: unknown }>(point: Point, task: string, material: Record<string, string>,
  reader: Parameters<typeof judge>[2], how: { answerOf: (raw: T) => string | undefined; mustRead?: string[]; override?: DecisionOverride<T>; validate?: (raw: T | undefined, answer: string) => void }): Decision<T> {
  if (how.override) {
    if (!Object.hasOwn(point.answers, how.override.answer)) throw new AgentDecisionUnavailable("coordinator answer is not executable");
    how.validate?.(how.override.raw, how.override.answer);
    return { answer: how.override.answer, action: point.answers[how.override.answer], reason: how.override.reason, fallback: false, raw: how.override.raw };
  }
  let raw: T;
  try { raw = judge<T>(task + (how.mustRead ? READ_EVERY : ""), material, reader); }
  catch (error) { throw new AgentDecisionUnavailable(String(error)); }
  const answer = how.answerOf(raw);
  if (!answer || !Object.hasOwn(point.answers, answer)) throw new AgentDecisionUnavailable(`no executable answer (${answer ?? "none"})`, raw);
  how.validate?.(raw, answer);
  return { answer, action: point.answers[answer], reason: String(raw.reason ?? ""), fallback: false, raw };
}

export function decideEach<T extends { read?: unknown }>(point: Point, task: string, material: Record<string, string>,
  reader: Parameters<typeof judge>[2], how: { items: string[]; answersOf: (raw: T) => Record<string, unknown> | undefined; mustRead?: string[]; override?: DecisionOverride<T> }) {
  let raw: T | undefined;
  try { raw = how.override ? how.override.raw : judge<T>(task + (how.mustRead ? READ_EVERY : ""), material, reader); }
  catch (error) { throw new AgentDecisionUnavailable(String(error)); }
  const supplied = raw ? how.answersOf(raw) : undefined;
  const values = supplied ?? (how.override ? Object.fromEntries(how.items.map(item => [item, how.override!.answer])) : {});
  const answers: Record<string, string> = {};
  for (const item of how.items) {
    const answer = values[item];
    if (typeof answer !== "string" || !Object.hasOwn(point.answers, answer)) throw new AgentDecisionUnavailable(`no executable answer for ${item}`, raw);
    answers[item] = answer;
  }
  return { answers, reason: how.override?.reason ?? "", default: point.default, action: (answer: string) => point.answers[answer] };
}
// Reading is the agent's responsibility. A read-list field is not a machine veto over its conclusion.
export const READ_EVERY = ' Read the whole diff of every file listed, however many (split the reading among sub-agents if that helps), make your decision from the complete change and explain its delivery impact.';
