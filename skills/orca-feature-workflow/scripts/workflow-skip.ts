// One authorization covers one named step at one code and requirement version.
// These immutable Run records are evidence for the controller; they do not advance a stage.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { codeChanges, reviewBase, worktreeTree } from "./workflow-git";
import { docsBegunFor, specWithStatus } from "./workflow-spec";
import { recoverChangeApplication } from "./workflow-change-application";
import { readWorkflow, workflowOf } from "./workflow-flow";
import { initiatorOf } from "./workflow-approval";

export type SkipScope = { code_sha256: string; requirements_sha256: string; code_tree?: string; accepted_requirements_sha256?: string;
  request_sha256?: string; spec_sha256?: string | null; plan_sha256?: string | null;
  spec_content_sha256?: string | null; plan_content_sha256?: string | null };
export type SkipProposal = { id: string; run_id: string; stage: string; stages?: string[]; consequence: string; scope: SkipScope; proposed_at: string };
// channel initiator: the session that started the Run decided in the user's place (initiator_session names it).
export type UserSkipSource = { kind: "user_skip_authorization"; actor: string; channel: "conversation" | "email" | "initiator";
  initiator_session?: string; user_authorization_text?: string;
  text: string; at: string; source_id: string; coordinator_reading: { decision: "approve_skip"; stage?: string; stages?: string[] } };
export type CoordinatorSkipSource = { kind: "coordinator_skip_decision"; actor: string; channel: "coordinator";
  text: string; at: string; source_id: string; verification_scope: string[]; observation?: string };
export type SkipAuthorization = { proposal_id: string; run_id: string; stage: string; stages?: string[]; scope: SkipScope;
  user_source?: UserSkipSource; coordinator_source?: CoordinatorSkipSource; authorized_at: string };
export function skipAuthorizationSource(authorization: SkipAuthorization): UserSkipSource | CoordinatorSkipSource {
  if (!!authorization.user_source === !!authorization.coordinator_source) throw new Error("skip needs exactly one authorization source");
  return authorization.user_source ?? authorization.coordinator_source!;
}
export type StageVerificationStatus = "passed" | "carried" | "skipped" | "unverified";
export type SkipResult = { id: string; run_id: string; stage: string; status: "carried" | "skipped";
  scope: SkipScope; gap: string; authorization: SkipAuthorization; recorded_at: string;
  prior_evidence?: { path: string; sha256: string } };

// A folder version covers actual content without creating a Git repository or
// commit. Workflow bookkeeping and Git internals are not project inputs.
function folderVersion(worktree: string, runDir: string): string {
  const root = realpathSync(worktree), bookkeeping = realpathSync(runDir);
  const digest = createHash("sha256");
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = resolve(directory, name);
      if (name === ".git" || path === bookkeeping) continue;
      const info = lstatSync(path), local = relative(root, path);
      digest.update(JSON.stringify([local, info.mode & 0o777, info.isDirectory() ? "directory" : info.isSymbolicLink() ? "link" : "file"]));
      if (info.isDirectory()) visit(path);
      else if (info.isSymbolicLink()) digest.update(JSON.stringify(readlinkSync(path)));
      else if (info.isFile()) digest.update(createHash("sha256").update(readFileSync(path)).digest());
      else throw new Error(`skip version cannot read project input ${local}`);
    }
  };
  visit(root);
  return digest.digest("hex");
}

