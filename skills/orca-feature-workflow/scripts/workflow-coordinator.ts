// Coordinator decisions are durable instructions. The runner still checks facts and gates before applying them.
import { mergeGateStatus } from "./workflow-merge-gates";
import { listSupplements } from "./workflow-supplement";
import { acknowledgeNotification, listNotifications } from "./workflow-notification";
import { validateBackTarget } from "./workflow-back";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync, writeSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { persistMessage, claimInboxEntry, InboxEntryBusyError, listInbox, resolveInboxEntry, type InboxEntry } from "./workflow-inbox";
import { acquireDirLock } from "./workflow-run-lock";
import { authorizeSkip, authorizeCoordinatorSkip, currentSkipScope, proposeSkip, proposeSkipGroup, type SkipScope } from "./workflow-skip";
import { decisionPoint, readWorkflow, workflowOf, type DecisionOverride } from "./workflow-flow";
import { initiatorFields, initiatorOf } from "./workflow-approval";

export type CoordinatorAction = "archive" | "answer" | "continue_original" | "request_evidence" | "investigate" |
  "rework" | "back" | "bug" | "change" | "hold" | "hold_before" | "release" | "direct" | "dispatch" | "skip" | "retry_bootstrap" | "override" | "receive_supplement";
export type DecisionInput = { run_id: string; stage: string; point: string; scope: SkipScope; input_sha256: string };
export type CoordinatorDecisionInput = {
  decision_id: string;
  source_ids: string[];
  expected_state_version: string;
  action: CoordinatorAction;
  reason: string;
  affected_tasks: string[];
  verification_scope: string[];
  user_source?: { text: string; channel: string; source_id: string; at: string };
  coordinator_observation?: string;
  instruction?: string;
  purpose?: "investigate" | "prepare";
  scope?: string;
  return_stage?: string;
  supplement?: string;
  verdict?: "accept" | "discard";
  target_stage?: string;
  skip_stages?: string[];
  skip_proposal?: string;
  dispatch_receipt?: string;
  receipt_sha256?: string;
  package_id?: string;
  override?: DecisionInput & { answer: string; reading?: Record<string, unknown> };
};
export type CoordinatorDecision = CoordinatorDecisionInput & {
  status: "pending" | "applied" | "rejected";
  created_at: string;
  settled_at?: string;
  result_reason?: string;
  rejected_state_version?: string;
};

const actions = new Set<CoordinatorAction>(["archive", "answer", "continue_original", "request_evidence", "investigate",
  "rework", "back", "bug", "change", "hold", "hold_before", "release", "direct", "dispatch", "skip", "retry_bootstrap", "override", "receive_supplement"]);
const directory = (runDir: string) => resolve(runDir, "coordinator-decisions");
const decisionPath = (runDir: string, id: string) => resolve(directory(runDir), `${createHash("sha256").update(id).digest("hex")}.json`);
const readDecision = (path: string): CoordinatorDecision => JSON.parse(readFileSync(path, "utf8"));
const statePath = (runDir: string) => resolve(runDir, "workflow-state.json");
const orcaRunId = (runDir: string): string => {
  const id = JSON.parse(readFileSync(resolve(runDir, "runner.json"), "utf8")).orca_run;
  if (typeof id !== "string" || !id) throw new Error("runner.json lacks orca_run");
  return id;
};

