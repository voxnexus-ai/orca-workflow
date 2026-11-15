#!/usr/bin/env bun
// Deterministic gate controller for workflow.yaml. Agents do work; this file only
// validates evidence and advances a durable Run.
import { mergeGateStatus } from "./workflow-merge-gates";
import { BACK_ORDER, validateBackTarget } from "./workflow-back";
import { acceptedReviewBase, readAcceptedReview, reviewCoverageTree } from "./workflow-review-evidence";
import { sameCode, verifyWorkerTests } from "./workflow-worker-verification";
import { readTRReport, verifyTRRecovery } from "./workflow-tr-recovery";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { changeSubject, emailApproval, initiatorFields, initiatorOf, type ApprovalEvidence, type Initiator } from "./workflow-approval";
import { reviewLimit, reviewRounds, waivableReviews } from "./workflow-review";
import { reviewBase, worktreeTree } from "./workflow-git";
import { acceptedAt, checkWorkflow, recordedAt, nextStage, readWorkflow, reworkRule, startRework, upgrade, legacyUnitContinuation, legacyUnitTarget, workflowOf, isDevelopmentStageEnabled, routeDevelopmentStage, type Recheck } from "./workflow-flow";
import { judge } from "./workflow-judge";
import { docsBegunFor, specWithStatus } from "./workflow-spec";
import { currentSkipScope, recordSkipResult, requireSkipAuthorization, requireSkipGroupAuthorization, listSkipResults, skipScopeStillApplies, skipAuthorizationSource } from "./workflow-skip";
// The status section is the docs stage's: it counts only once the Run has reached the docs stage (set when the Run loads).
let docsReached = false;
import { outcomes } from "./workflow-stages";
import { submitCoordinatorDecision, pendingCoordinatorDecisions } from "./workflow-coordinator";
import { ownerIsLive, readRunLock } from "./workflow-run-lock";
import { beginChangeApplication, recoverChangeApplication, finishChangeApplication } from "./workflow-change-application";

type AcceptedCodeReview = { path: string; sha256: string; tree: string; history_index: number };
type Entry = { path: string; sha256: string; recorded_at: string; reviewer?: string; model?: string; binds?: Record<string, string>; prior_review?: AcceptedCodeReview };
type State = {
  // workflow_path is the copy kept when the Run started (a record); the Run follows workflowOf(state): the published
  // workflow.yaml, or workflow_source when it was started from its own file.
  run_id: string; request: string; workflow_path: string; workflow_sha256: string; workflow_source?: string;
  mode?: "standard" | "development_test"; authorization_source?: string;
  development_mode?: string; development_mode_selection?: { source: string; at: string };
  // Absent: the user started the Run. A session the user authorized decides its gates in their place.
  initiator?: Initiator;
  // The mode's settings beyond the omitted stages are frozen with them when the Run starts.
  development_profile?: { omit_stages: string[]; workflow_sha256: string; documents?: string; owners?: Record<string, string>; approval?: string; code_review?: { later_rounds?: string } };
  repo_path?: string; repo_head_at_binding?: string; orca_worktree_id?: string; approval_events?: string[];
  // The user said beforehand that the PR may be merged once its checks pass (their words, not bound to a commit).
  merge_preauthorization?: { actor: string; channel: string; source_text: string; source_time: string; recorded_at: string } & InitiatorFields;
  stage: string; previous_stage?: string; created_at: string; updated_at: string;
  change_application_id?: string;
  skip_intents?: Array<{ proposal_id: string; stages: string[]; remaining: string[]; gap: string; decision_id?: string; decision_ids?: string[] }>;
  pending_question?: { path: string; sha256: string; from: string };
  clarifications?: Array<{ question_path: string; question_sha256: string; answer: string; actor: string; channel: string; message_id?: string; answered_at: string } & InitiatorFields>;
  artifacts: Record<string, Entry>; reviews: Record<string, Entry[]>;
  accepted_code_review?: AcceptedCodeReview;
  changes?: Array<{ text: string; actor: string; channel: string; message_id?: string; requested_at: string; requested_stage: string; applied_at?: string; round?: number; revision?: number; decision?: string } & InitiatorFields>;
  // The change being written up or awaiting the user: where it interrupted the Run, the revised drafts and, once
  // the proposal is recorded, the draft versions it describes.
  change_request?: { round: number; revision?: number; from: string; dir: string; spec: string; plan: string; spec_sha256?: string; plan_sha256?: string };
  // Set when the user approved a change with a fresh review: implementation then starts without asking again.
  change_preapproved?: { path: string; sha256: string };
  // Where the results of the round before a requirement change were, so the next round can carry what it leaves alone.
  previous_artifacts?: Record<string, string>;
  // Bugs found in testing or reported by the user after the code review: they close in the test loop (fix, unit
  // tests, real-environment check, again until it passes), then one code review of what changed, then acceptance.
  // kind change: a requirement the user asked, in testing, to land directly; it goes the bug's way (the test loop).
  bugs?: Array<{ kind?: "change"; text: string; actor: string; channel: string; message_id?: string; requested_at: string; requested_stage: string; applied_at?: string } & InitiatorFields>;
  // The mode (absent: standard; test_loop) and until which stage it lasts, and the checks to run again after a rework
  // (workflow.yaml's on entries). Runs started earlier kept test_loop and review_after_tests; read as these.
  route?: string; route_until?: string; recheck?: Recheck; test_loop?: boolean; review_after_tests?: boolean;
  // Detail fixes to the accepted Spec or Plan after approval that leave the requirements as they are.
  amendments?: Array<{ artifact: string; from_sha256: string; to_sha256: string; reason: string; at: string; unverified?: boolean; judged?: string }>;
  history: Array<{ at: string; from: string; outcome: string; to: string; details?: Record<string, string> }>;
};
type Config = { schema_version: number; entry: string; terminal_states: string[]; artifacts: Record<string, string>; defaults?: any; stages: Record<string, any>; development_modes?: Record<string, { omit_stages: string[] }> };
function acceptedReviewScopeBase(state: State, accepted: AcceptedCodeReview, coverage: any): boolean {
  const path = resolve(runDir, "scope.json");
  if (!existsSync(path) || !state.repo_path) return false;
  try {
    const scope = JSON.parse(readFileSync(path, "utf8"));
    return scope.base === coverage.base_tree && acceptedReviewBase(state.repo_path, accepted.tree, scope.base,
      resolve(runDir, "review-carry.json"), resolve(runDir, "main-sync.json")) &&
      scope.previous?.code_review === accepted.path;
  } catch { return false; }
}
const projectArtifacts = new Set(["functional_spec", "project_design", "related_docs", "changelog"]);

const usage = `Usage:
  bun workflowctl.ts init --run-dir DIR --request TEXT [--workflow FILE] [--repo PROJECT_DIR] [--development-mode full|standard|light|fast --development-mode-source TEXT] [--mode development_test --authorization-source TEXT]
  bun workflowctl.ts status --run-dir DIR [--json]
  bun workflowctl.ts cancel --run-dir DIR --reason TEXT --actor WHO
  bun workflowctl.ts tree-sha --run-dir DIR
  bun workflowctl.ts continue-legacy-unit --run-dir DIR
  bun workflowctl.ts continue-retired-test --run-dir DIR [--outcome pass|supplement|external_block|done]
  bun workflowctl.ts diff-sha --run-dir DIR
  bun workflowctl.ts back --run-dir DIR --to STAGE --reason TEXT
  bun workflowctl.ts audit --run-dir DIR --event unit_scope_retry --evidence FILE
  bun workflowctl.ts bind-repo --run-dir DIR --repo GIT_REPO --confirm-path PATH --confirm-head SHA
  bun workflowctl.ts record --run-dir DIR --artifact NAME --file FILE [--reviewer ID] [--model MODEL]
  bun workflowctl.ts transition --run-dir DIR --outcome OUTCOME [--resume STAGE]
  bun workflowctl.ts answer --run-dir DIR --text TEXT --actor NAME --channel conversation|email|initiator [--message-id ID]
  bun workflowctl.ts approve --run-dir DIR --mail-request FILE --decision DECISION
  bun workflowctl.ts approve --run-dir DIR --channel conversation --decision DECISION --actor NAME --source-text TEXT --source-time ISO
  bun workflowctl.ts approve --run-dir DIR --channel initiator --initiator-session SESSION --decision DECISION --source-text TEXT --source-time ISO [--user-authorization-text TEXT]
  (--channel initiator, also for answer, preauthorize-merge, authorize-merge, bug and change: the session recorded at init with
   --initiator-session SESSION --initiator-name NAME [--initiator-authorization TEXT]; the actor is always its recorded name)
  bun workflowctl.ts approve-dev --run-dir DIR --authorization-text TEXT
  bun workflowctl.ts approve-mode --run-dir DIR
  bun workflowctl.ts waive-review --run-dir DIR --file REPORT
  bun workflowctl.ts skip-stage --run-dir DIR [--stage STAGE] --reason GAP [--check-only]
  bun workflowctl.ts skip-stages --run-dir DIR --stage STAGE --stage STAGE --reason GAP [--check-only]
  bun workflowctl.ts apply-planned-skip --run-dir DIR
  bun workflowctl.ts authorize-merge --run-dir DIR --decision workflow_merge_approved --channel conversation --actor USER --source-text TEXT --source-time TIME
  bun workflowctl.ts preauthorize-merge --run-dir DIR --channel conversation --actor USER --source-text TEXT --source-time TIME | --revoke --reason TEXT
  bun workflowctl.ts bug --run-dir DIR --text TEXT --actor NAME --channel conversation|email|initiator|coordinator [--message-id ID] [--kind bug|change]
  bun workflowctl.ts trigger --run-dir DIR --event EVENT [--answer ANSWER] --reason TEXT
  bun workflowctl.ts carry-docs --run-dir DIR --reason TEXT [--unchanged]
  bun workflowctl.ts change --run-dir DIR --text TEXT --actor NAME --channel conversation|email|initiator [--message-id ID]
  bun workflowctl.ts apply-change --run-dir DIR
  bun workflowctl.ts revise-change --run-dir DIR --reason TEXT --actor NAME [--source-text TEXT --source-time TIME]
  bun workflowctl.ts approve-change --run-dir DIR
  bun workflowctl.ts amend --run-dir DIR --artifact spec|plan --reason TEXT
  bun workflowctl.ts redo-report --run-dir DIR

record keeps the supplied file as the authoritative artifact; do not edit it
after recording. Review records require a unique --reviewer. The decision is the
coordinator's reading of the user's reply, stored with the
user's exact words: the recorded Gmail reply to this Run's approval email (same
thread, newer, from the recipient), or the conversation text and its time.
approve-dev is an explicit development-test exception
for implementation only; it records the delegation text and never claims to be
a user approval.`;

type InitiatorFields = { initiator_session?: string; user_authorization_text?: string };
function fail(message: string): never { throw new Error(message); }
function arg(name: string, required = false): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  const result = index < 0 ? undefined : process.argv[index + 1];
  if (required && (!result || result.startsWith("--"))) fail(`missing --${name}`);
  return result;
}
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const now = () => new Date().toISOString();
// Where a bug the user reports goes back into the test loop: from the real-environment check on.
// Where the user's bug, a change to land directly and a requirement change may be raised: workflow.yaml's events.
const accepts = (config: Config, state: State, event: string) => acceptedAt(config as any, state, event);
// A bug entry of kind change is a requirement the user asked to land directly: the event change_landed.
const bugEvent = (kind?: string) => kind === "change" ? "change_landed" : "bug_reported";
const POST_IMPLEMENT = new Set(["unit_verify", "code_review", "review_fix", "e2e_verify", "test_fix", "test_acceptance", "tr_recovery",
  "docs_update", "docs_review", "create_pr", "report", "merge_approval"]);
const runDir = resolve(arg("run-dir") ?? ".");
const skipCheckOnly = ["diff-sha", "tree-sha"].includes(process.argv[2]) || ["skip-stage", "skip-stages"].includes(process.argv[2]) && process.argv.includes("--check-only");
const statePath = resolve(runDir, "workflow-state.json");

function git(repo: string, args: string[]): Buffer {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "buffer" });
  if (result.status !== 0) fail(`git ${args.join(" ")} failed: ${result.stderr?.toString().trim()}`);
  return result.stdout;
}

function orcaWorktree(repo: string): any {
  const result = spawnSync(process.env.ORCA_ADE_BIN || "orca-ide", ["worktree", "show", "--worktree", `path:${repo}`, "--json"], { encoding: "utf8" });
  if (result.status !== 0) fail(`Orca worktree lookup failed: ${result.stderr?.trim()}`);
  let output: any;
  try { output = JSON.parse(result.stdout); } catch { fail("Orca worktree lookup returned invalid JSON"); }
  if (output.ok !== true || !output.result?.worktree) fail(`Orca has no matching worktree for ${repo}`);
  return output.result.worktree;
}

// What the code review covered: everything the PR will hold, that is the whole worktree measured against
// where the branch meets the remote default branch, committed or not.
function verificationVersion(state: State): string {
  if (!state.repo_path) fail("Run has no repository binding");
  const committed = spawnSync("git", ["-C", state.repo_path, "rev-parse", "--verify", "HEAD"]);
  return committed.status === 0 ? worktreeTree(state.repo_path, runDir)
    : currentSkipScope(runDir, state.repo_path, { readOnly: true }).code_sha256;
}

// tree: the version a review read, when only documents changed since (the review base must still be today's).
function diffSha(state: State, at?: string): string {
  if (!state.repo_path) fail("Run has no --repo; cannot verify CodeReviewDouble against a Git diff");
  const base = reviewBase(state.repo_path), tree = at ?? worktreeTree(state.repo_path, runDir);
  return createHash("sha256").update(`review-base\0${base}\0tree\0${tree}`).digest("hex");
}