export function currentSkipScope(runDir: string, worktree: string, options: { readOnly?: boolean } = {}): SkipScope {
  if (options.readOnly && existsSync(resolve(runDir, "change-application.json"))) throw new Error("skip preflight needs the pending change application recovered first");
  if (!options.readOnly) recoverChangeApplication(runDir);
  const state = JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8"));
  if (!state.repo_path || realpathSync(state.repo_path) !== realpathSync(worktree)) {
    throw new Error("skip scope needs the Run's bound worktree");
  }
  if (typeof state.request !== "string" || !state.request.trim()) throw new Error("skip scope needs the original user request");
  const artifactContent = (name: string) => {
    const draft = ["spec", "plan"].includes(name) ? state.change_request?.[name] : undefined;
    if (draft) return createHash("sha256").update(readFileSync(draft)).digest("hex");
    const entry = state.artifacts?.[name];
    if (!entry?.path) return null;
    const digest = createHash("sha256").update(readFileSync(resolve(runDir, entry.path))).digest("hex");
    if (name === "spec" && digest !== entry.sha256 && docsBegunFor(state.history ?? [], entry) && specWithStatus(runDir, entry))
      return entry.sha256;
    return digest;
  };
  const head = Bun.spawnSync(["git", "-C", worktree, "rev-parse", "--verify", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const base = head.exitCode === 0 ? reviewBase(worktree) : undefined;
  const tree = base ? worktreeTree(worktree, runDir) : undefined;
  const code = tree ? createHash("sha256").update(`review-base\0${base}\0tree\0${tree}`).digest("hex") : folderVersion(worktree, runDir);
  const specContent = artifactContent("spec"), planContent = artifactContent("plan");
  return {
    code_sha256: code,
    requirements_sha256: createHash("sha256").update(JSON.stringify({ request: state.request,
      spec: specContent, plan: planContent })).digest("hex"),
    accepted_requirements_sha256: createHash("sha256").update(JSON.stringify({ request: state.request,
      spec: state.change_request ? specContent : state.artifacts?.spec?.sha256 ?? null,
      plan: state.change_request ? planContent : state.artifacts?.plan?.sha256 ?? null })).digest("hex"),
    request_sha256: createHash("sha256").update(state.request).digest("hex"),
    spec_sha256: state.change_request ? specContent : state.artifacts?.spec?.sha256 ?? null,
    plan_sha256: state.change_request ? planContent : state.artifacts?.plan?.sha256 ?? null,
    spec_content_sha256: specContent,
    plan_content_sha256: planContent,
    ...(tree ? { code_tree: tree } : {}),
  };
}

export function skipScopeStillApplies(worktree: string, recorded: SkipScope, current: SkipScope, stage?: string): boolean {
  if (recorded.request_sha256 && current.request_sha256) {
    if (recorded.request_sha256 !== current.request_sha256 || recorded.spec_sha256 !== current.spec_sha256 ||
      recorded.spec_content_sha256 !== current.spec_content_sha256) return false;
    if (!["spec", "spec_review", "issue"].includes(stage ?? "") &&
      (recorded.plan_sha256 !== current.plan_sha256 || recorded.plan_content_sha256 !== current.plan_content_sha256)) return false;
  } else if (recorded.accepted_requirements_sha256 && current.accepted_requirements_sha256
    ? recorded.accepted_requirements_sha256 !== current.accepted_requirements_sha256
    : recorded.requirements_sha256 !== current.requirements_sha256) return false;
  // Reviews and issue creation before implementation bind the requirements they consumed;
  // the code they authorize the Run to build is expected to change afterward.
  if (["spec", "spec_review", "issue", "plan", "plan_review"].includes(stage ?? "")) return true;
  if (recorded.code_sha256 === current.code_sha256) return true;
  if (!recorded.code_tree || !current.code_tree) return false;
  if (["docs_update", "docs_review"].includes(stage ?? "")) return recorded.code_tree === current.code_tree;
  return codeChanges(worktree, recorded.code_tree, current.code_tree, path => {
    const result = Bun.spawnSync(["git", "-C", worktree, "show", `${current.code_tree}:${path}`], { stdout: "pipe", stderr: "pipe" });
    return result.exitCode === 0 ? Buffer.from(result.stdout) : undefined;
  }).length === 0;
}

function runId(runDir: string): string {
  const runner = JSON.parse(readFileSync(resolve(runDir, "runner.json"), "utf8"));
  if (typeof runner.orca_run !== "string" || !runner.orca_run.trim()) throw new Error("Run has no Orca Run ID");
  return runner.orca_run;
}
function validScope(scope: SkipScope) {
  if (!scope || typeof scope.code_sha256 !== "string" || !scope.code_sha256.trim()
      || typeof scope.requirements_sha256 !== "string" || !scope.requirements_sha256.trim()) {
    throw new Error("skip scope needs current code and requirement versions");
  }
}
const sameScope = (a: SkipScope, b: SkipScope) => a.code_sha256 === b.code_sha256
  && a.requirements_sha256 === b.requirements_sha256;
const sameStages = (a: unknown, b: unknown): boolean => Array.isArray(a) && Array.isArray(b) &&
  a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const folder = (runDir: string, kind: string) => resolve(runDir, "skip", kind);
function record<T>(path: string, value: T): T {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
  return value;
}
function entries<T>(runDir: string, kind: string): T[] {
  const dir = folder(runDir, kind);
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".json"))
    .map(name => JSON.parse(readFileSync(resolve(dir, name), "utf8")) as T) : [];
}