const inputPath = (runDir: string, stage: string, point: string) => resolve(runDir, "decision-inputs", `${createHash("sha256").update(JSON.stringify([stage, point])).digest("hex")}.json`);
export function recordDecisionInput(runDir: string, stage: string, point: string, scope: SkipScope, material: Record<string, string>): DecisionInput {
  const input = { run_id: orcaRunId(runDir), stage, point, scope,
    input_sha256: createHash("sha256").update(JSON.stringify(Object.entries(material).sort(([a], [b]) => a.localeCompare(b)))).digest("hex") };
  const path = inputPath(runDir, stage, point), temp = `${path}.${randomUUID()}.tmp`;
  mkdirSync(resolve(runDir, "decision-inputs"), { recursive: true });
  writeFileSync(temp, JSON.stringify(input, null, 2) + "\n", { mode: 0o600 }); renameSync(temp, path);
  return input;
}
export function recordDecisionResult(runDir: string, input: DecisionInput, result: unknown) {
  const dir = resolve(runDir, "decision-results"); mkdirSync(dir, { recursive: true });
  const id = randomUUID(), path = resolve(dir, `${id}.json`), temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify({ ...input, result, at: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}
const sameDecisionInput = (a: DecisionInput, b: DecisionInput) => a.run_id === b.run_id && a.stage === b.stage && a.point === b.point &&
  a.scope.code_sha256 === b.scope.code_sha256 && a.scope.requirements_sha256 === b.scope.requirements_sha256 && a.input_sha256 === b.input_sha256;
export function applicableDecisionOverride(runDir: string, input: DecisionInput): DecisionOverride<any> | undefined {
  if (input.run_id !== orcaRunId(runDir)) return;
  const decision = allCoordinatorDecisions(runDir).filter(item => item.action === "override" && item.status === "applied" &&
    item.override && sameDecisionInput(item.override, input)).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (decision?.override) return { answer: decision.override.answer, raw: decision.override.reading,
    reason: decision.reason, source: decision.decision_id };
}
export function validateDecisionOverride(runDir: string, input: CoordinatorDecisionInput) {
  const override = input.override;
  if (!override || input.target_stage !== override.stage) throw new Error("override needs a target stage and recorded decision input");
  const state = JSON.parse(readFileSync(statePath(runDir), "utf8"));
  const scope = currentSkipScope(runDir, state.repo_path, { readOnly: true });
  const recorded = JSON.parse(readFileSync(inputPath(runDir, override.stage, override.point), "utf8")) as DecisionInput;
  if (!sameDecisionInput(override, { ...recorded, scope, run_id: orcaRunId(runDir) })) throw new Error("decision input changed; inspect it again");
  const workflow = readWorkflow(workflowOf(state));
  // Only a judgment actually presented to an agent has a recorded input. Overriding that judgment does not
  // approve a stage: user approvals still use their own commands and source evidence.
  const point = decisionPoint(workflow, override.stage, override.point);
  if (!Object.hasOwn(point.answers, override.answer)) throw new Error("override answer is not on the decision point's list");
}

export function workflowStateVersion(runDir: string): string {
  return createHash("sha256").update(readFileSync(statePath(runDir))).digest("hex");
}

function validate(input: CoordinatorDecisionInput) {
  if (!input.decision_id?.trim()) throw new Error("decision_id is required");
  if (!Array.isArray(input.source_ids) || input.source_ids.some(id => !id?.trim()) || new Set(input.source_ids).size !== input.source_ids.length)
    throw new Error("source_ids must identify distinct messages");
  if (!input.source_ids.length && !input.user_source && !input.coordinator_observation?.trim()) throw new Error("source_ids, user_source or coordinator_observation is required");
  if (input.user_source && (!input.user_source.text?.trim() || !input.user_source.channel?.trim() ||
    !input.user_source.source_id?.trim() || !Number.isFinite(Date.parse(input.user_source.at))))
    throw new Error("user_source needs text, channel, source_id and ISO time");
  // The initiator's words need its session checked: they go through the workflowctl commands with --channel initiator.
  // A skip queued for the runner carries its authorization's source, already checked when the skip was authorized.
  if (input.user_source?.channel === "initiator" && !(input.action === "skip" && input.skip_proposal)) throw new Error("an initiator's words are recorded with workflowctl bug|change|approve --channel initiator --initiator-session SESSION, not as a decision's user_source");
  if (!input.expected_state_version?.trim()) throw new Error("expected_state_version is required");
  if (!actions.has(input.action)) throw new Error(`unknown coordinator action: ${input.action}`);
  if (!input.reason?.trim()) throw new Error("reason is required");
  if (!Array.isArray(input.affected_tasks) || input.affected_tasks.some(id => !id?.trim())) throw new Error("affected_tasks is required");
  if (!input.verification_scope?.length || input.verification_scope.some(item => !item?.trim())) throw new Error("verification_scope is required");
  if (["answer", "request_evidence", "direct", "dispatch"].includes(input.action) && !input.instruction?.trim())
    throw new Error(`${input.action} requires instruction`);
  if (["dispatch", "investigate"].includes(input.action) && input.purpose !== undefined && !["investigate", "prepare"].includes(input.purpose))
    throw new Error("supplements cannot implement; use back/rework/bug/change/direct in the main workflow");
  if (input.action === "receive_supplement" && (!input.supplement?.trim() || !["accept", "discard"].includes(input.verdict ?? "") || input.source_ids.length !== 1))
    throw new Error("receive_supplement needs --supplement, --verdict accept|discard and one claimed completion source");
  if (input.action === "retry_bootstrap" && (!input.target_stage?.trim() || !input.dispatch_receipt?.trim() ||
      !/^[a-f0-9]{64}$/.test(input.receipt_sha256 ?? "") || input.affected_tasks.length))
    throw new Error("retry_bootstrap needs target_stage, dispatch_receipt, receipt_sha256 and no affected Task");
  if (input.action === "back" && !input.target_stage?.trim()) throw new Error("back requires target_stage");
  if (input.action === "hold_before" && (!input.target_stage?.trim() || input.affected_tasks.length))
    throw new Error("hold_before requires target_stage and no affected Task");
  if (input.action === "skip" && (!input.skip_proposal?.trim() || !input.skip_stages?.length ||
      input.skip_stages.some(stage => !stage?.trim()) || new Set(input.skip_stages).size !== input.skip_stages.length))
    throw new Error("skip requires its authorization proposal and distinct stages");
}

// Claiming is an explicit coordinator acknowledgement; a terminal notification alone never claims a message.
export function claimCoordinatorMessage(runDir: string, messageId: string): InboxEntry {
  const entry = listInbox(runDir).find(item => item.id === messageId);
  if (!entry) throw new Error(`unknown inbox message ${messageId}`);
  if (entry.run_id !== orcaRunId(runDir)) throw new Error(`inbox message ${messageId} belongs to another Run`);
  const claimed = claimInboxEntry(runDir, messageId);
  const configPath = resolve(runDir, "runner.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  // Claim is receipt, not business resolution. Record it at this public entry so an
  // independent mail watcher cannot keep reminding while the runner is stopped.
  for (const notice of listNotifications(runDir)) {
    if (notice.status === "pending" && notice.run_id === entry.run_id && notice.kind === "inbox" &&
        (notice.source?.message_id === messageId || notice.key === `inbox:${messageId}`))
      acknowledgeNotification(runDir, { run: entry.run_id, id: notice.id, instance_id: notice.instance_id, coordinator: config.coordinator });
  }
  return claimed;
}

function sameInput(existing: CoordinatorDecision, input: CoordinatorDecisionInput): boolean {
  const inputKeys = Object.keys(input).filter(key => !["status", "created_at", "settled_at", "result_reason", "rejected_state_version"].includes(key));
  return inputKeys.every(key => JSON.stringify((existing as any)[key]) === JSON.stringify((input as any)[key])) &&
    Object.keys(existing).filter(key => !["status", "created_at", "settled_at", "result_reason", "rejected_state_version"].includes(key)).every(key =>
      Object.prototype.hasOwnProperty.call(input, key));
}

function persistNew(runDir: string, entry: CoordinatorDecision): CoordinatorDecision {
  const folder = directory(runDir), path = decisionPath(runDir, entry.decision_id);
  mkdirSync(folder, { recursive: true });
  const temp = resolve(folder, `.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, JSON.stringify(entry, null, 2) + "\n");
    fsyncSync(fd); closeSync(fd); fd = undefined;
    try { linkSync(temp, path); } catch (error: any) { if (error.code !== "EEXIST") throw error; }
    const dirFd = openSync(folder, "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
  const stored = readDecision(path);
  if (!sameInput(stored, entry)) throw new Error(`decision ID conflict: ${entry.decision_id}`);
  return stored;
}

export function submitCoordinatorDecision(runDir: string, input: CoordinatorDecisionInput): CoordinatorDecision {
  validate(input);
  const release = acquireDirLock(resolve(runDir, "coordinator-decisions.lock"));
  if (!release) throw new Error("coordinator decisions busy; retry the same decision ID");
  try {
    const path = decisionPath(runDir, input.decision_id);
    if (existsSync(path)) {
      const previous = readDecision(path);
      if (!sameInput(previous, input)) throw new Error(`decision ID conflict: ${input.decision_id}`);
      return previous;
    }
    const runId = orcaRunId(runDir);
    if (workflowStateVersion(runDir) !== input.expected_state_version) throw new Error("Run state version changed; re-read status before deciding");
    if (input.action === "back") {
      const state = JSON.parse(readFileSync(statePath(runDir), "utf8"));
      validateBackTarget(state, input.target_stage!, readWorkflow(workflowOf(state)));
    }
    if (input.action === "override") validateDecisionOverride(runDir, input);
    if (input.return_stage && !Object.hasOwn(readWorkflow(workflowOf(JSON.parse(readFileSync(statePath(runDir), "utf8")))).stages, input.return_stage))
      throw new Error(`unknown return stage ${input.return_stage}`);
    for (const id of input.source_ids) {
      const entry = listInbox(runDir).find(item => item.id === id);
      if (!entry || entry.run_id !== runId) throw new Error(`source message ${id} does not belong to this Run`);
      if (!entry.claimed_at) throw new Error(`source message ${id} has not been claimed`);
      // A message the runner filed on its own (resolution "runner:...") is still the coordinator's to decide on.
      if (input.action !== "receive_supplement" && entry.resolution_id && entry.resolution_id !== input.decision_id && !entry.resolution_id.startsWith("runner:")) throw new Error(`source message ${id} already has another decision`);
    }
    if (input.action !== "receive_supplement" && allCoordinatorDecisions(runDir).some(decision => decision.status !== "rejected" &&
        decision.source_ids.some(id => input.source_ids.includes(id))))
      throw new Error("source message already has a pending or applied decision");
    return persistNew(runDir, { ...input, status: "pending", created_at: new Date().toISOString() });
  } finally { release(); }
}

export function allCoordinatorDecisions(runDir: string): CoordinatorDecision[] {
  if (!existsSync(directory(runDir))) return [];
  return readdirSync(directory(runDir)).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    .map(name => readDecision(resolve(directory(runDir), name)));
}

export function pendingCoordinatorDecisions(runDir: string): CoordinatorDecision[] {
  return allCoordinatorDecisions(runDir)
    .filter(item => item.status === "pending")
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.decision_id.localeCompare(b.decision_id));
}

function resolveDecisionSources(runDir: string, decision: CoordinatorDecision) {
  const entries = new Map(listInbox(runDir).map(entry => [entry.id, entry]));
  for (const id of decision.source_ids) {
    const entry = entries.get(id);
    if (entry?.resolved_at && entry.resolution_id === decision.decision_id) continue;
    if (decision.action === "receive_supplement" && entry?.resolved_at) continue;
    try { resolveInboxEntry(runDir, id, decision.decision_id); }
    catch (error) {
      // The applied record is durable. Retry bookkeeping next tick, never the action.
      if (!(error instanceof InboxEntryBusyError)) throw error;
    }
  }
}

function recordDecisionRejection(runDir: string, decision: CoordinatorDecision) {
  persistMessage(runDir, orcaRunId(runDir), { id: `coordinator-decision-rejected:${decision.decision_id}`,
    type: "coordinator_decision_rejected", body: `Decision ${decision.decision_id} (${decision.action}) was rejected, not executed: ${decision.result_reason}. ` +
      "Read current status and claim this message. If later work already superseded the decision, archive it with that evidence; otherwise record a corrected continuation or an explicit reasoned wait. Do not replay an obsolete decision. Pending is not dispatch confirmation.",
    payload: { decision_id: decision.decision_id, action: decision.action, target_stage: decision.target_stage,
      reason: decision.result_reason, source_ids: decision.source_ids, instruction: decision.instruction,
      submitted_reason: decision.reason, verification_scope: decision.verification_scope, rejected_state_version: decision.rejected_state_version } });
}

// Runner-owned recovery; status and decision submission never mutate inbox history.
export function reconcileAppliedCoordinatorDecisions(runDir: string) {
  for (const item of allCoordinatorDecisions(runDir))
    if (item.status === "applied") resolveDecisionSources(runDir, item);
    else if (item.status === "rejected") recordDecisionRejection(runDir, item);
}

// The runner calls this only after it has actually executed an action, or rejected it at a safety gate.
export function settleCoordinatorDecision(runDir: string, decisionId: string, outcome: "applied" | "rejected", reason?: string): CoordinatorDecision {
  const path = decisionPath(runDir, decisionId);
  if (!existsSync(path)) throw new Error(`unknown coordinator decision ${decisionId}`);
  const previous = readDecision(path);
  if (previous.decision_id !== decisionId) throw new Error("decision ID collision");
  if (previous.status === outcome) {
    if (outcome === "applied") resolveDecisionSources(runDir, previous);
    else recordDecisionRejection(runDir, previous);
    return previous;
  }
  if (previous.status !== "pending") throw new Error(`decision ${decisionId} already ${previous.status}`);
  if (outcome === "rejected" && !reason?.trim()) throw new Error("rejected decision requires reason");
  const updated: CoordinatorDecision = { ...previous, status: outcome, settled_at: new Date().toISOString(),
    ...(reason ? { result_reason: reason } : {}),
    ...(outcome === "rejected" ? { rejected_state_version: workflowStateVersion(runDir) } : {}) };
  const temp = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, JSON.stringify(updated, null, 2) + "\n"); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, path);
    const dirFd = openSync(directory(runDir), "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
  if (outcome === "applied") resolveDecisionSources(runDir, updated);
  else recordDecisionRejection(runDir, updated);
  return updated;
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith("--")) throw new Error(`missing value for --${name}`);
  return value;
}
function required(args: string[], name: string): string {
  const value = option(args, name);
  if (!value) throw new Error(`missing --${name}`);
  return value;
}
function repeated(args: string[], name: string): string[] {
  const result: string[] = [];
  for (let at = 0; at < args.length; at++) if (args[at] === `--${name}`) {
    const value = args[at + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing value for --${name}`);
    result.push(value);
  }
  return result;
}

export function coordinatorCommand(args = process.argv.slice(2)): unknown {
  const command = args[0];
  if (!command) throw new Error("usage: workflow-coordinator.ts status|inbox|claim|decide|hold|release|direct|dispatch|skip-propose|skip-authorize --run-dir DIR");
  const runDir = required(args, "run-dir");
  if (command === "status") {
    const current = JSON.parse(readFileSync(statePath(runDir), "utf8"));
    const scheduledHoldPath = resolve(runDir, "coordinator-stage-hold.json");
    return { run_id: current.run_id, stage: current.stage, state_version: workflowStateVersion(runDir),
      remaining_merge_gates: mergeGateStatus(readWorkflow(workflowOf(current)), current),
      supplements: listSupplements(runDir),
      decision_inputs: existsSync(resolve(runDir, "decision-inputs")) ? readdirSync(resolve(runDir, "decision-inputs"))
        .filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(resolve(runDir, "decision-inputs", name), "utf8"))) : [],
      scheduled_hold: existsSync(scheduledHoldPath) ? JSON.parse(readFileSync(scheduledHoldPath, "utf8")) : undefined,
      inbox: { received: listInbox(runDir, "received").length, claimed: listInbox(runDir, "claimed").length,
        resolved: listInbox(runDir, "resolved").length }, pending_decisions: pendingCoordinatorDecisions(runDir).length };
  }
  if (command === "inbox") return listInbox(runDir, option(args, "status") as any);
  if (command === "claim") return claimCoordinatorMessage(runDir, required(args, "id"));
  if (command === "skip-propose" || command === "skip-authorize") {
    const current = JSON.parse(readFileSync(statePath(runDir), "utf8"));
    if (!current.repo_path) throw new Error("Run has no repo_path for skip scope");
    const scope = currentSkipScope(runDir, current.repo_path);
    if (command === "skip-propose") {
      const stages = repeated(args, "stage");
      if (!stages.length) throw new Error("skip-propose needs --stage");
      return stages.length === 1 ? proposeSkip(runDir, stages[0], required(args, "consequence"), scope)
        : proposeSkipGroup(runDir, stages, required(args, "consequence"), scope);
    }
    if (args.includes("--coordinator")) {
      const observed = option(args, "observation"), source = option(args, "source-id") ?? (observed?.trim() ? `coordinator:${required(args, "proposal-id")}` : "");
      const entry = listInbox(runDir).find(item => item.id === source);
      if (!observed?.trim() && (!entry?.claimed_at || entry.run_id !== orcaRunId(runDir))) throw new Error("coordinator skip needs a claimed source or its own observation");
      if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(required(args, "proposal-id"))) throw new Error("invalid skip proposal ID");
      const authorizationPath = resolve(runDir, "skip", "authorizations", `${required(args, "proposal-id")}.json`);
      const previous = existsSync(authorizationPath) ? JSON.parse(readFileSync(authorizationPath, "utf8")) : undefined;
      return authorizeCoordinatorSkip(runDir, required(args, "proposal-id"), { kind: "coordinator_skip_decision", actor: "coordinator",
        channel: "coordinator", source_id: source, text: required(args, "reason"), at: previous?.coordinator_source?.at ?? new Date().toISOString(),
        verification_scope: repeated(args, "verify"), ...(observed ? { observation: observed } : {}) }, scope, readWorkflow(workflowOf(current)).stages);
    }
    const authorizedStages = repeated(args, "authorized-stage");
    if (!authorizedStages.length) throw new Error("skip-authorize needs --authorized-stage");
    const userChannel = required(args, "user-channel") as "conversation" | "email" | "initiator";
    const initiator = userChannel === "initiator" ? initiatorOf(current, option(args, "initiator-session")) : undefined;
    return authorizeSkip(runDir, required(args, "proposal-id"), { kind: "user_skip_authorization",
      actor: initiator ? initiator.name : required(args, "actor"), channel: userChannel,
      ...(initiator ? initiatorFields(initiator, option(args, "user-authorization-text")) : {}),
      text: required(args, "user-text"), at: required(args, "user-time"), source_id: required(args, "user-source-id"),
      coordinator_reading: { decision: required(args, "decision") as "approve_skip",
        ...(authorizedStages.length === 1 ? { stage: authorizedStages[0] } : { stages: authorizedStages }) } }, scope);
  }
  if (!["decide", "hold", "release", "direct", "dispatch"].includes(command)) throw new Error(`unknown coordinator command ${command}`);
  const action = command === "decide" ? required(args, "action") : command;
  const override = action === "override" ? { ...JSON.parse(readFileSync(inputPath(runDir, required(args, "target-stage"), required(args, "point")), "utf8")),
    answer: required(args, "answer"), ...(option(args, "reading") ? { reading: JSON.parse(readFileSync(required(args, "reading"), "utf8")) } : {}) } : undefined;
  return submitCoordinatorDecision(runDir, {
    decision_id: required(args, "decision-id"), source_ids: repeated(args, "source-id"),
    expected_state_version: required(args, "expected-version"), action: action as CoordinatorAction,
    reason: required(args, "reason"), affected_tasks: repeated(args, "affected-task"),
    verification_scope: repeated(args, "verify"),
    ...(option(args, "observation") ? { coordinator_observation: option(args, "observation") } : {}),
    ...(override ? { override } : {}),
    ...(option(args, "user-text") ? { user_source: { text: required(args, "user-text"),
      channel: required(args, "user-channel"), source_id: required(args, "user-source-id"), at: required(args, "user-time") } } : {}),
    ...(option(args, "purpose") ? { purpose: option(args, "purpose") as "investigate" | "prepare" } : {}),
    ...(option(args, "scope") ? { scope: option(args, "scope") } : {}),
    ...(option(args, "return-stage") ? { return_stage: option(args, "return-stage") } : {}),
    ...(option(args, "supplement") ? { supplement: option(args, "supplement") } : {}),
    ...(option(args, "verdict") ? { verdict: option(args, "verdict") as "accept" | "discard" } : {}),
    ...(option(args, "instruction") ? { instruction: option(args, "instruction") } : {}),
    ...(option(args, "dispatch-receipt") ? { dispatch_receipt: option(args, "dispatch-receipt") } : {}),
    ...(option(args, "receipt-sha256") ? { receipt_sha256: option(args, "receipt-sha256") } : {}),
    ...(option(args, "package-id") ? { package_id: option(args, "package-id") } : {}),
    ...(option(args, "target-stage") ? { target_stage: option(args, "target-stage") } : {}),
  });
}

if (import.meta.main) {
  try { process.stdout.write(JSON.stringify(coordinatorCommand(), null, 2) + "\n"); }
  catch (error) { process.stderr.write(`workflow-coordinator: ${(error as Error).message}\n`); process.exitCode = 1; }
}