function loadConfig(path: string): { config: Config; digest: string } {
  const raw = readFileSync(path, "utf8");
  let config: Config;
  try { config = readWorkflow(path) as Config; checkWorkflow(config as any); } catch (error) { fail((error as Error).message); }
  for (const [name, stage] of Object.entries(config!.stages)) {
    for (const field of [stage.input, stage.output, stage.inputs, stage.outputs, stage.optional_inputs]) {
      for (const value of Array.isArray(field) ? field : field ? [field] : []) {
        if (typeof value === "string" && value !== "full_current_diff" && !projectArtifacts.has(value) && !config!.artifacts[value]) {
          fail(`stage ${name} references unknown artifact ${value}`);
        }
      }
    }
  }
  return { config: config!, digest: sha(raw) };
}

// The Run follows the published workflow (its latest rules), not the copy kept when it started; a stage the Run is at
// that the workflow no longer has stops it with the reason.
function load(): { state: State; config: Config } {
  if (!existsSync(statePath)) fail(`Run not initialized: ${runDir}`);
  if (skipCheckOnly && existsSync(resolve(runDir, "change-application.json"))) fail("skip preflight needs the pending change application recovered first");
  if (!skipCheckOnly) recoverChangeApplication(runDir);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as State;
  const { config } = loadConfig(workflowOf(state));
  if (!new Set(["unit_verify", "test_acceptance", "tr_recovery"]).has(state.stage) && !config.stages[state.stage] && !config.terminal_states.includes(state.stage)) fail(`the workflow (${workflowOf(state)}) has no stage ${state.stage} any more; this Run cannot go on under it`);
  upgrade(state);
  docsReached = docsBegunFor(state.history, state.artifacts.spec);
  return { state, config };
}