export function proposeSkip(runDir: string, stage: string, consequence: string, scope: SkipScope): SkipProposal {
  validScope(scope);
  if (!stage?.trim() || !consequence?.trim()) throw new Error("skip proposal needs one stage and its consequence");
  const proposal: SkipProposal = { id: randomUUID(), run_id: runId(runDir), stage, consequence, scope: { ...scope }, proposed_at: new Date().toISOString() };
  return record(resolve(folder(runDir, "proposals"), `${proposal.id}.json`), proposal);
}

export function proposeSkipGroup(runDir: string, stages: string[], consequence: string, scope: SkipScope): SkipProposal {
  validScope(scope);
  if (!Array.isArray(stages) || stages.length < 2 || stages.some(stage => !stage?.trim()) || new Set(stages).size !== stages.length)
    throw new Error("skip group needs at least two distinct named stages");
  if (!consequence?.trim()) throw new Error("skip proposal needs its consequence");
  const proposal: SkipProposal = { id: randomUUID(), run_id: runId(runDir), stage: stages[0], stages: [...stages],
    consequence, scope: { ...scope }, proposed_at: new Date().toISOString() };
  return record(resolve(folder(runDir, "proposals"), `${proposal.id}.json`), proposal);
}

export function authorizeSkip(runDir: string, proposalId: string, userSource: UserSkipSource, currentScope?: SkipScope): SkipAuthorization {
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(proposalId)) throw new Error("invalid skip proposal ID");
  const proposalPath = resolve(folder(runDir, "proposals"), `${proposalId}.json`);
  if (!existsSync(proposalPath)) throw new Error("skip proposal does not exist in this Run");
  const proposal = JSON.parse(readFileSync(proposalPath, "utf8")) as SkipProposal;
  if (proposal.id !== proposalId || proposal.run_id !== runId(runDir)) throw new Error("skip proposal belongs to another Run");
  if (currentScope && !sameScope(proposal.scope, currentScope)) throw new Error("skip proposal scope changed; propose this step again");
  if (userSource?.kind !== "user_skip_authorization" || !["conversation", "email", "initiator"].includes(userSource.channel)
      || !userSource.actor?.trim() || !userSource.source_id?.trim() || Number.isNaN(Date.parse(userSource.at))) {
    throw new Error("user skip authorization needs the user's identity, source, and time");
  }
  if (userSource.channel === "initiator") initiatorOf(JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8")), userSource.initiator_session);
  if (!userSource.text?.trim()) throw new Error("skip authorization needs the user's exact words");
  if (userSource.coordinator_reading?.decision !== "approve_skip" || (proposal.stages
    ? !sameStages(userSource.coordinator_reading.stages, proposal.stages)
    : userSource.coordinator_reading.stage !== proposal.stage))
    throw new Error(`coordinator must record an explicit approve_skip decision for ${proposal.stages?.join(",") ?? proposal.stage}`);
  const path = resolve(folder(runDir, "authorizations"), `${proposalId}.json`);
  if (existsSync(path)) {
    const previous = JSON.parse(readFileSync(path, "utf8")) as SkipAuthorization;
    if (JSON.stringify(previous.user_source) === JSON.stringify(userSource)) return previous;
    throw new Error("skip proposal already has a different authorization");
  }
  const authorization: SkipAuthorization = { proposal_id: proposal.id, run_id: proposal.run_id, stage: proposal.stage,
    ...(proposal.stages ? { stages: [...proposal.stages] } : {}),
    scope: proposal.scope, user_source: { ...userSource }, authorized_at: new Date().toISOString() };
  return record(path, authorization);
}

export function requireSkipAuthorization(runDir: string, stage: string, scope: SkipScope, proposalId?: string): SkipAuthorization {
  validScope(scope);
  const currentRun = runId(runDir);
  const proposalIds = new Set(entries<SkipProposal>(runDir, "proposals")
    .filter(proposal => proposal.run_id === currentRun && (proposal.stages ?? [proposal.stage]).includes(stage) && sameScope(proposal.scope, scope))
    .map(proposal => proposal.id));
  const match = entries<SkipAuthorization>(runDir, "authorizations")
    .filter(authorization => proposalIds.has(authorization.proposal_id) && (!proposalId || authorization.proposal_id === proposalId) && authorization.run_id === currentRun
      && (authorization.stages ?? [authorization.stage]).includes(stage) && sameScope(authorization.scope, scope))
    .sort((a, b) => b.authorized_at.localeCompare(a.authorized_at))[0];
  if (!match) throw new Error(`no user authorization to skip ${stage} at the current code and requirement versions`);
  validateCoordinatorAuthorization(runDir, match);
  return match;
}

function coordinatorStages(stages: string[], configured: Record<string, { type?: string }>) {
  for (const stage of stages) {
    if (!Object.hasOwn(configured, stage)) throw new Error(`unknown stage ${stage}`);
    if (["approval", "user_question", "merge"].includes(configured[stage].type ?? "") ||
      ["implementation_approval", "change_approval", "merge_approval", "merge"].includes(stage))
      throw new Error(`${stage} requires the user's decision`);
  }
}
function validateCoordinatorAuthorization(runDir: string, authorization: SkipAuthorization) {
  skipAuthorizationSource(authorization);
  if (authorization.coordinator_source) {
    const state = JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8"));
    coordinatorStages(authorization.stages ?? [authorization.stage], readWorkflow(workflowOf(state)).stages);
  }
}

// Coordinator discretion is recorded as its own authority, never invented user words.
// The controller still checks required inputs, worker settlement and version applicability.
export function authorizeCoordinatorSkip(runDir: string, proposalId: string, source: CoordinatorSkipSource, scope: SkipScope,
  stages: Record<string, { type?: string }>): SkipAuthorization {
  validScope(scope);
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(proposalId)) throw new Error("invalid skip proposal ID");
  const proposal = entries<SkipProposal>(runDir, "proposals").find(item => item.id === proposalId && item.run_id === runId(runDir));
  if (!proposal || !sameScope(proposal.scope, scope)) throw new Error("skip proposal scope changed or belongs to another Run");
  coordinatorStages(proposal.stages ?? [proposal.stage], stages);
  if (source.kind !== "coordinator_skip_decision" || source.channel !== "coordinator" || !source.actor?.trim() ||
    !source.source_id?.trim() || !source.text?.trim() || !Number.isFinite(Date.parse(source.at)) ||
    !source.verification_scope?.length || source.verification_scope.some(item => !item.trim()))
    throw new Error("coordinator skip needs its source, reason and verification scope");
  const path = resolve(folder(runDir, "authorizations"), `${proposalId}.json`);
  if (existsSync(path)) {
    const previous = JSON.parse(readFileSync(path, "utf8")) as SkipAuthorization;
    if (JSON.stringify(previous.coordinator_source) === JSON.stringify(source)) return previous;
    throw new Error("skip proposal already has a different authorization");
  }
  return record(path, { proposal_id: proposal.id, run_id: proposal.run_id, stage: proposal.stage,
    ...(proposal.stages ? { stages: proposal.stages } : {}), scope: proposal.scope, coordinator_source: source, authorized_at: source.at });
}