function save(state: State) {
  state.updated_at = now();
  mkdirSync(runDir, { recursive: true });
  const tmp = `${statePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, statePath);
  finishChangeApplication(runDir, state.change_application_id);
}

function check(entry: Entry | undefined, label: string, plannedFiles?: Map<string, Buffer>): Entry {
  if (!entry) fail(`missing artifact ${label}`);
  const planned = plannedFiles?.get(resolve(entry.path));
  if (planned) { if (sha(planned) !== entry.sha256) fail(`planned artifact ${label} differs from its content`); return entry; }
  // The accepted Spec with the docs stage's status section appended is still the accepted Spec.
  if (!existsSync(entry.path) || sha(readFileSync(entry.path)) !== entry.sha256 && !(label === "spec" && docsReached && specWithStatus(runDir, entry))) {
    fail(`artifact ${label} changed or disappeared; record it again` + (["spec", "plan"].includes(label)
      ? ". After implementation approval: a detail fix that leaves every REQ and AC as it is goes through amend; a requirement change goes through change" : ""));
  }
  return entry;
}

// Keeps a copy of each accepted Spec and Plan, so an edit nobody approved can be put back.
function keepAccepted(name: string, entry: Entry) {
  if (!["spec", "plan"].includes(name)) return;
  const copy = resolve(runDir, "accepted", `${name}-${entry.sha256.slice(0, 16)}${extname(entry.path)}`);
  mkdirSync(dirname(copy), { recursive: true });
  if (!existsSync(copy)) writeFileSync(copy, readFileSync(entry.path));
}
const acceptedCopy = (name: string, entry: Entry) => resolve(runDir, "accepted", `${name}-${entry.sha256.slice(0, 16)}${extname(entry.path)}`);

// docs_update may append a status section to the accepted iteration Spec (workflow-spec.ts).
const specAppendedByDocs = (state: State, name: string) => name === "spec" && docsReached && !!state.artifacts.spec && specWithStatus(runDir, state.artifacts.spec);
// Everything produced after implementation approval; a change that alters the Spec or Plan makes it all stale.
const DOWNSTREAM = ["implementation", "unit_results", "code_review", "e2e_results", "test_acceptance", "tr_recovery_results", "functional_spec", "project_design",
  "related_docs", "changelog", "docs_review", "pr", "delivery", "merge_approval"];
const parallelUnfinished = () => {
  const file = resolve(runDir, "parallel-implementation.json");
  if (!existsSync(file)) return false;
  return Object.values(JSON.parse(readFileSync(file, "utf8")).packages ?? {}).some((item: any) => item.phase !== "completed");
};
// REQ and AC lines of a Spec: a detail amendment must leave every one of them as it is. The table rows of the
// template's change log name the REQ and AC they touch but are not requirements, so only those rows (under a
// heading that is exactly the change log) are left out; anything else written there still counts.
const requirementLines = (text: string) => text.replace(/^(#{1,6}\s*(?:变更记录|change\s*log)\s*\n)([\s\S]*?)(?=^#{1,6}\s|(?![\s\S]))/gim,
  (_, heading: string, body: string) => heading + body.split("\n").filter(line => !line.trim().startsWith("|")).join("\n"))
  .split("\n").filter(line => /\b(REQ|AC)-\d+/.test(line)).map(line => line.trim()).sort().join("\n");

// The approved version, followed through any detail amendments, is the current one.
function approvedAs(state: State, name: string, approved: string | undefined, current: string) {
  let digest = approved;
  for (const amendment of state.amendments ?? []) if (amendment.artifact === name && amendment.from_sha256 === digest) digest = amendment.to_sha256;
  return digest === current;
}

function binds(state: State, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.map(k => [k, check(state.artifacts[k], k).sha256]));
}

function requiredInput(state: State, stage: any, config: Config, pendingSkipProposal?: string, plannedFiles?: Map<string, Buffer>) {
  const names = [...(Array.isArray(stage.inputs) ? stage.inputs : stage.inputs ? [stage.inputs] : []), ...(Array.isArray(stage.input) ? stage.input : stage.input ? [stage.input] : [])];
  let currentScope: ReturnType<typeof currentSkipScope> | undefined;
  for (const name of names) {
    if (name === "full_current_diff") continue;
    if (!state.artifacts[name]) {
      const origin = Object.entries(config.stages).find(([, step]) => stageOutput(step).includes(name))?.[0];
      if (origin && !isDevelopmentStageEnabled(state, origin)) continue;
      const last = origin && [...state.history].reverse().find(entry => entry.from === origin);
      const result = last?.outcome === "skipped" && listSkipResults(runDir).find(item => item.stage === origin && item.authorization.proposal_id === last.details?.skip_proposal);
      if (result) {
        currentScope ??= currentSkipScope(runDir, state.repo_path ?? fail("skip needs a bound Git repository"), { readOnly: skipCheckOnly });
        if (!afterDocuments(state) && !skipScopeStillApplies(state.repo_path!, result.scope, currentScope, origin)) fail(`${origin} skip authorization is stale after code or requirements changed`);
        continue;
      }
      if (last?.outcome === "skipped" && last.details?.skip_proposal === pendingSkipProposal) continue;
    }
    check(state.artifacts[name], name, plannedFiles);
  }
}

function afterDocuments(state: State) {
  return ["docs_update", "docs_review", "create_pr", "report", "merge_approval", "merge"].includes(state.stage);
}
function verifyActiveSkips(state: State, config: Config) {
  if (afterDocuments(state)) return;
  if (!["implementation_approval", "create_pr", "report", "merge_approval", "merge"].includes(state.stage)) return;
  if (!existsSync(resolve(runDir, "skip", "results"))) return;
  const active = listSkipResults(runDir).filter(result => config.stages[result.stage] &&
    !state.recheck?.stages.includes(result.stage) && (result.status === "carried"
      ? [...state.history].reverse().find(entry => entry.from === "docs_update")?.details?.skip_proposal === result.authorization.proposal_id
      : [...state.history].reverse().find(entry => entry.from === result.stage)?.outcome === "skipped" &&
        [...state.history].reverse().find(entry => entry.from === result.stage)?.details?.skip_proposal === result.authorization.proposal_id));
  if (!active.length) return;
  const worktree = state.repo_path ?? fail("skip needs a bound Git repository");
  const scope = currentSkipScope(runDir, worktree);
  for (const result of active) if (!skipScopeStillApplies(worktree, result.scope, scope, result.stage))
    fail(`${result.stage} skip authorization is stale after code or requirements changed`);
}

function invalidate(state: State, changed: string) {
  const invalid = changed === "spec" ? ["spec_review", "issue", "plan", "plan_review", "approval"]
    : changed === "plan" ? ["plan_review", "approval"]
    : changed === "pr" ? ["merge_approval", "merge_action_authorization"] : [];
  for (const key of invalid) { delete state.artifacts[key]; delete state.reviews[key]; }
  if (invalid.includes("approval")) dropMergePreauthorization(state, `the ${changed} changed`);
}
// "Merge it once the checks pass" was said of the approved Spec and Plan: a new one, or a requirement change, needs the user again.
function dropMergePreauthorization(state: State, why: string) {
  if (!state.merge_preauthorization) return;
  delete state.merge_preauthorization;
  state.history.push({ at: now(), from: state.stage, outcome: "merge_preauthorization_dropped", to: state.stage, details: { reason: why } });
}

function stageOutput(stage: any): string[] {
  return [stage?.output, ...(Array.isArray(stage?.outputs) ? stage.outputs : [])].filter(Boolean);
}

// A Run that reached the code review straight from implementation (the order before the real-environment check came
// first) has not had that check: past the review (passed or skipped) it runs before the documents; the review stands
// after it if the code is unchanged.
function afterEarlierOrderReview(state: State, config: Config, target: string): string {
  if (target !== "docs_update" || !config.stages.e2e_verify || !isDevelopmentStageEnabled(state, "e2e_verify")) return target;
  const direct = state.history.findLastIndex(entry => ["implement", "unit_verify"].includes(entry.from) && entry.to === "code_review");
  return direct >= 0 && !state.history.slice(direct).some(entry => entry.from === "e2e_verify") ? "e2e_verify" : target;
}
function verifyRecordedTests(state: State) {
  const entry = check(state.artifacts.unit_results, "unit_results");
  const report = JSON.parse(readFileSync(entry.path, "utf8"));
  // Recheck original evidence integrity, never infer new testing needs from the later delivery tree.
  verifyWorkerTests(entry.path, report.tree_sha256, undefined, state.repo_path);
}
function verifyGate(state: State, config: Config, outcome: string) {
  const stage = config.stages[state.stage];
  if (!stage) fail(`cannot transition terminal state ${state.stage}`);
  verifyActiveSkips(state, config);
  requiredInput(state, stage, config);
  if (["implement", "review_fix", "test_fix"].includes(state.stage) && !["needs_user", "fail", "unavailable"].includes(outcome)) {
    if (!state.repo_path) fail("R&D evidence requires a repository binding");
    verifyWorkerTests(check(state.artifacts.unit_results, "unit_results").path, verificationVersion(state), undefined, state.repo_path);
  }
  if (state.stage === "tr_recovery" && outcome === "done") {
    const report = check(state.artifacts.test_acceptance, "test_acceptance");
    const recovery = check(state.artifacts.tr_recovery_results, "tr_recovery_results");
    verifyTRRecovery(recovery.path, { trReport: { path: report.path, sha256: report.sha256 }, tree: verificationVersion(state),
      worktree: state.repo_path, unitResults: state.artifacts.unit_results && check(state.artifacts.unit_results, "unit_results") });
  }
  if (state.development_profile?.omit_stages.includes("code_review") && afterDocuments(state) &&
      !["needs_user", "fail", "unavailable"].includes(outcome)) verifyRecordedTests(state);
  if (stage.type === "approval") fail("approval stages require the approve command");
  // Only an outcome the stage hands in: another name (done at a check) would pass by its gate.
  if (outcomes[state.stage] && !outcomes[state.stage].includes(outcome)) fail(`outcome ${outcome} is invalid for ${state.stage}; it hands in ${outcomes[state.stage].join(", ")}`);
  if (["pass", "approved"].includes(outcome) || (stage.next && outcome === "done")) {
    for (const name of stageOutput(stage)) {
      if (!config.artifacts[name] && !projectArtifacts.has(name)) continue;
      if (stage.type === "independent_review") {
        const reviews = state.reviews[name] ?? [];
        const minimum = Number(stage.reviewer?.min_agents ?? config.defaults?.reviewer?.min_agents ?? 1);
        const unique = new Set(reviews.map(x => x.reviewer));
        if (unique.size < minimum) fail(`${name} needs ${minimum} independent reviewer(s)`);
        for (const review of reviews) {
          check(review, `${name}/${review.reviewer}`);
          for (const [input, digest] of Object.entries(review.binds ?? {})) {
            if (check(state.artifacts[input], input).sha256 !== digest) fail(`${name} review is stale after ${input} changed`);
          }
        }
      } else check(state.artifacts[name], name);
    }
    if (state.stage === "unit_verify" && outcome === "pass") {
      const evidence = JSON.parse(readFileSync(check(state.artifacts.unit_results, "unit_results").path, "utf8"));
      if (evidence.exit_code !== 0 || evidence.failed_tests !== 0) fail("unit_results must report exit_code: 0 and failed_tests: 0");
    }
    if (state.stage === "test_acceptance" && outcome === "pass") {
      const entry = check(state.artifacts.test_acceptance, "test_acceptance");
      const body = readFileSync(entry.path, "utf8").trimStart();
      if (state.artifacts.tr_recovery_results || body.startsWith("{")) {
        const report = readTRReport({ path: entry.path, sha256: entry.sha256 });
        if (report.outcome !== "pass" || report.reviewed_tree !== verificationVersion(state))
          fail("TR acceptance must pass the current delivery version");
        if (state.artifacts.tr_recovery_results) {
          const recovery = check(state.artifacts.tr_recovery_results, "tr_recovery_results");
          for (const review of state.reviews.test_acceptance ?? [])
            if (review.binds?.tr_recovery_results !== recovery.sha256)
              fail("TR acceptance must independently bind the current recovery evidence");
        }
      }
    }
    if (state.stage === "issue" && outcome === "done") {
      let issue: any;
      try { issue = JSON.parse(readFileSync(check(state.artifacts.issue, "issue").path, "utf8")); } catch { fail("issue artifact must be structured JSON"); }
      const linked = typeof issue.url === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(issue.url) && Number.isInteger(issue.number);
      // A repository with Issues turned off: the Run goes on without one, and the artifact says so.
      const none = issue.issues_disabled === true && issue.url === null;
      if (issue.run_id !== state.run_id || issue.spec_sha256 !== check(state.artifacts.spec, "spec").sha256 || !(linked || none)) {
        fail("linked Issue must bind this Run and the accepted Spec");
      }
    }
    if (state.stage === "code_review" && outcome === "pass") {
      let report: any;
      try { report = JSON.parse(readFileSync(check(state.artifacts.code_review, "code_review").path, "utf8")); } catch { fail("code_review artifact must be structured JSON"); }
      // The accepted review itself, on the very code it passed, stands as accepted: its baseline was checked then.
      // Documents may have changed since (TODO, CHANGELOG, docs/); the review base may not.
      const delivered = verificationVersion(state), accepted = state.accepted_code_review;
      const standing = accepted?.path === state.artifacts.code_review.path && accepted?.sha256 === state.artifacts.code_review.sha256 &&
        sameCode(state.repo_path, accepted.tree, delivered) && report.diff_sha256 === diffSha(state, report.review_tree ?? accepted.tree);
      // A review that read the code before documents alone changed read this delivery's code; its digest binds the version it read.
      // The report keeps the version independently read. A recorded author closure of nonblocking fixes
      // covers its later delivery without inventing another review of those repairs.
      const closed = report.nonblocking_followup?.independent_review === false && report.coverage_tree === delivered &&
        report.nonblocking_followup.reviewed_tree === report.review_tree;
      const reviewedVersion = closed ? report.review_tree : delivered;
      const readThis = (tree: unknown) => tree === undefined || typeof tree === "string" && sameCode(state.repo_path, tree, reviewedVersion);
      const boundDiff = report.diff_sha256 === diffSha(state) ||
        typeof report.review_tree === "string" && readThis(report.review_tree) && report.diff_sha256 === diffSha(state, report.review_tree);
      if (!standing && !boundDiff) fail("CodeReviewDouble report does not match the current full diff");
      if (report.blocking_count !== 0) fail("CodeReviewDouble report must state blocking_count: 0");
      if (!standing && !readThis(report.review_tree)) fail("CodeReviewDouble report reviewed another delivery version");
      // Its chain of earlier reviews and their raw evidence is still read: what it did not review again rests on them.
      if (report.review_scope?.mode === "incremental" && standing) {
        try { readAcceptedReview(state.artifacts.code_review.path, state.artifacts.code_review.sha256); }
        catch (error) { fail(`the accepted code review no longer has its evidence: ${(error as Error).message}`); }
      }
      if (report.review_scope?.mode === "incremental" && !standing) {
        const coverage = report.review_scope;
        const captured = state.artifacts.code_review.prior_review, accepted = state.accepted_code_review;
        const passed = accepted && state.history[accepted.history_index];
        if (!captured || !accepted || passed?.from !== "code_review" || passed?.outcome !== "pass" ||
            captured.path !== accepted.path || captured.sha256 !== accepted.sha256 || captured.tree !== accepted.tree ||
            coverage.prior?.path !== accepted.path || coverage.prior?.sha256 !== accepted.sha256 ||
            coverage.prior?.tree !== accepted.tree || !acceptedReviewScopeBase(state, accepted, coverage))
          fail("incremental CodeReviewDouble needs a controller-accepted baseline receipt");
        const prior = readAcceptedReview(coverage.prior?.path, coverage.prior?.sha256);
        if (reviewCoverageTree(prior) !== accepted.tree || !Array.isArray(coverage.files))
          fail("incremental CodeReviewDouble must bind its accepted baseline and affected file coverage");
        if (!state.repo_path) fail("incremental review requires the bound worktree");

      }
      // Both providers review when they can; a provider without login or quota must be named with the reason.
      const reviews = report.reviews;
      if (!Array.isArray(reviews) || !reviews.length) fail("CodeReviewDouble needs at least one completed review");
      const sourceIds = new Set(reviews.map((r: any) => r.source));
      if (sourceIds.size !== reviews.length || [...sourceIds].some(id => id !== "codex" && id !== "claude") ||
          reviews.some((r: any) => typeof r.review_id !== "string" || !r.review_id.trim())) {
        fail("CodeReviewDouble reviews must be distinct Codex or Claude receipts");
      }
      const unavailable = new Map((Array.isArray(report.unavailable) ? report.unavailable : []).map((u: any) => [u?.source, String(u?.reason ?? "").trim()]));
      for (const provider of ["codex", "claude"]) if (!sourceIds.has(provider) && !unavailable.get(provider)) fail(`CodeReviewDouble lacks a ${provider} review and gives no reason it was unavailable`);
      if (new Set(reviews.map((r: any) => r.path)).size !== reviews.length) fail("CodeReviewDouble sources must have separate evidence files");
      // A mode whose later rounds are one reviewer's: a provider that took part only in the first round names the
      // version it read then, as long as another provider read this delivery version.
      const oneLater = state.development_profile?.code_review?.later_rounds === "one_reviewer" &&
        reviews.some((r: any) => r.review_tree !== undefined && readThis(r.review_tree));
      for (const review of reviews) {
        if (!standing && !readThis(review.review_tree) && !(oneLater && review.rounds === "first"))
          fail(`CodeReviewDouble source ${review.source} reviewed another delivery version`);
        if (review.review_scope) {
          const scope = report.review_scope ?? { mode: "full" }, provider = review.review_scope;
          if (provider.mode !== scope.mode || scope.mode === "incremental" &&
              (provider.base_tree !== scope.base_tree || !Array.isArray(provider.files) ||
               JSON.stringify([...new Set(provider.files)].sort()) !== JSON.stringify([...new Set(scope.files)].sort())))
            fail(`CodeReviewDouble source ${review.source} reviewed a different scope`);
        }
        if (typeof review.path !== "string" || typeof review.sha256 !== "string" || !existsSync(review.path) || sha(readFileSync(review.path)) !== review.sha256) {
          fail(`CodeReviewDouble source ${review.source} evidence is missing or changed`);
        }
      }
    }
  }
  // Where it goes is the workflow table's: the stage's rule for this outcome, or its next; a rework records the checks to run again.
  let target: string, rework: string | undefined;
  try { ({ stage: target, rework } = nextStage(config as any, state, state.stage, outcome)); } catch (error) { fail((error as Error).message); }
  if (target! === "implement") {
    const approval = check(state.artifacts.approval, "approval");
    const binding = approval.binds ?? {};
    for (const [key, digest] of Object.entries(binds(state, ["spec", "plan"]))) if (!approvedAs(state, key, binding[key], digest)) fail(`implementation approval is stale for ${key}`);
  }
  return { target: target!, rework };
}

// The user's decision on a change proposal. Develop: the revised Spec and Plan take the place of the accepted ones
// and count as approved for implementation. Re-review: they go through Spec review again, and implementation
// then starts without another approval. Rejected: nothing changes.
type PlannedWrites = { files: Map<string, Buffer>; effects: Array<() => void> };
function applyChangeDecision(state: State, config: Config, decision: string, approval?: Entry, planned?: PlannedWrites) {
  const request = state.change_request ?? fail("no change is waiting for a decision");
  delete state.change_request;
  for (const change of state.changes ?? []) if (change.round === request.round) { change.decision = decision; change.revision = request.revision ?? 1; }
  if (decision === "change_rejected") return;
  dropMergePreauthorization(state, "the requirements changed");
  // Validate and read every input before changing either accepted file.
  const replacements = (["spec", "plan"] as const).map(name => ({
    name, entry: check(state.artifacts[name], name), body: readFileSync(request[name]),
  }));
  if (new Set(replacements.map(({ entry }) => resolve(entry.path))).size !== replacements.length ||
      new Set(replacements.map(({ entry }) => { const info = statSync(entry.path); return `${info.dev}:${info.ino}`; })).size !== replacements.length)
    fail("accepted Spec and Plan require distinct files");
  const entries = replacements.map(({ name, entry, body }) => ({ name, entry: { path: entry.path, sha256: sha(body), recorded_at: now() }, body }));
  for (const { name, entry, body } of entries) {
    state.artifacts[name] = entry;
    planned?.files.set(resolve(entry.path), body);
  }
  const replaceFiles = () => {
    state.change_application_id = beginChangeApplication(runDir, entries.map(({ entry, body }) => ({ path: entry.path, body })));
    for (const { name, entry, body } of entries) { writeFileSync(entry.path, body); keepAccepted(name, entry); }
  };
  if (planned) planned.effects.push(replaceFiles); else replaceFiles();
  state.previous_artifacts = Object.fromEntries(DOWNSTREAM.filter(key => state.artifacts[key]).map(key => [key, state.artifacts[key].path]));
  for (const key of DOWNSTREAM) { delete state.artifacts[key]; delete state.reviews[key]; }
  // Parallel progress belongs to the old Plan; the revised Plan starts its own (all packages had finished, the change waited for them).
  const parallel = resolve(runDir, "parallel-implementation.json");
  const archiveParallel = () => { if (existsSync(parallel)) renameSync(parallel, resolve(runDir, `parallel-implementation.superseded-${request.round}.json`)); };
  if (planned) planned.effects.push(archiveParallel); else archiveParallel();
  if (decision === "skipped") {
    delete state.artifacts.approval;
    return;
  }
  if (decision === "change_rereview") {
    for (const key of ["spec_review", "issue", "plan_review", "approval"]) { delete state.artifacts[key]; delete state.reviews[key]; }
    state.change_preapproved = { path: approval!.path, sha256: approval!.sha256 };
    return;
  }
  const subject = binds(state, ["spec", "plan"]);
  const path = resolve(runDir, "approvals", `implementation-change-${request.round}.json`);
  const body = JSON.stringify({ decision: "approved", mode: "change_develop", change_approval: { path: approval!.path, sha256: approval!.sha256 }, subject, at: now(), run_id: state.run_id }, null, 2) + "\n";
  writeFileSync(path, body, { mode: 0o600 });
  state.artifacts.approval = { path, sha256: sha(body), recorded_at: now(), binds: subject };
}

// A rework sends the Run back before the approval it was waiting for: that approval's email is set aside, so a fresh
// one goes out when the Run is back there (its name would otherwise be the same when the PR head did not change).
function supersedeApprovalMail(stage: string, why: string) {
  const mailDir = resolve(runDir, "mail");
  if (existsSync(mailDir)) for (const file of readdirSync(mailDir)) {
    if (!file.endsWith(".json")) continue;
    let relatedQuestion = false;
    if (stage === "change_approval") {
      const request = JSON.parse(readFileSync(resolve(mailDir, file), "utf8"));
      relatedQuestion = request.kind === "coordinator_question" && request.approval_stage === stage;
    }
    if (file.startsWith(`approval-${stage}-`) || relatedQuestion)
      renameSync(resolve(mailDir, file), resolve(mailDir, `${file}.superseded-${why}`));
  }
}

function main() {
  const command = process.argv[2];
  if (!command || command === "--help" || command === "help") { console.log(usage); return; }
  arg("run-dir", true);
  if (command === "init") {
    if (existsSync(statePath)) fail(`Run already exists: ${statePath}`);
    const workflowPath = resolve(arg("workflow") ?? resolve(import.meta.dir, "..", "workflow.yaml"));
    const { config, digest } = loadConfig(workflowPath);
    const repo = arg("repo") ? resolve(arg("repo")!) : undefined;
    if (repo && !statSync(repo).isDirectory()) fail("--repo must name a project directory");
    const mode = arg("mode") ?? "standard";
    if (!new Set(["standard", "development_test"]).has(mode)) fail("mode must be standard or development_test");
    const authorizationSource = arg("authorization-source");
    if (mode === "development_test" && !authorizationSource?.trim()) fail("development_test requires --authorization-source");
    const developmentMode = arg("development-mode"), developmentModeSource = arg("development-mode-source");
    if (developmentMode && !developmentModeSource?.trim()) fail("--development-mode requires --development-mode-source");
    if (developmentModeSource && !developmentMode) fail("--development-mode-source requires --development-mode");
    if (developmentMode !== undefined && (!Object.hasOwn(config.development_modes ?? {}, developmentMode) ||
        !Array.isArray(config.development_modes![developmentMode]?.omit_stages))) fail(`unknown development mode ${developmentMode}`);
    const initiatorSession = arg("initiator-session")?.trim(), initiatorName = arg("initiator-name")?.trim(), initiatorAuthorization = arg("initiator-authorization")?.trim();
    if ((initiatorName || initiatorAuthorization) && !initiatorSession) fail("--initiator-name and --initiator-authorization describe --initiator-session");
    if (initiatorSession && !initiatorName) fail("--initiator-session needs --initiator-name");
    mkdirSync(runDir, { recursive: true });
    const snapshot = resolve(runDir, "workflow.snapshot.yaml");
    if (existsSync(snapshot)) fail(`workflow snapshot already exists: ${snapshot}`);
    writeFileSync(snapshot, readFileSync(workflowPath), { flag: "wx" });
    const state: State = { run_id: randomUUID(), request: arg("request", true)!, workflow_path: snapshot, workflow_sha256: digest, ...(arg("workflow") ? { workflow_source: workflowPath } : {}), repo_path: repo, mode: mode as State["mode"], authorization_source: authorizationSource,
      ...(developmentMode ? { development_mode: developmentMode, development_mode_selection: { source: developmentModeSource!, at: now() },
        development_profile: { omit_stages: [...config.development_modes![developmentMode].omit_stages], workflow_sha256: digest,
          documents: "full",   // every mode's choice is frozen, the full forms included; the mode's own setting below replaces this
          ...Object.fromEntries(["documents", "owners", "approval", "code_review"].filter(key => (config.development_modes![developmentMode] as any)[key] !== undefined)
            .map(key => [key, JSON.parse(JSON.stringify((config.development_modes![developmentMode] as any)[key]))])) } } : {}),
      ...(initiatorSession ? { initiator: { kind: "session" as const, session: initiatorSession, name: initiatorName!,
        ...(initiatorAuthorization ? { authorization_text: initiatorAuthorization } : {}), recorded_at: now() } } : {}),
      stage: config.entry, created_at: now(), updated_at: now(), artifacts: {}, reviews: {}, history: [] };
    save(state); console.log(JSON.stringify({ run_id: state.run_id, stage: state.stage, state_file: statePath })); return;
  }
  const { state, config } = load();
  // --channel initiator: words from the session recorded at start (--initiator-session must name it), kept with
  // that session and the user's authorization; other channels add nothing. --actor defaults to the initiator's name.
  const initiatorSource = (channel: string): InitiatorFields => {
    if (channel !== "initiator") return {};
    try { return initiatorFields(initiatorOf(state, arg("initiator-session")), arg("user-authorization-text")); } catch (error) { fail((error as Error).message); }
  };
  // The initiator's name is the one recorded at start, so the same words cannot be reused under another --actor.
  const actorFor = (channel: string) => {
    if (channel !== "initiator") return arg("actor", true)!.trim();
    try { return initiatorOf(state, arg("initiator-session")).name; } catch (error) { fail((error as Error).message); }
  };
  const skipScope = () => currentSkipScope(runDir, state.repo_path ?? fail("skip needs a bound project directory"), { readOnly: skipCheckOnly });
  const skipStages = (stages: string[], gap: string, plannedProposal?: string) => {
    if (!stages.length || new Set(stages).size !== stages.length)
      fail("skip must name each step once");
    for (const stage of stages) if (!config.stages[stage]) fail(`unknown skip stage ${stage}`);
    const pendingPath = resolve(runDir, "runner-pending.json");
    const scope = skipScope();
    const applying = arg("decision-id");
    const decision = applying ? pendingCoordinatorDecisions(runDir).find(item => item.decision_id === applying) : undefined;
    const sameStages = (left: string[], right: string[]) => left.length === right.length &&
      JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
    const activeIntent = state.skip_intents?.find(item => item.remaining.length && sameStages(item.stages, stages));
    const preferred = plannedProposal ?? decision?.skip_proposal ?? activeIntent?.proposal_id;
    const authorized = (proposal?: string) => stages.length === 1 ? requireSkipAuthorization(runDir, stages[0], scope, proposal)
      : requireSkipGroupAuthorization(runDir, stages, scope, proposal);
    let authorization;
    try { authorization = authorized(preferred); }
    catch (error) {
      // A completed intermediate stage can change the scope of the remaining skip.
      // A direct coordinator command may then use a fresh user authorization.
      if (plannedProposal || decision || !activeIntent) throw error;
      authorization = authorized();
    }
    if (applying) {
      if (!decision || decision.action !== "skip" || decision.skip_proposal !== authorization.proposal_id ||
          JSON.stringify(decision.skip_stages) !== JSON.stringify(stages)) fail("skip decision does not match this authorization");
    }
    const recordedIntent = state.skip_intents?.find(item => item.proposal_id === authorization.proposal_id);
    if (recordedIntent && !recordedIntent.remaining.includes(state.stage)) {
      if (applying && !skipCheckOnly && !recordedIntent.decision_ids?.includes(applying)) {
        recordedIntent.decision_ids = [...new Set([...(recordedIntent.decision_ids ?? []), applying])];
        save(state);
      }
      console.log(JSON.stringify({ outcome: "already_recorded", skipped: [], remaining: recordedIntent.remaining,
        stage: state.stage, authorization: authorization.proposal_id }));
      return;
    }
    const owner = readRunLock(runDir);
    const active = (recordedIntent?.remaining ?? stages).includes(state.stage) && (existsSync(pendingPath) && !JSON.parse(readFileSync(pendingPath, "utf8")).accepted ||
      state.stage === "implement" && parallelUnfinished());
    // A running receiver serializes a skip with dispatch and hand-in acceptance.
    // Without one, an active worker request stays durable for that Run's resume.
    if (!skipCheckOnly && !applying && (active || owner && ownerIsLive(owner) && owner.pid !== process.ppid)) {
      const decision = submitCoordinatorDecision(runDir, { decision_id: randomUUID(), source_ids: [],
        expected_state_version: sha(readFileSync(statePath)), action: "skip", reason: gap,
        affected_tasks: [], verification_scope: stages, skip_stages: stages, skip_proposal: authorization.proposal_id,
        ...(authorization.coordinator_source ? (authorization.coordinator_source.observation
          ? { coordinator_observation: authorization.coordinator_source.observation }
          : { source_ids: [authorization.coordinator_source.source_id] }) : {
          user_source: { text: skipAuthorizationSource(authorization).text, channel: skipAuthorizationSource(authorization).channel,
            source_id: skipAuthorizationSource(authorization).source_id, at: skipAuthorizationSource(authorization).at } }) });
      console.log(JSON.stringify({ outcome: "queued", decision_id: decision.decision_id, stage: state.stage,
        next: "the Run receiver stops its affected workers and applies this skip; resume the same Run if its receiver is stopped" }));
      return;
    }
    const next = structuredClone(state);
    const planned: PlannedWrites = { files: new Map(), effects: [] };
    const existing = next.skip_intents?.find(item => item.proposal_id === authorization.proposal_id);
    if (existing) gap = existing.gap;
    if (existing && applying) existing.decision_ids = [...new Set([...(existing.decision_ids ?? []), applying])];
    if (activeIntent && activeIntent.proposal_id !== authorization.proposal_id) {
      const superseded = next.skip_intents?.find(item => item.proposal_id === activeIntent.proposal_id);
      if (superseded) superseded.remaining = [];
    }
    const intent = existing ?? { proposal_id: authorization.proposal_id, stages: [...stages], remaining: activeIntent && activeIntent.proposal_id !== authorization.proposal_id ? [...activeIntent.remaining] : [...stages], gap,
      ...(applying ? { decision_id: applying } : {}) };
    if (!existing) (next.skip_intents ??= []).push(intent);
    const skipped: string[] = [];
    while (intent.remaining.includes(next.stage)) {
      const stage = next.stage, configured = config.stages[stage];
      const outcome = configured.on?.skipped !== undefined ? "skipped" : configured.type === "independent_review" ? "pass" : "done";
      const onward = nextStage(config as any, next, stage, outcome).stage;
      const target = stage === "code_review" ? afterEarlierOrderReview(next, config, onward) : onward;
      // Sent to the real-environment check first: the Run comes back to the review afterwards, and its skip still stands then.
      const comesBack = target !== onward;
      if (stage === "change_approval" && next.change_request) applyChangeDecision(next, config, "skipped", undefined, planned);
      for (const name of stageOutput(configured)) { delete next.artifacts[name]; delete next.reviews[name]; }
      next.history.push({ at: now(), from: stage, outcome: "skipped", to: target,
        details: { gap, skip_proposal: authorization.proposal_id, ...(stage === "code_review" && scope.code_tree ? { skip_tree: scope.code_tree } : {}) } });
      next.stage = target;
      if (!comesBack) intent.remaining = intent.remaining.filter(item => item !== stage);
      if (!skipped.includes(stage)) skipped.push(stage);
    }
    // Missing inputs are represented by the authorized skip record, never a fabricated passing artifact.
    if (skipped.length && config.stages[next.stage]) requiredInput(next, config.stages[next.stage], config, authorization.proposal_id, planned.files);
    if (skipCheckOnly) { console.log(JSON.stringify({ outcome: "validated", skipped, remaining: intent.remaining, stage: next.stage, authorization: authorization.proposal_id })); return; }
    for (const effect of planned.effects) effect();
    for (const stage of skipped) recordSkipResult(runDir, stage, "skipped", scope, { gap }, authorization);
    save(next);
    console.log(JSON.stringify({ from: stages[0], outcome: skipped.length ? "skipped" : "planned", skipped, remaining: intent.remaining, stage: next.stage,
      authorization: authorization.proposal_id }));
  };
  if (command === "apply-planned-skip") {
    const intent = state.skip_intents?.find(item => item.remaining.includes(state.stage));
    if (!intent) { console.log(JSON.stringify({ skipped: [], stage: state.stage })); return; }
    skipStages(intent.stages, intent.gap, intent.proposal_id); return;
  }
  if (command === "tree-sha") {
    if (!state.repo_path) fail("Run has no repository binding");
    console.log(verificationVersion(state)); return;
  }
  if (command === "continue-legacy-unit") {
    if (state.stage !== "unit_verify") fail("this command only settles an old unit_verify stage");
    const entry = check(state.artifacts.unit_results, "unit_results");
    if (!state.repo_path) fail("cannot check the legacy tested version without a repository");
    const tree = verificationVersion(state);
    const verifiedPath = resolve(runDir, "verified-trees.json");
    const verified = existsSync(verifiedPath) ? JSON.parse(readFileSync(verifiedPath, "utf8")) : {};
    verifyWorkerTests(entry.path, tree, { ...entry, tree: verified.unit_tree }, state.repo_path);
    const next = legacyUnitContinuation(config as any, state);
    save(next); console.log(JSON.stringify({ from: "unit_verify", stage: next.stage, evidence: entry.path, execution: "existing_worker_evidence" })); return;
  }
  if (command === "continue-retired-test") {
    const from = state.stage, outcome = arg("outcome") ?? "retired";
    if (!new Set(["test_acceptance", "tr_recovery"]).has(from) || config.stages[from]) fail("this command only settles a retired TR stage");
    const allowed = from === "test_acceptance" ? ["retired", "pass", "supplement", "external_block"] : ["retired", "done"];
    if (!allowed.includes(outcome)) fail(`invalid retired ${from} outcome ${outcome}`);
    const pendingPath = resolve(runDir, "runner-pending.json");
    const pending = existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, "utf8")) : undefined;
    if (pending && !pending.accepted && (pending.stage !== from || !arg("task") || arg("task") !== pending.task))
      fail("the old Task must be settled by its original runner before migration");
    const historicalArtifact = arg("artifact");
    if (historicalArtifact) {
      if (!pending || pending.accepted || !arg("task") || arg("task") !== pending.task)
        fail("a retired Task artifact must be bound to its original pending Task");
      const path = resolve(historicalArtifact);
      if (!existsSync(path)) fail(`retired Task artifact is missing: ${path}`);
      state.artifacts[from === "test_acceptance" ? "test_acceptance" : "tr_recovery_results"] =
        { path, sha256: sha(readFileSync(path)), recorded_at: now() };
    }
    const trReport = state.artifacts.test_acceptance;
    if ((outcome === "supplement" || from === "tr_recovery") &&
      (!trReport || !existsSync(trReport.path) || sha(readFileSync(trReport.path)) !== trReport.sha256))
      fail("retired TR recovery requires its original gap report before QA can close it");
    let currentTRPass = false;
    if (from === "test_acceptance" && outcome === "pass" && trReport) {
      try {
        const report = readTRReport(trReport);
        currentTRPass = report.outcome === "pass" && sameCode(state.repo_path, report.reviewed_tree, verificationVersion(state));
      } catch { /* Keep the old report as history; QA must check what it actually proves. */ }
    }
    const target = outcome === "external_block" ? "blocked"
      : outcome === "retired" || outcome === "supplement" || from === "tr_recovery" || outcome === "pass" && !currentTRPass
        ? routeDevelopmentStage(config as any, state, "e2e_verify") : "docs_update";
    delete state.recheck;
    if (target === "docs_update") { delete state.route; delete state.route_until; }
    state.stage = target;
    state.history.push({ at: now(), from, outcome: outcome === "pass" && !currentTRPass ? "retired_pass_unverified" : `retired_${outcome}`, to: target,
      details: { reason: "TR and TR_Recovery were removed; historical Task and artifacts remain recorded", ...(pending && !pending.accepted ? { task: pending.task } : {}) } });
    save(state); console.log(JSON.stringify({ from, outcome, stage: target, task: pending?.task ?? null })); return;
  }
  if (command === "diff-sha") { console.log(diffSha(state, arg("tree") || undefined)); return; }
  if (command === "audit") {
    const event = arg("event", true)!;
    if (event !== "unit_scope_retry" || state.stage !== "unit_verify") fail("unsupported audit event or stage");
    const path = resolve(arg("evidence", true)!);
    if (!existsSync(path)) fail(`audit evidence missing: ${path}`);
    state.history.push({ at: now(), from: state.stage, outcome: event, to: state.stage, details: { evidence_path: path, evidence_sha256: sha(readFileSync(path)) } });
    save(state); console.log(JSON.stringify({ event, stage: state.stage, evidence: path })); return;
  }
  if (command === "bind-repo") {
    const allowed = new Set(["spec", "spec_review", "plan", "plan_review", "clarify", "implementation_approval"]);
    if (!allowed.has(state.stage) || state.artifacts.code_review || state.reviews.code_review?.length) fail("repository binding is closed after implementation approval or code review evidence");
    const repo = realpathSync(resolve(arg("repo", true)!));
    const gitRoot = realpathSync(git(repo, ["rev-parse", "--show-toplevel"]).toString().trim());
    if (gitRoot !== repo) fail(`--repo must be the Git worktree root: ${gitRoot}`);
    const head = git(repo, ["rev-parse", "--verify", "HEAD"]).toString().trim();
    const confirmedPath = realpathSync(resolve(arg("confirm-path", true)!));
    const confirmedHead = arg("confirm-head", true)!;
    if (confirmedPath !== repo || confirmedHead !== head) fail("explicitly confirmed Git path/HEAD do not match current repository");
    const worktree = orcaWorktree(repo);
    if (realpathSync(resolve(worktree.path)) !== repo || worktree.head !== head) fail("Orca worktree path/HEAD do not match the confirmed Git repository");
    if (state.repo_path && realpathSync(state.repo_path) !== repo) fail(`Run is already bound to another repository: ${state.repo_path}`);
    if (state.repo_path && state.orca_worktree_id && state.orca_worktree_id !== worktree.id) fail("Orca worktree identity changed for this Run");
    state.repo_path = repo; state.repo_head_at_binding = head; state.orca_worktree_id = worktree.id;
    state.history.push({ at: now(), from: state.stage, outcome: "bind_repo", to: state.stage, details: { repo_path: repo, head, orca_worktree_id: worktree.id } });
    save(state);
    console.log(JSON.stringify({ repo_path: repo, head, orca_worktree_id: worktree.id, stage: state.stage })); return;
  }
  if (command === "status") {
    const view = { run_id: state.run_id, stage: state.stage, request: state.request, development_mode: state.development_mode ?? "full", artifacts: Object.keys(state.artifacts), reviews: Object.fromEntries(Object.entries(state.reviews).map(([k,v]) => [k, v.map(r => r.reviewer)])), history: state.history };
    console.log(arg("json") !== undefined || process.argv.includes("--json") ? JSON.stringify(view, null, 2) : `${view.run_id}: ${view.stage}\nArtifacts: ${view.artifacts.join(", ") || "none"}`); return;
  }
  if (command === "record") {
    const name = arg("artifact", true)!;
    if (!config.artifacts[name] && !projectArtifacts.has(name)) fail(`unknown artifact ${name}`);
    const stage = config.stages[state.stage] ?? (state.stage === "unit_verify" ? { type: "legacy_unit_evidence", output: "unit_results" }
      : state.stage === "tr_recovery" ? { type: "legacy_worker_verification" } : undefined);
    // The implementation notes are a record, not an approved artifact: fixes after implementation
    // (review_fix, test_fix and later) keep them current, so they may be recorded again in any stage
    // after implementation, review and approval stages included, without touching anything else.
    if (name === "implementation" && state.artifacts.implementation && POST_IMPLEMENT.has(state.stage) && !stageOutput(stage).includes(name)) {
      const file = resolve(arg("file", true)!);
      if (file !== state.artifacts.implementation.path) fail("the implementation notes can only be recorded again at their own path");
      if (!existsSync(file)) fail(`missing file ${file}`);
      state.artifacts.implementation = { ...state.artifacts.implementation, sha256: sha(readFileSync(file)), recorded_at: now() };
      save(state); console.log(JSON.stringify({ artifact: name, sha256: state.artifacts.implementation.sha256, notes_update: true })); return;
    }
    if (stage?.type === "approval") fail("approval artifacts must be created with approve");
    const workerVerification = name === "unit_results" && ["implement", "review_fix", "test_fix", "tr_recovery", "code_review", "e2e_verify", "docs_update", "merge", "unit_verify"].includes(state.stage);
    if (!stageOutput(stage).includes(name) && !workerVerification) fail(`${state.stage} does not produce ${name}`);
    const file = resolve(arg("file", true)!);
    if (!existsSync(file)) fail(`missing file ${file}`);
    if (name === "test_acceptance" && (state.artifacts.tr_recovery_results || readFileSync(file, "utf8").trimStart().startsWith("{"))) {
      const report = readTRReport({ path: file, sha256: sha(readFileSync(file)) });
      if (report.reviewed_tree !== verificationVersion(state)) fail("TR report must review the current delivery version");
    }
    if (workerVerification) {
      if (!state.repo_path) fail("R&D verification requires a repository binding");
      const prior = state.artifacts.unit_results;
      const verifiedPath = resolve(runDir, "verified-trees.json");
      const verified = existsSync(verifiedPath) ? JSON.parse(readFileSync(verifiedPath, "utf8")) : {};
      verifyWorkerTests(file, verificationVersion(state), prior ? { ...prior, tree: verified.unit_tree } : undefined, state.repo_path);
    }
    const entry: Entry = { path: file, sha256: sha(readFileSync(file)), recorded_at: now() };
    if (name === "code_review") {
      let report: any = {};
      try { report = JSON.parse(readFileSync(file, "utf8")); } catch { /* the pass gate rejects non-JSON reports */ }
      if (report.review_scope?.mode === "incremental") {
        const accepted = state.accepted_code_review, prior = report.review_scope.prior;
        const passed = accepted && state.history[accepted.history_index];
        const existing = state.artifacts.code_review;
        if (!accepted || passed?.from !== "code_review" || passed?.outcome !== "pass" ||
            !existing || !(existing.path === accepted.path && existing.sha256 === accepted.sha256 ||
              existing.path === entry.path && existing.sha256 === entry.sha256 &&
              existing.prior_review?.path === accepted.path && existing.prior_review.sha256 === accepted.sha256 &&
              existing.prior_review.tree === accepted.tree && existing.prior_review.history_index === accepted.history_index) ||
            prior?.path !== accepted.path || prior?.sha256 !== accepted.sha256 ||
            prior?.tree !== accepted.tree || !acceptedReviewScopeBase(state, accepted, report.review_scope))
          fail("incremental CodeReviewDouble requires the actual previously accepted report");
        readAcceptedReview(accepted.path, accepted.sha256);
        entry.prior_review = { ...accepted };
      }
    }
    if (stage.type === "independent_review") {
      const reviewer = arg("reviewer", true)!;
      if (reviewer === "coordinator" || reviewer === "producer") fail("reviewer must be an independent agent identity");
      entry.reviewer = reviewer; entry.model = arg("model");
      const input = Array.isArray(stage.input) ? stage.input : [stage.input];
      const optional = Array.isArray(stage.optional_inputs) ? stage.optional_inputs : stage.optional_inputs ? [stage.optional_inputs] : [];
      entry.binds = binds(state, [...input.filter((x: string) => config.artifacts[x] || projectArtifacts.has(x)),
        ...optional.filter((x: string) => state.artifacts[x])]);
      const reviews = state.reviews[name] ?? [];
      state.reviews[name] = [...reviews.filter(r => r.reviewer !== reviewer), entry];
      state.artifacts[name] = entry;
    } else {
      invalidate(state, name);
      state.artifacts[name] = entry;
      keepAccepted(name, entry);
      if (name === "change_proposal" && state.change_request) {
        // The user approves the drafts as the proposal describes them; later edits to the drafts void the approval.
        state.change_request.spec_sha256 = sha(readFileSync(state.change_request.spec));
        state.change_request.plan_sha256 = sha(readFileSync(state.change_request.plan));
      }
    }
    save(state); console.log(JSON.stringify({ artifact: name, sha256: entry.sha256, reviewer: entry.reviewer })); return;
  }
  if (command === "transition") {
    const outcome = arg("outcome", true)!;
    const from = state.stage;
    if (from === "clarify") fail("clarify requires answer with a recorded user response");
    // A failure goes to whoever fixes it and the checks run again, each only on what changed (workflow.yaml's on entries).
    const gate = verifyGate(state, config, outcome), trigger = gate.rework;
    let target = gate.target;
    if (from === "code_review" && outcome === "pass") target = afterEarlierOrderReview(state, config, target);
    if (from === "e2e_verify" && outcome === "unavailable" && target !== "blocked") {
      const scope = skipScope();
      recordSkipResult(runDir, "e2e_verify", "skipped", scope,
        { gap: "Real-environment verification was unavailable; its acceptance criteria remain unverified." });
    }
    if (trigger) delete state.artifacts.merge_approval;
    if (target === "clarify") {
      if (!["spec", "plan"].includes(from)) fail("only the producing Agent can ask a user question");
      const path = resolve(arg("question-file", true)!);
      let question: any;
      try { question = JSON.parse(readFileSync(path, "utf8")); } catch { fail("question-file must be valid JSON"); }
      if (typeof question.question !== "string" || !question.question.trim() || !Array.isArray(question.options) || question.options.length < 2 ||
        question.options.some((option: any) => typeof option?.label !== "string" || !option.label.trim() || (option.impact !== undefined && typeof option.impact !== "string"))) {
        // An impact per option helps the user decide, but a question without them can still be answered.
        fail("question-file needs a question and at least two labeled options");
      }
      state.pending_question = { path, sha256: sha(readFileSync(path)), from };
      state.previous_stage = from;
    }
    // A review stage entered again starts with no verdicts: earlier ones judged older inputs.
    const targetStage = config.stages[target];
    if (targetStage?.type === "independent_review" && targetStage.output !== undefined) { delete state.reviews[targetStage.output]; delete state.artifacts[targetStage.output]; }
    state.stage = target;
    if (from === "code_review" && outcome === "pass") {
      const accepted = check(state.artifacts.code_review, "code_review");
      // Bound to the version the review read (documents may have changed since); the same review accepted again keeps it.
      const again = state.accepted_code_review?.path === accepted.path && state.accepted_code_review?.sha256 === accepted.sha256;
      let read: unknown;
      try { read = reviewCoverageTree(JSON.parse(readFileSync(accepted.path, "utf8"))); } catch { /* not structured: the current version */ }
      const delivered = verificationVersion(state);
      state.accepted_code_review = { path: accepted.path, sha256: accepted.sha256, history_index: state.history.length,
        tree: again ? state.accepted_code_review!.tree : typeof read === "string" && sameCode(state.repo_path, read, delivered) ? read : delivered };
    }
    state.history.push({ at: now(), from, outcome, to: target,
      ...(target === "clarify" ? { details: { question_path: state.pending_question!.path, question_sha256: state.pending_question!.sha256 } } : trigger ? { details: { trigger } } : {}) });
    save(state); console.log(JSON.stringify({ from, outcome, stage: target })); return;
  }
  if (command === "back") {
    // The coordinator's one way past a stop that needs judgment: send the Run back to an earlier stage with
    // the reason. Only backwards, so every gate after that stage is passed again; never across the user's
    // implementation approval (that is a requirement change).
    const requestedTarget = arg("to", true)!;
    const { target, blockedAt, to } = validateBackTarget(state, requestedTarget, config);
    const reason = arg("reason", true)!.trim(), from = state.stage;
    if (!reason) fail("back needs --reason");
    if (!(blockedAt && target === blockedAt)) { delete state.route; delete state.route_until; delete state.recheck; }
    // Stages after the target run again; their reviews start with no verdicts.
    // An earlier planned group skip must not keep claiming a later stage after a deliberate back.
    // The user can authorize the renewed group at its new code/requirement version.
    state.skip_intents = state.skip_intents?.filter(intent => !intent.stages.some(stage => BACK_ORDER.indexOf(stage) >= to));
    for (const name of BACK_ORDER.slice(to)) {
      const stage = config.stages[name];
      if (stage?.type === "independent_review" && stage.output !== undefined) { delete state.reviews[stage.output]; delete state.artifacts[stage.output]; }
    }
    // The PR changes when the work is redone, so the user decides on the merge again.
    if (to < BACK_ORDER.indexOf("merge")) delete state.artifacts.merge_approval;
    state.stage = target;
    state.history.push({ at: now(), from, outcome: "sent_back", to: target, details: { reason,
      ...(arg("decision-id") ? { decision_id: arg("decision-id")! } : {}), ...(blockedAt ? { blocked_at: blockedAt } : {}) } });
    save(state); console.log(JSON.stringify({ from, outcome: "sent_back", stage: target })); return;
  }
  if (command === "cancel") {
    // The user stops the Run (an Issue they closed, a requirement they dropped, a Run left blocked). It only
    // stops work, so any stage may end here; nothing after it runs, and a slot it held is freed.
    const reason = arg("reason", true)!.trim(), actor = arg("actor", true)!.trim(), from = state.stage;
    if (!reason || !actor) fail("cancel needs --reason and --actor (who asked for it)");
    if (["complete", "cancelled"].includes(from)) fail(`the Run is already ${from}`);
    state.stage = "cancelled";
    state.history.push({ at: now(), from, outcome: "cancelled", to: "cancelled", details: { reason, actor } });
    save(state);
    // The workers a blocked Run kept are let go now (the runner's cleanup closes their terminals); best effort.
    if (existsSync(resolve(runDir, "runner.json"))) spawnSync(process.execPath, [resolve(import.meta.dir, "workflow-runner.ts"), "cleanup", "--run-dir", runDir], { encoding: "utf8", timeout: 120_000 });
    console.log(JSON.stringify({ from, outcome: "cancelled", stage: "cancelled" })); return;
  }
  if (command === "skip-stage") {
    const gap = arg("reason", true)!.trim();
    if (!gap) fail("skip-stage needs a concrete evidence gap");
    skipStages([arg("stage") ?? state.stage], gap);
    return;
  }
  if (command === "skip-stages") {
    const gap = arg("reason", true)!.trim();
    const stages = process.argv.flatMap((value, index, args) => value === "--stage" ? [args[index + 1]] : []).filter(Boolean);
    if (!gap || stages.length < 2) fail("skip-stages needs at least two --stage values and a concrete evidence gap");
    skipStages(stages, gap);
    return;
  }
  if (command === "waive-review") {
    const stage = state.stage;
    if (!waivableReviews.includes(stage)) fail(`${stage} cannot waive its review`);
    const runnerFile = resolve(runDir, "runner.json");
    const limit = reviewLimit(config, existsSync(runnerFile) ? JSON.parse(readFileSync(runnerFile, "utf8")) : undefined, stage);
    const rounds = reviewRounds(state.history, stage);
    if (!limit || rounds < limit) fail(`${stage} has had ${rounds} review round(s); its limit is ${limit ?? "not set"}`);
    skipStages([state.stage], `No fresh independent review after ${rounds} rounds; the last revision remains unverified.`);
    return;
  }
  if (command === "answer") {
    if (state.stage !== "clarify" || !state.pending_question || !state.previous_stage || state.pending_question.from !== state.previous_stage) {
      fail("Run has no pending clarification question");
    }
    const question = state.pending_question;
    if (!existsSync(question.path) || sha(readFileSync(question.path)) !== question.sha256) fail("pending question changed; restore it before answering");
    const answer = arg("text", true)!.trim();
    const channel = arg("channel", true)!;
    if (!["conversation", "email", "initiator"].includes(channel)) fail("answer needs a conversation|email|initiator channel");
    const actor = actorFor(channel), from = initiatorSource(channel);
    if (!answer || !actor) fail("answer needs nonempty text and actor");
    const message_id = arg("message-id");
    const answered_at = now();
    state.clarifications = [...(state.clarifications ?? []), { question_path: question.path, question_sha256: question.sha256, answer, actor, channel, message_id, answered_at, ...from }];
    const target = state.previous_stage;
    delete state.pending_question;
    delete state.previous_stage;
    state.stage = target;
    state.history.push({ at: answered_at, from: "clarify", outcome: "answered", to: target,
      details: { question_sha256: question.sha256, actor, channel, ...(message_id ? { message_id } : {}) } });
    save(state); console.log(JSON.stringify({ stage: target, answer_recorded: true })); return;
  }
  // "Merge it once the checks pass": the user's words, recorded once after implementation is approved. The runner merges a
  // delivered PR whose checks all passed on their strength (approve --preauthorized), each commit once, until revoked.
  if (command === "preauthorize-merge") {
    if (process.argv.includes("--revoke")) {
      if (!state.merge_preauthorization) fail("no merge pre-authorization to revoke");
      // A worker resolving a conflict with main at the merge hands in to that stage: revoke once it has.
      const pendingFile = resolve(runDir, "runner-pending.json");
      if (state.stage === "merge" && existsSync(pendingFile) && JSON.parse(readFileSync(pendingFile, "utf8")).stage === "merge") fail("a worker is resolving a conflict with main for the merge; revoke after it hands in");
      const from = state.stage;
      delete state.merge_preauthorization;
      // A merge approved on those words and not yet done goes back to waiting for the user.
      const pending = state.stage === "merge" && state.artifacts.merge_approval ? JSON.parse(readFileSync(state.artifacts.merge_approval.path, "utf8")) : undefined;
      if (pending?.preauthorized_at) { delete state.artifacts.merge_approval; state.stage = "merge_approval"; }
      state.history.push({ at: now(), from, outcome: "merge_preauthorization_revoked", to: state.stage, details: { reason: arg("reason", true)! } });
      save(state); console.log(JSON.stringify({ merge_preauthorization: false })); return;
    }
    if (!state.artifacts.approval) fail("pre-authorize the merge after implementation is approved");
    if (["merge", "complete", "cancelled"].includes(state.stage)) fail(`the Run is at ${state.stage}: nothing is waiting to be merged`);
    const channel = arg("channel", true)!;
    if (!["conversation", "initiator"].includes(channel)) fail("record the user's or the initiator's words from the conversation (an email reply is read and relayed by the coordinator)");
    const actor = actorFor(channel), from = initiatorSource(channel), sourceText = arg("source-text", true)!, sourceTime = arg("source-time", true)!;
    if (!actor || !sourceText.trim() || Number.isNaN(Date.parse(sourceTime))) fail("needs --actor, the exact --source-text and --source-time");
    state.merge_preauthorization = { actor, channel, source_text: sourceText, source_time: sourceTime, recorded_at: now(), ...from };
    state.history.push({ at: now(), from: state.stage, outcome: "merge_preauthorized", to: state.stage });
    save(state); console.log(JSON.stringify({ merge_preauthorization: true, stage: state.stage, remaining_merge_gates: mergeGateStatus(readWorkflow(workflowOf(state)), state) })); return;
  }
  if (command === "approve" || command === "authorize-merge") {
    const actionOnly = command === "authorize-merge";
    if (actionOnly && (state.stage !== "merge" || [...state.history].reverse().find(entry => entry.from === "merge_approval")?.outcome !== "skipped"))
      fail("authorize-merge applies to the merge action after its approval stage was explicitly skipped");
    if (actionOnly && arg("decision", true) !== "workflow_merge_approved") fail("authorize-merge needs the explicit workflow_merge_approved action decision");
    const approvalStage = actionOnly ? "merge_approval" : state.stage;
    const stage = config.stages[approvalStage];
    if (stage?.type !== "approval") fail(`not at approval stage: ${state.stage}`);
    verifyActiveSkips(state, config);
    if ((state.changes ?? []).some(change => !change.applied_at)) fail("a requirement change is waiting; resume the runner so it is written up before anything is approved");
    // While a bug waits at merge approval, only another one may be recorded (an event that goes the test loop's way).
    const pendingRule = stage.on?.[arg("decision") ?? ""];
    if (approvalStage === "merge_approval" && (state.bugs ?? []).some(bug => !bug.applied_at) && !(pendingRule?.event && config.events?.[pendingRule.event]?.fix)) fail("a bug is waiting; resume the runner so it is fixed before the merge is approved");
    requiredInput(state, stage, config);
    let subject: Record<string, string>;
    if (state.stage === "change_approval") { try { subject = changeSubject(state); } catch (error) { fail((error as Error).message); } }
    else subject = state.stage === "implementation_approval" ? binds(state, ["spec", "plan"]) : binds(state, ["pr"]);
    if (approvalStage === "merge_approval") {
      if (state.development_profile?.omit_stages.includes("code_review") && arg("decision") === "workflow_merge_approved") verifyRecordedTests(state);
      let pr: any;
      try { pr = JSON.parse(readFileSync(state.artifacts.pr.path, "utf8")); } catch { fail("pr artifact must be valid JSON"); }
      if (typeof pr.url !== "string" || !/^https?:\/\//.test(pr.url) || typeof pr.head_commit !== "string" || !/^[0-9a-f]{7,40}$/i.test(pr.head_commit)) fail("pr artifact requires url and head_commit");
      subject.pr_url = pr.url;
      subject.head_commit = pr.head_commit;
    }
    let evidence: ApprovalEvidence, mailRequest: { path: string; sha256: string } | undefined;
    const requestArg = arg("mail-request");
    const preauthorized = process.argv.includes("--preauthorized");
    if (preauthorized) {
      // The user's earlier words stand for this commit: only for the merge, and only as recorded.
      if (approvalStage !== "merge_approval" || actionOnly || arg("decision", true) !== "workflow_merge_approved") fail("--preauthorized approves the merge only");
      const pre = state.merge_preauthorization ?? fail("the user has not pre-authorized the merge");
      evidence = { decision: "workflow_merge_approved", actor: pre.actor, channel: pre.channel, source_text: pre.source_text, source_time: pre.source_time, preauthorized_at: pre.recorded_at,
        ...(pre.initiator_session ? { initiator_session: pre.initiator_session } : {}), ...(pre.user_authorization_text ? { user_authorization_text: pre.user_authorization_text } : {}) } as ApprovalEvidence;
    } else if (requestArg) {
      const path = resolve(requestArg);
      if (dirname(path) !== resolve(runDir, "mail")) fail("approval mail request must be in this Run's mail directory");
      let request: any;
      try { request = JSON.parse(readFileSync(path, "utf8")); } catch { fail("approval mail request must be JSON"); }
      if (request.run_id !== state.run_id) fail("approval mail request belongs to a different Run");
      // The decision is read from one reply; the user may have written again since. It binds only to the
      // latest one, so a later "wait" is never recorded as the evidence for an earlier "yes".
      const named = arg("message-id"), latest = request.reply?.message_id;
      if (named && named !== latest) fail((request.earlier_replies ?? []).some((item: any) => item?.message_id === named)
        ? `the user wrote again after reply ${named} (latest: ${latest}); read the latest reply and decide from it`
        : `reply ${named} is not recorded for this mail`);
      if (!named && request.earlier_replies?.length) fail(`the user has replied ${request.earlier_replies.length + 1} times to this mail; name the reply you decided from with --message-id (only the latest, ${latest}, is accepted)`);
      try { evidence = emailApproval(request, approvalStage, subject, arg("decision", true)!); } catch (error) { fail((error as Error).message); }
      mailRequest = { path, sha256: sha(readFileSync(path)) };
    } else {
      const channel = arg("channel", true)!;
      if (!["conversation", "initiator"].includes(channel)) fail("email approval must use --mail-request");
      const actor = actorFor(channel), from = initiatorSource(channel), sourceText = arg("source-text", true)!, sourceTime = arg("source-time", true)!;
      if (!actor || !sourceText.trim() || Number.isNaN(Date.parse(sourceTime))) fail(`${channel} approval needs --actor, the exact --source-text and --source-time`);
      if (approvalStage === "change_approval" && Number(state.change_request?.revision ?? 1) >= 2) {
        const revised = state.history.findLast(entry => entry.outcome === "change_proposal_revised" &&
          entry.details?.revision === String(state.change_request!.revision));
        if (revised && Date.parse(sourceTime) < Date.parse(revised.at))
          fail("conversation approval predates the current proposal revision; obtain a decision for this revision");
      }
      evidence = { decision: arg("decision", true)!, actor, channel: channel as ApprovalEvidence["channel"], source_text: sourceText, source_time: sourceTime, ...from };
    }
    const decision = evidence!.decision;
    // The decision's rule in workflow.yaml: a stage; back (where a requirement change interrupted the Run); or an event
    // to record (a bug, a requirement change), which the runner applies while the Run waits here.
    const rule = stage.on?.[decision];
    const recorded: string | undefined = rule && typeof rule === "object" ? rule.event : undefined;
    const target = rule === "back" ? state.change_request?.from : recorded ? state.stage : typeof rule === "string" ? routeDevelopmentStage(config as any, state, rule) : undefined;
    if (!target) fail(`invalid approval decision ${decision}`);
    // An event is recorded only where the workflow takes it, or it would wait here for ever.
    if (recorded && !accepts(config, state, recorded)) fail(`${decision} records ${recorded}, which the workflow does not take at ${state.stage} (events.${recorded}.accepted_at)`);
    if (!stage.channels?.includes(evidence!.channel)) fail(`unsupported approval channel ${evidence!.channel}`);
    // Pre-authorized words approve each commit once (a repair after failed checks is a new commit to merge).
    const eventId = evidence!.message_id ?? sha(`${evidence!.channel}\0${evidence!.actor}\0${evidence!.source_time}\0${evidence!.source_text}${preauthorized ? `\0${subject.head_commit}` : ""}`);
    if (state.approval_events?.includes(eventId)) fail("approval source message was already used");
    if (recorded) {
      // The user's words become the event: a bug (or a change to land) goes the test loop's way, a requirement change
      // is written up for one confirmation, and "keep it as it is" comes back here to decide again.
      const entry = { text: evidence!.source_text, actor: evidence!.actor, channel: evidence!.channel,
        ...(evidence!.message_id ? { message_id: evidence!.message_id } : {}), requested_at: now(), requested_stage: state.stage,
        ...(evidence!.initiator_session ? { initiator_session: evidence!.initiator_session } : {}),
        ...(evidence!.user_authorization_text ? { user_authorization_text: evidence!.user_authorization_text } : {}) };
      if (config.events?.[recorded]?.write_up) state.changes = [...(state.changes ?? []), entry];
      else state.bugs = [...(state.bugs ?? []), { ...(recorded === "change_landed" ? { kind: "change" as const } : {}), ...entry }];
      state.approval_events = [...(state.approval_events ?? []), eventId];
      const count = config.events?.[recorded]?.write_up ? { change_recorded: String(state.changes!.length) } : { bug_recorded: String(state.bugs!.length) };
      state.history.push({ at: now(), from: state.stage, outcome: decision, to: state.stage, details: { ...count, event: recorded } });
      save(state); console.log(JSON.stringify({ from: state.stage, decision, stage: state.stage, event: recorded, ...Object.fromEntries(Object.entries(count).map(([key, value]) => [key, Number(value)])) })); return;
    }
    if (state.stage === "implementation_approval") {
      for (const name of ["spec_review", "plan_review"]) {
        if (!isDevelopmentStageEnabled(state, name)) continue;
        const skipped = [...state.history].reverse().find(entry => entry.from === name);
        if (skipped?.outcome === "skipped" && listSkipResults(runDir).some(result => result.stage === name && result.status === "skipped" &&
            result.authorization.proposal_id === skipped.details?.skip_proposal)) continue;
        const records = state.reviews[name] ?? [];
        if (!records.length) fail(`missing ${name}`);
        for (const record of records) check(record, name);
      }
    }
    const name = actionOnly ? "merge_action_authorization" : stage.output;
    // Each change decision keeps its own file, so earlier approvals stay as evidence.
    const path = actionOnly ? resolve(runDir, "approvals", "merge-action.json") : state.stage === "change_approval" ? resolve(runDir, "approvals", `change-${state.change_request!.round}.json`) : resolve(runDir, config.artifacts[name]);
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify({ ...evidence!, mail_request: mailRequest, subject, stage: state.stage, at: now(), run_id: state.run_id }, null, 2) + "\n";
    writeFileSync(path, body, { mode: 0o600 });
    state.artifacts[name] = { path, sha256: sha(body), recorded_at: now(), binds: subject };
    if (state.stage === "change_approval") applyChangeDecision(state, config, decision, state.artifacts[name]);
    const from = state.stage; state.stage = target;
    state.approval_events = [...(state.approval_events ?? []), eventId];
    state.history.push({ at: now(), from, outcome: actionOnly ? "action_authorized" : decision, to: target });
    save(state); console.log(JSON.stringify({ from, decision, stage: target, approval: path })); return;
  }
  if (command === "carry-docs") {
    // The project documents stand as reviewed when this round leaves them alone (an outside reading of its reach,
    // --reason): only while they and their passed review are still the recorded versions.
    if (state.stage !== "docs_update") fail(`documents are carried at docs_update; the Run is at ${state.stage}`);
    const reason = arg("reason", true)!.trim();
    if (!reason) fail("carry-docs needs --reason");
    const skipVersion = skipScope();
    const authorization = requireSkipAuthorization(runDir, "docs_review", skipVersion);
    // Only on the runner's outside reading that this round leaves the documents alone, never on a say-so; or, after
    // they were updated (--unchanged), when every document the passed review read is still that version (checked below).
    const unchanged = process.argv.includes("--unchanged");
    // Unchanged documents are carried only once this round's docs stage handed them in: every document recorded since it began.
    if (unchanged) {
      const entered = [...state.history].reverse().find(entry => entry.to === "docs_update")?.at ?? "";
      if (!["functional_spec", "project_design", "related_docs", "changelog"].every(name => (state.artifacts[name]?.recorded_at ?? "") >= entered && entered))
        fail("the docs stage has not handed in the documents this round");
    }
    let scope: any;
    if (!unchanged) {
      try { scope = JSON.parse(readFileSync(resolve(runDir, "scope.json"), "utf8")); } catch { fail("no reading of this round's reach; the documents are updated and reviewed"); }
      if (scope.docs !== false) fail("this round's reach includes the documents");
    }
    for (const name of ["functional_spec", "project_design", "related_docs", "changelog"]) check(state.artifacts[name], name);
    const reviews = state.reviews.docs_review ?? [];
    // Only a review whose latest verdict was a pass, by as many reviewers as the stage asks for: a "revise" keeps its records too.
    if ([...state.history].reverse().find(entry => entry.from === "docs_review")?.outcome !== "pass") fail("the latest docs review did not pass");
    const minimum = Number(config.stages.docs_review?.reviewer?.min_agents ?? config.defaults?.reviewer?.min_agents ?? 1);
    if (!reviews.length || new Set(reviews.map(review => review.reviewer)).size < minimum) fail("no passed docs review to carry");
    if (reviews.some(review => review.reviewer === "workflow-runner:review-limit")) fail("a waived review is not previous independent evidence");
    for (const review of reviews) {
      check(review, `docs_review/${review.reviewer}`);
      for (const [input, digest] of Object.entries(review.binds ?? {})) if (check(state.artifacts[input], input).sha256 !== digest) fail(`docs_review is stale after ${input} changed`);
      if (unchanged && !["functional_spec", "project_design", "related_docs", "changelog"].every(name => review.binds?.[name])) fail("the passed docs review did not read every document");
      if (unchanged && review.reviewer === "workflow-runner:review-limit") fail("the docs review was waived at its round limit, not passed by a reviewer");
    }
    // On as if the docs review passed: past it in the checks still to run again, or to its next.
    let target: string;
    try { target = nextStage(config as any, state, "docs_review", "pass").stage; } catch (error) { fail((error as Error).message); }
    recordSkipResult(runDir, "docs_review", "carried", skipVersion, { gap: `No fresh document review: ${reason}`,
      prior_evidence: { path: reviews[0].path, sha256: reviews[0].sha256 } });
    state.stage = target!;
    state.history.push({ at: now(), from: "docs_update", outcome: "carried", to: target,
      details: { reason, skip_proposal: authorization.proposal_id, ...(unchanged ? { unchanged: "true" } : {}) } });
    save(state); console.log(JSON.stringify({ from: "docs_update", outcome: "carried", stage: target })); return;
  }
  if (command === "approve-small-change") {
    // A small change in the user's own words (the runner had it read, --reason) is approved by those words:
    // every change of the round came from the user, and an outside agent read it as small.
    if (state.stage !== "change_approval" || !state.change_request) fail("no change is waiting for a decision");
    const reason = arg("reason", true)!.trim();
    // Only after the runner had an outside agent read it as small (its record), never on a coordinator's say-so.
    const reading = resolve(runDir, `small-change-${state.change_request.round}.json`);
    let read: any;
    try { read = JSON.parse(readFileSync(reading, "utf8")); } catch { fail("no reading of this change as small; the user confirms it"); }
    if (read.small !== true) fail("this change was not read as small; the user confirms it");
    const changes = (state.changes ?? []).filter(change => change.round === state.change_request!.round);
    if (!changes.length || changes.some(change => !["conversation", "email", "initiator"].includes(change.channel))) fail("only a change in the user's or the initiator's own words is approved by them");
    let subject: Record<string, string>;
    try { subject = changeSubject(state); } catch (error) { fail((error as Error).message); }
    const last = changes[changes.length - 1];
    const evidence = { decision: "change_develop", actor: last.actor, channel: last.channel, source_text: changes.map(change => change.text).join("\n"),
      source_time: last.requested_at, mode: "small_user_change", reason, ...(last.message_id ? { message_id: last.message_id } : {}),
      ...(last.initiator_session ? { initiator_session: last.initiator_session } : {}), ...(last.user_authorization_text ? { user_authorization_text: last.user_authorization_text } : {}) };
    const path = resolve(runDir, "approvals", `change-${state.change_request.round}.json`);
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify({ ...evidence, subject, stage: state.stage, at: now(), run_id: state.run_id }, null, 2) + "\n";
    writeFileSync(path, body, { mode: 0o600 });
    state.artifacts.change_approval = { path, sha256: sha(body), recorded_at: now(), binds: subject! };
    applyChangeDecision(state, config, "change_develop", state.artifacts.change_approval);
    const target = config.stages.change_approval.on.change_develop;
    state.stage = target;
    state.history.push({ at: now(), from: "change_approval", outcome: "change_develop", to: target, details: { small_user_change: reason } });
    save(state); console.log(JSON.stringify({ from: "change_approval", decision: "change_develop", stage: target, small: true })); return;
  }
  if (command === "bug") {
    // A bug the user found or confirmed in testing or before merging, or advice on fixing one: not a requirement
    // change. Applied by the runner at the next stage boundary: back into the test loop. --kind change: a requirement
    // the user asked to land directly (instead of the requirement-change flow), which goes the same way.
    const text = arg("text", true)!.trim(), channel = arg("channel", true)!, actor = actorFor(channel), kind = arg("kind") ?? "bug";
    if (!recordedAt(config as any, state, bugEvent(kind))) fail(`${kind === "change" ? "changes to land directly" : "bugs"} are not taken at ${state.stage} (workflow.yaml: events.${bugEvent(kind)}.accepted_at, waits_at)`);
    if (!text || !actor || !["conversation", "email", "initiator", "coordinator"].includes(channel)) fail("bug needs the exact --text, --actor and --channel conversation|email|initiator|coordinator");
    if (!["bug", "change"].includes(kind)) fail("--kind is bug or change");
    if (kind === "change" && channel === "coordinator") fail("a change landed directly is the user's or the initiator's own words: --channel conversation, email or initiator");
    const from = initiatorSource(channel);
    const messageId = arg("message-id");
    if (channel === "email" && !messageId) fail("an email bug needs its Gmail --message-id");
    if (messageId && (state.bugs ?? []).some(bug => bug.message_id === messageId)) fail("this message was already recorded as a bug");
    state.bugs = [...(state.bugs ?? []), { ...(kind === "change" ? { kind: "change" as const } : {}), text, actor, channel, ...(messageId ? { message_id: messageId } : {}), requested_at: now(), requested_stage: state.stage, ...from }];
    if (messageId) state.approval_events = [...(state.approval_events ?? []), messageId];
    save(state); console.log(JSON.stringify({ bug_recorded: state.bugs.length, stage: state.stage })); return;
  }
  if (command === "apply-bug") {
    const open = (state.bugs ?? []).filter(bug => !bug.applied_at);
    if (!open.length) fail("no bug is waiting");
    // One event at a time (the oldest waiting one's): bugs and changes to land each go their own event's way; the
    // other kind is applied at the next boundary where its event is taken.
    const event = bugEvent(open[0].kind);
    if (!accepts(config, state, event)) fail(`cannot apply a ${event === "change_landed" ? "change to land" : "bug"} at ${state.stage}`);
    const from = state.stage;
    for (const bug of open) if (bugEvent(bug.kind) === event) bug.applied_at = now();
    // An approval email for the merge is answered by this bug; once fixed, a fresh one goes out.
    supersedeApprovalMail(from, `bug-${(state.bugs ?? []).length}`);
    const target = startRework(config as any, state, event, config.events?.[event] ?? fail(`the workflow has no ${event} event`), from);
    delete state.artifacts.merge_approval;
    state.stage = target;
    const applied = open.filter(bug => bugEvent(bug.kind) === event).length;
    state.history.push({ at: now(), from, outcome: event, to: target, details: { bugs: String(applied), trigger: event } });
    save(state); console.log(JSON.stringify({ from, outcome: event, stage: target, bugs: applied })); return;
  }
  if (command === "trigger") {
    // A trigger the runner found from facts or an outside agent's decision (workflow.yaml's triggers without "on"):
    // main merged in with conflicts, unit tests failing after the review, a failed PR check, code changed after it was checked.
    const name = arg("event", true)!, answer = arg("answer"), reason = arg("reason", true)!.trim(), from = state.stage;
    if (config.terminal_states.includes(from)) fail(`the Run is ${from}; nothing is reworked`);
    // Only what the stage the Run is at says for this event (workflow.yaml: that stage's on entry, with the decision's answer).
    const rule = reworkRule(config as any, from, name, answer) ?? fail(`${from} has no rework for ${name}${answer ? ` answered ${answer}` : ""} in the workflow`);
    if (!reason) fail("trigger needs --reason");
    // A failed PR check is fixed like a bug the user reported: its words go to the fix, the real-environment check and acceptance.
    if (name === "ci_failed") state.bugs = [...(state.bugs ?? []), { text: reason, actor: "PR checks", channel: "ci", requested_at: now(), requested_stage: from, applied_at: now() }];
    const label = answer ? `${name}.${answer}` : name;
    const target = startRework(config as any, state, label, rule, from);
    delete state.artifacts.merge_approval;
    supersedeApprovalMail("merge_approval", `${name}-${state.history.length}`);
    state.stage = target;
    state.history.push({ at: now(), from, outcome: name, to: target, details: { trigger: label, reason } });
    save(state); console.log(JSON.stringify({ from, outcome: name, stage: target, trigger: name })); return;
  }
  if (command === "change") {
    // A requirement change after implementation was approved: the user's exact words, applied by the
    // runner at the next stage boundary so a worker in flight is not cut off.
    if (!accepts(config, state, "change_requested")) fail(`requirement changes are not taken at ${state.stage} (workflow.yaml: events.change_requested.accepted_at)`);
    const text = arg("text", true)!.trim(), channel = arg("channel", true)!, actor = actorFor(channel);
    // coordinator: a worker or the coordinator found the Spec needs changing; the user still confirms the proposal.
    if (!text || !actor || !["conversation", "email", "initiator", "coordinator"].includes(channel)) fail("change needs the exact --text, --actor and --channel conversation|email|initiator|coordinator");
    const from = initiatorSource(channel);
    if (channel === "email" && !arg("message-id")) fail("an email change needs its Gmail --message-id");
    const messageId = arg("message-id");
    if (messageId && (state.changes ?? []).some(change => change.message_id === messageId)) fail("this message was already recorded as a change");
    state.changes = [...(state.changes ?? []), { text, actor, channel, ...(messageId ? { message_id: messageId } : {}), requested_at: now(), requested_stage: state.stage, ...from }];
    // A reply used as a change is spent: it cannot later count as an approval of the same request.
    if (messageId) state.approval_events = [...(state.approval_events ?? []), messageId];
    save(state); console.log(JSON.stringify({ change_recorded: state.changes.length, stage: state.stage })); return;
  }
  if (command === "apply-change") {
    const open = (state.changes ?? []).filter(change => !change.applied_at);
    if (!open.length) fail("no requirement change is waiting");
    if (!accepts(config, state, "change_requested")) fail(`cannot apply a requirement change at ${state.stage}`);
    // The change is written up first (workflow.yaml: events.change_requested.write_up), then confirmed once.
    const writeUp: string = config.events?.change_requested?.write_up ?? fail("the workflow's change_requested event names no write_up stage");
    // Every change point is written up for one user decision; the accepted files stay as they are until then.
    const from = state.stage;
    const round = state.history.filter(item => item.outcome === "change_requested").length + 1;
    const dir = resolve(runDir, "change", String(round));
    mkdirSync(dir, { recursive: true });
    const drafts: Record<string, string> = {};
    for (const name of ["spec", "plan"]) {
      const entry = state.artifacts[name] ?? fail(`missing accepted ${name}`);
      const draft = resolve(dir, `${name}${extname(entry.path)}`);
      if (existsSync(entry.path) && sha(readFileSync(entry.path)) !== entry.sha256 && !specAppendedByDocs(state, name)) {
        // Someone edited the accepted file without approval: keep that edit as input for the proposal and put the accepted one back.
        if (!existsSync(acceptedCopy(name, entry))) fail(`${name} was edited after approval and no accepted copy is kept; restore ${entry.path} by hand`);
        writeFileSync(resolve(dir, `unapproved-${name}${extname(entry.path)}`), readFileSync(entry.path));
        writeFileSync(entry.path, readFileSync(acceptedCopy(name, entry)));
      }
      check(entry, name);
      // A change starts from the accepted text: the status section of the round it changes is not part of it.
      writeFileSync(draft, readFileSync(specAppendedByDocs(state, name) ? acceptedCopy(name, entry) : entry.path));
      drafts[name] = draft;
    }
    for (const change of open) { change.applied_at = now(); change.round = round; }
    delete state.artifacts.change_proposal; delete state.artifacts.change_approval;
    // An approval email for the interrupted stage is answered by this change; if the change is rejected, a fresh one goes out.
    const mailDir = resolve(runDir, "mail");
    if (existsSync(mailDir)) for (const file of readdirSync(mailDir)) {
      if (file.startsWith(`approval-${from}-`) && file.endsWith(".json")) renameSync(resolve(mailDir, file), resolve(mailDir, `${file}.superseded-${round}`));
    }
    state.change_request = { round, revision: 1, from, dir, spec: drafts.spec, plan: drafts.plan };
    // A requirement change starts its own round: the route and checks it interrupted do not carry over.
    delete state.route; delete state.route_until; delete state.recheck;
    state.stage = writeUp;
    state.history.push({ at: now(), from, outcome: "change_requested", to: writeUp, details: { changes: String(open.length), dir } });
    save(state); console.log(JSON.stringify({ from, outcome: "change_requested", stage: writeUp, changes: open.length, dir })); return;
  }
  if (command === "revise-change") {
    if (state.stage !== "change_approval" || !state.change_request) fail("revise-change is only available while a change proposal awaits approval");
    const reason = arg("reason", true)!.trim();
    if (!reason) fail("revise-change needs a non-empty --reason");
    const actor = arg("actor", true)!.trim();
    if (!actor) fail("revise-change needs a non-empty --actor");
    const sourceText = arg("source-text"), sourceTime = arg("source-time");
    if ((sourceText || sourceTime) && (!sourceText?.trim() || !sourceTime || Number.isNaN(Date.parse(sourceTime)))) fail("revision source needs --source-text and valid --source-time");
    const request = state.change_request, revision = (request.revision ?? 1) + 1;
    const archive = resolve(request.dir, "revisions", String(revision - 1));
    const proposal = state.artifacts.change_proposal;
    const files = new Map<string, Buffer>(), draftBindings: Record<string, unknown> = {};
    const proposalBinding: Record<string, unknown> = proposal ? { path: proposal.path, registered_sha256: proposal.sha256 } : {};
    if (proposal && existsSync(proposal.path)) {
      const name = `change_proposal${extname(proposal.path) || ".md"}`, body = readFileSync(proposal.path);
      files.set(name, body); proposalBinding.archived_sha256 = sha(body); proposalBinding.archive_file = name;
    } else if (proposal) proposalBinding.missing_at_revision = true;
    for (const name of ["spec", "plan"] as const) {
      const path = request[name], suffix = extname(path) || ".md", binding: Record<string, unknown> = {
        path, registered_sha256: request[`${name}_sha256`] ?? null,
      };
      if (existsSync(path)) {
        const body = readFileSync(path), file = `${name}${suffix}`;
        files.set(file, body); binding.archived_sha256 = sha(body); binding.archive_file = file;
      } else binding.missing_at_revision = true;
      draftBindings[name] = binding;
    }
    const identity = {
      run_id: state.run_id,
      request: { round: request.round, revision: revision - 1, from: request.from, dir: request.dir,
        spec: request.spec, plan: request.plan, spec_sha256: request.spec_sha256 ?? null, plan_sha256: request.plan_sha256 ?? null },
      proposal: proposalBinding, drafts: draftBindings, reason, actor,
      source_text: sourceText ?? null, source_time: sourceTime ?? null,
      files: Object.fromEntries([...files].map(([name, body]) => [name, sha(body)])),
    };
    const identitySha = sha(JSON.stringify(identity));
    const manifestPath = resolve(archive, "manifest.json");
    const manifestBase = {
      schema: 1, identity: identitySha, identity_payload: identity, files: identity.files,
      round: request.round, revision: revision - 1, reason, actor,
      ...(sourceText ? { source_text: sourceText, source_time: sourceTime } : {}),
      proposal_sha256: proposal?.sha256,
      spec_sha256: request.spec_sha256, plan_sha256: request.plan_sha256,
      spec_archived_sha256: draftBindings.spec && (draftBindings.spec as any).archived_sha256,
      plan_archived_sha256: draftBindings.plan && (draftBindings.plan as any).archived_sha256,
    };
    const verifyArchive = () => {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const expectedNames = [...files.keys(), "manifest.json"].sort();
        const actualNames = readdirSync(archive).sort();
        if (JSON.stringify(manifest) !== JSON.stringify({ ...manifestBase, archived_at: manifest.archived_at }) ||
            typeof manifest.archived_at !== "string" ||
            JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) throw new Error("manifest identity differs");
        for (const [name, digest] of Object.entries(identity.files))
          if (sha(readFileSync(resolve(archive, name))) !== digest) throw new Error(`archived file differs: ${name}`);
      } catch { fail(`revision archive is damaged or belongs to a different retry: ${archive}`); }
    };
    if (existsSync(archive)) verifyArchive();
    else {
      const revisions = dirname(archive), staging = `${archive}.tmp-${randomUUID()}`;
      mkdirSync(revisions, { recursive: true });
      try {
        mkdirSync(staging);
        for (const [name, body] of files) writeFileSync(resolve(staging, name), body);
        writeFileSync(resolve(staging, "manifest.json"), JSON.stringify({ ...manifestBase, archived_at: now() }, null, 2) + "\n", { mode: 0o600 });
        try { renameSync(staging, archive); }
        catch (error) { if (!existsSync(archive)) throw error; verifyArchive(); }
      } finally { rmSync(staging, { recursive: true, force: true }); }
    }
    supersedeApprovalMail("change_approval", `revision-${revision}`);
    const smallChange = resolve(runDir, `small-change-${request.round}.json`);
    if (existsSync(smallChange)) renameSync(smallChange, `${smallChange}.superseded-revision-${revision}`);
    delete state.artifacts.change_proposal; delete state.artifacts.change_approval;
    delete request.spec_sha256; delete request.plan_sha256;
    request.revision = revision;
    state.stage = "change_proposal";
    state.history.push({ at: now(), from: "change_approval", outcome: "change_proposal_revised", to: "change_proposal",
      details: { reason, actor, revision: String(revision), archive, ...(sourceText ? { source_text: sourceText, source_time: sourceTime! } : {}) } });
    save(state); console.log(JSON.stringify({ from: "change_approval", outcome: "change_proposal_revised", revision, stage: "change_proposal", archive })); return;
  }
  if (command === "approve-change") {
    // The user approved this change with a fresh review; the reviewed Spec and Plan go to implementation without asking again.
    if (state.stage !== "implementation_approval" || !state.change_preapproved) fail("no change approved with a fresh review is waiting at implementation approval");
    const source = state.change_preapproved;
    if (!existsSync(source.path) || sha(readFileSync(source.path)) !== source.sha256) fail("the change approval changed since it was recorded");
    requiredInput(state, config.stages[state.stage], config);
    for (const name of ["spec_review", "plan_review"]) {
      if (!isDevelopmentStageEnabled(state, name)) continue;
      const records = state.reviews[name] ?? [];
      if (!records.length) fail(`missing ${name}`);
      for (const record of records) check(record, name);
    }
    const subject = binds(state, ["spec", "plan"]);
    const path = resolve(runDir, "approvals", `implementation-change-rereview-${state.history.filter(item => item.outcome === "change_requested").length}.json`);
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify({ decision: "approved", mode: "change_rereview", change_approval: source, subject, at: now(), run_id: state.run_id }, null, 2) + "\n";
    writeFileSync(path, body, { mode: 0o600 });
    state.artifacts.approval = { path, sha256: sha(body), recorded_at: now(), binds: subject };
    delete state.change_preapproved;
    const from = state.stage;
    state.stage = "implement";
    state.history.push({ at: now(), from, outcome: "change_preapproved", to: "implement" });
    save(state); console.log(JSON.stringify({ from, decision: "change_preapproved", stage: "implement", approval: path })); return;
  }
  if (command === "amend") {
    // A detail fix to the accepted Spec or Plan that leaves every REQ and AC as it is: recorded with its reason, the Run goes on.
    const name = arg("artifact", true)!, reason = arg("reason", true)!.trim();
    if (!["spec", "plan"].includes(name)) fail("amend takes --artifact spec or plan");
    if (!reason) fail("amend needs --reason: what was clarified and why no requirement changed");
    // While a requirement change could be raised, a detail amendment may be made instead.
    if (!accepts(config, state, "change_requested")) fail(`amend is for the accepted Spec and Plan after implementation approval; the Run is at ${state.stage}`);
    const entry = state.artifacts[name] ?? fail(`missing accepted ${name}`);
    if (!existsSync(entry.path)) fail(`${name} is missing: ${entry.path}`);
    const digest = sha(readFileSync(entry.path));
    if (digest === entry.sha256) fail(`${name} has not changed since it was accepted`);
    if (specAppendedByDocs(state, name)) fail("the Spec only gained the docs stage's status section; that is not an amendment");
    if (name === "plan" && parallelUnfinished()) fail("parallel work packages are still running on the accepted Plan; amend it after they finish");
    let judged: string | undefined;
    if (name === "spec") {
      const accepted = acceptedCopy(name, entry);
      // Runs started before accepted copies were kept cannot be compared; the amendment is recorded as unverified.
      const before = existsSync(accepted) ? requirementLines(readFileSync(accepted, "utf8")) : "", after = requirementLines(readFileSync(entry.path, "utf8"));
      if (existsSync(accepted) && before !== after) {
        // Reworded REQ or AC lines may still mean the same: an outside agent reads whether the meaning changed.
        // No clear "unchanged" answer counts as a change.
        let reading: { meaning_changed?: unknown; reason?: string } = {};
        try {
          reading = judge("An accepted software requirement Spec was edited after the user approved it. Below are its REQ (requirement) and AC (acceptance criterion) lines " +
            "before and after the edit, and the editor's reason. Did any requirement or acceptance criterion change in meaning: added, removed, or what is required or " +
            'accepted is now different? Rewording, typo fixes, or making an existing rule clearer without changing what passes are not a change. Answer {"meaning_changed": true|false, "reason": "one sentence"}.',
            { "accepted REQ and AC lines": before, "edited REQ and AC lines": after, "editor's reason": reason });
        } catch { /* no answer: treated as a change */ }
        if (reading.meaning_changed !== false) fail(`the edit changes REQ or AC lines${reading.meaning_changed === true && reading.reason ? ` (${reading.reason})` : ""}, so it is a requirement change: restore the Spec and use change`);
        judged = String(reading.reason ?? "meaning unchanged");
      }
    }
    const unverified = name === "spec" && !existsSync(acceptedCopy(name, entry));
    state.amendments = [...(state.amendments ?? []), { artifact: name, from_sha256: entry.sha256, to_sha256: digest, reason, at: now(), ...(unverified ? { unverified } : {}), ...(judged ? { judged } : {}) }];
    state.artifacts[name] = { ...entry, sha256: digest, recorded_at: now() };
    keepAccepted(name, state.artifacts[name]);
    state.history.push({ at: now(), from: state.stage, outcome: "amended", to: state.stage, details: { artifact: name, reason } });
    save(state); console.log(JSON.stringify({ amended: name, sha256: digest, stage: state.stage })); return;
  }
  if (command === "redo-report") {
    // The user asked for the delivery report again (for example after the report template changed):
    // back to the report stage; the PR and everything before it stay as they are.
    if (state.stage !== "merge_approval") fail(`the delivery report can be redone only while waiting for merge approval; the Run is at ${state.stage}`);
    for (const key of ["delivery", "merge_approval"]) delete state.artifacts[key];
    state.stage = "report";
    state.history.push({ at: now(), from: "merge_approval", outcome: "report_redone", to: "report" });
    save(state); console.log(JSON.stringify({ from: "merge_approval", outcome: "report_redone", stage: "report" })); return;
  }
  if (command === "approve-dev") {
    if (state.stage !== "implementation_approval") fail("development auto approval is limited to implementation_approval");
    if (state.mode !== "development_test") fail("Run was not initialized in development_test mode");
    if (process.env.ORCA_WORKFLOW_DEV_AUTO_APPROVAL !== "1") fail("set ORCA_WORKFLOW_DEV_AUTO_APPROVAL=1 to opt in to development auto approval");
    const authorization = arg("authorization-text", true)!.trim();
    if (!authorization) fail("authorization text is empty");
    if (authorization !== state.authorization_source) fail("authorization text does not match the Run's initialization source");
    requiredInput(state, config.stages[state.stage], config);
    for (const name of ["spec_review", "plan_review"]) {
      if (!isDevelopmentStageEnabled(state, name)) continue;
      const records = state.reviews[name] ?? [];
      if (!records.length) fail(`missing ${name}`);
      for (const record of records) check(record, name);
    }
    const subject = binds(state, ["spec", "plan"]);
    const path = resolve(runDir, config.artifacts.approval);
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify({ decision: "approved", mode: "development_auto", actor: "workflow-coordinator", channel: "delegated-development-test", authorization_text: authorization, subject, at: now(), run_id: state.run_id }, null, 2) + "\n";
    writeFileSync(path, body, { mode: 0o600 });
    state.artifacts.approval = { path, sha256: sha(body), recorded_at: now(), binds: subject };
    const from = state.stage;
    state.stage = "implement";
    state.history.push({ at: now(), from, outcome: "development_auto_approved", to: state.stage, details: { approval_mode: "development_auto" } });
    save(state);
    console.log(JSON.stringify({ from, decision: "development_auto_approved", stage: state.stage, approval: path })); return;
  }
  if (command === "approve-mode") {
    // A development mode chosen by the user that starts work without waiting for their approval of the Spec and Plan
    // (workflow.yaml: approval: auto). The user's own words choosing that mode are the authorization on record.
    if (state.stage !== "implementation_approval") fail("mode approval is limited to implementation_approval");
    if (state.development_profile?.approval !== "auto") fail("this Run's development mode does not start work without the user's approval");
    const source = state.development_mode_selection?.source?.trim();
    if (!source) fail("the development mode selection has no recorded user source");
    requiredInput(state, config.stages[state.stage], config);
    const subject = binds(state, ["spec", "plan"]);
    const path = resolve(runDir, config.artifacts.approval);
    mkdirSync(dirname(path), { recursive: true });
    const body = JSON.stringify({ decision: "approved", mode: "development_mode", development_mode: state.development_mode, actor: "user", channel: "development-mode-selection",
      authorization_text: source, selected_at: state.development_mode_selection!.at, subject, at: now(), run_id: state.run_id }, null, 2) + "\n";
    writeFileSync(path, body, { mode: 0o600 });
    state.artifacts.approval = { path, sha256: sha(body), recorded_at: now(), binds: subject };
    const from = state.stage;
    state.stage = "implement";
    state.history.push({ at: now(), from, outcome: "development_mode_approved", to: state.stage, details: { approval_mode: "development_mode", development_mode: state.development_mode } });
    save(state);
    console.log(JSON.stringify({ from, decision: "development_mode_approved", stage: state.stage, approval: path })); return;
  }
  fail(`unknown command ${command}\n${usage}`);
}

try { main(); } catch (error) {
  try { if (!skipCheckOnly) recoverChangeApplication(runDir, true); } catch (recovery) { console.error(`workflowctl recovery: ${(recovery as Error).message}`); }
  console.error(`workflowctl: ${(error as Error).message}`); process.exitCode = 1; }