export function requireSkipGroupAuthorization(runDir: string, stages: string[], scope: SkipScope, proposalId?: string): SkipAuthorization {
  validScope(scope);
  const currentRun = runId(runDir);
  const ids = new Set(entries<SkipProposal>(runDir, "proposals")
    .filter(proposal => proposal.run_id === currentRun && sameStages(proposal.stages, stages)
      && sameScope(proposal.scope, scope)).map(proposal => proposal.id));
  const match = entries<SkipAuthorization>(runDir, "authorizations")
    .filter(authorization => ids.has(authorization.proposal_id) && (!proposalId || authorization.proposal_id === proposalId) && authorization.run_id === currentRun
      && sameStages(authorization.stages, stages) && sameScope(authorization.scope, scope))
    .sort((a, b) => b.authorized_at.localeCompare(a.authorized_at))[0];
  if (!match) throw new Error(`no user authorization to skip ${stages.join(",")} at the current code and requirement versions`);
  validateCoordinatorAuthorization(runDir, match);
  return match;
}

export function recordSkipResult(runDir: string, stage: string, status: "carried" | "skipped", scope: SkipScope,
  details: { gap: string; prior_evidence?: { path: string; sha256: string } }, selected?: SkipAuthorization): SkipResult {
  const authorization = selected ?? requireSkipAuthorization(runDir, stage, scope);
  validateCoordinatorAuthorization(runDir, authorization);
  if (selected && (!entries<SkipAuthorization>(runDir, "authorizations").some(item =>
      item.proposal_id === selected.proposal_id && JSON.stringify(item) === JSON.stringify(selected)) ||
      selected.run_id !== runId(runDir) || !(selected.stages ?? [selected.stage]).includes(stage) ||
      !sameScope(selected.scope, scope))) throw new Error("skip result must use the selected authorization");
  if (!["carried", "skipped"].includes(status) || !details?.gap?.trim()) throw new Error("skip result needs its status and evidence gap");
  if (status === "carried" && (!details.prior_evidence?.path?.trim() || !details.prior_evidence.sha256?.trim())) {
    throw new Error("carried result needs previous evidence and its version");
  }
  const path = resolve(folder(runDir, "results"), `${authorization.proposal_id}${authorization.stages ? `-${stage}` : ""}.json`);
  if (existsSync(path)) {
    const previous = JSON.parse(readFileSync(path, "utf8")) as SkipResult;
    if (previous.status === status && previous.gap === details.gap
        && JSON.stringify(previous.prior_evidence) === JSON.stringify(details.prior_evidence)) return previous;
    throw new Error("skip result already recorded with different evidence");
  }
  const result: SkipResult = { id: randomUUID(), run_id: authorization.run_id, stage, status, scope: { ...scope }, gap: details.gap,
    authorization, recorded_at: new Date().toISOString(), ...(details.prior_evidence ? { prior_evidence: { ...details.prior_evidence } } : {}) };
  return record(path, result);
}

export function listSkipResults(runDir: string): SkipResult[] {
  const currentRun = runId(runDir);
  const state = JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8"));
  const committed = Array.isArray(state.history) ? new Set(state.history
    .filter((entry: any) => entry.outcome === "skipped" && entry.details?.skip_proposal)
    .map((entry: any) => `${entry.details.skip_proposal}:${entry.from}`)) : undefined;
  return entries<SkipResult>(runDir, "results").filter(result => result.run_id === currentRun)
    .filter(result => !result.authorization.stages || !committed || committed.has(`${result.authorization.proposal_id}:${result.stage}`))
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at) || a.id.localeCompare(b.id));
}
