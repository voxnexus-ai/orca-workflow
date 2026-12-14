#!/usr/bin/env bun
import { currentChatCoordinator, verifyCoordinatorWorktree, verifyCoordinatorRun, coordinatorOwnsTask, coordinatorOwnsDispatch, coordinatorSendArgs, coordinatorSendReceipt, isCoordinatorWake } from "./workflow-coordinator-identity";
import { observeWorkflowStateConflicts, type TaskObservation, type PullRequestObservation } from "./workflow-state-conflict";
import { reconcileNativeSupplementCompletions, registerSupplement, receiveSupplement, supplementTaskContext, listSupplements } from "./workflow-supplement";
import { currentWorker, workerUserWaitState, recordIdleWorkerNotice, verifyNativeWorker, workerNudgeText } from "./workflow-worker-progress";
import { deliverUserQuestion, lateUserAnswers, markLateUserAnswer } from "./workflow-worker-user-wait";
import { checkContinuation, readContinuationTasks } from "./workflow-continuation";
import { acceptedReviewBase, readAcceptedReview, reviewCoverageTree } from "./workflow-review-evidence";
import { sameCode, verifyWorkerTests } from "./workflow-worker-verification";
import { readTRReport, verifyTRRecovery } from "./workflow-tr-recovery";
import { recoverChangeApplication } from "./workflow-change-application";
import { readWorkerLaunch, checkWorkerSession } from "./workflow-worker-session";
// Durable Orca coordinator. Workers write a small handoff JSON; this runner
// verifies their evidence through workflowctl before advancing a stage.
import { accessSync, closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { homedir, hostname, tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { haltingReviews, reviewLimit, reviewRounds, reviewSettings, reviewStages, waivableReviews } from "./workflow-review";
const SEVERITIES = ["critical", "high", "medium", "low"], BLOCKING_SEVERITIES = ["critical", "high"];
import { ownsPath, parseWorkPackages, type WorkPackages, type WorkPackage } from "./workflow-work-packages";
import { readyPackages, allPackagesComplete, dirtyFingerprints, changesOutsidePackages, prepareGradleWrappers, type ParallelProgress } from "./workflow-parallel";
import { acquireRunLock, ownerIsLive, readRunLock, unlockStaleRun } from "./workflow-run-lock";
import { ensureLinkedIssue } from "./workflow-issue";
import { GitHubReadUnavailable, githubReadFailure } from "./workflow-github";
import { workflowStatus } from "./workflow-status";
import { labelManagedWorktree } from "./workflow-worktree";
import { drainOrcaMailbox, heldQuestions, isNudgeReply, latestQuestionAnswerAt, markAppliedLate, nudgeReplyOf, openQuestions, replyToQuestion, scanOrcaQuestions } from "./workflow-questions";
import { workerMessageQueued, workerRecoveryObserved, workerTaskSettled } from "./workflow-alert-scope";
import { acknowledgeNotification, ensureNotification, listNotifications, notificationPending, notifyNotification, retireInactiveRunNotifications, retireNotification as retireStoredNotification } from "./workflow-notification";
import { inboxToTell, inboxNoticeOutstanding, isProgressReport, listInbox, settleByRunner } from "./workflow-inbox";
import { allCoordinatorDecisions, pendingCoordinatorDecisions, reconcileAppliedCoordinatorDecisions, settleCoordinatorDecision, workflowStateVersion,
  applicableDecisionOverride, recordDecisionInput, recordDecisionResult, validateDecisionOverride, type CoordinatorDecision } from "./workflow-coordinator";
import { currentSkipScope, listSkipResults, recordSkipResult, requireSkipAuthorization, requireSkipGroupAuthorization, skipAuthorizationSource } from "./workflow-skip";
import { ensureMailWatch, hasOutstandingMail, mailAgentBin, mailWatchOnce, requestSummary, stateRoot, watchMail } from "./workflow-mail-watch";
import { DECISIONS, asksUserByMail, changeSubject, emailApproval, initiatorFields, initiatorOf, type Initiator } from "./workflow-approval";
import { codexModel, resolveRdAgent, stageAgent, stageModelName, stageOwner, stageSubagent, workerRole, reusableRole, rolesReleasedAfter } from "./workflow-agents";
import { probeProviderNow, stageAgentWithRevalidation } from "./workflow-quota-probe";
import { markOutOfQuota, otherAgent, outOfQuota, probeQuotaHint, quotaLimitIn, type Agent } from "./workflow-quota";
import { carryOntoMain, changedPaths, changesBeyondMerge, codeChanges, conflictedFiles, conflictNotes, remoteDefault, reviewBase, worktreeTree,
  duringCheck, fixedVersion, readTreeEntries, scratchPlaces, trackedByGit, treeEntry, uncommittedEdits, withWorktreeFacts, worktreeOid } from "./workflow-git";
import { verifyReviewFollowup } from "./workflow-review-followup";
import { outcomes, outputs } from "./workflow-stages";
import { judge } from "./workflow-judge";
import { docsBegunFor, specWithStatus } from "./workflow-spec";
import { acceptedAt, activeDevelopmentProfile, checkWorkflow, decide as judgeDecision, decisionPoint, readWorkflow, upgrade, workflowOf, AgentDecisionUnavailable, type Point, type Recheck } from "./workflow-flow";

type Config = {
  run_dir: string; orca_run: string; coordinator: string; worktree: string;
  worktree_identity?: { dev: number; ino: number };
  authorization_text?: string; poll_seconds: number;
  container_sandbox_fallback?: boolean;
  worker_agent?: "claude" | "codex";
  // Which agent an "auto" RD uses for the whole Run, and why (Issue label, coordinator's reason, or the default).
  rd_agent?: "claude" | "codex";
  rd_agent_source?: string;
  mail_delay_seconds?: number;
  mail_to?: string;
  // The GitHub Issue this Run was started from; the workflow links it instead of creating one.
  issue_url?: string;
  review_limits?: Record<string, number>;
  unit_command?: string;
  unit_retry_count?: number;
  review_agents?: Record<string, number>;
  review_models?: Record<string, string[]>;
  managed_parent?: string;
  managed_metadata_applied?: boolean;
  question_router_enabled?: boolean;
  resident?: boolean;
};
type State = { run_id: string; request: string; stage: string; initiator?: Initiator; history?: Array<{ from: string; outcome: string; to: string; details?: Record<string, string> }>; repo_path?: string; workflow_path: string; artifacts: Record<string, { path: string; sha256: string }>; reviews?: Record<string, Array<{ reviewer: string }>>; pending_question?: { path: string; sha256: string; from: string }; clarifications?: Array<{ question_path: string; answer: string }>; changes?: Array<{ text: string; applied_at?: string; round?: number; decision?: string; message_id?: string }>; change_request?: { round: number; revision?: number; from: string; dir: string; spec: string; plan: string }; change_preapproved?: { path: string; sha256: string }; amendments?: Array<{ artifact: string }>; route?: string; recheck?: Recheck; bugs?: Array<{ kind?: "change"; text: string; applied_at?: string; message_id?: string }> };
type Pending = { cr_self_fix?: boolean; qa_self_fix?: boolean; tr_recovery_contract?: boolean; stage: string; handoff: string; dispatch_receipt?: string; task?: string; terminal?: string; model?: string; sent_at: string; phase?: "dispatching" | "dispatched"; started_tree?: string; agent?: Agent };
const pendingContract = (stage: string) => stage === "code_review" ? { cr_self_fix: true }
  : stage === "e2e_verify" ? { qa_self_fix: true }
  : stage === "test_acceptance" ? { tr_recovery_contract: true } : {};
const args = process.argv.slice(2);
const command = args[0] ?? "help";
const val = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
const required = (name: string) => val(name) || fail(`missing --${name}`);
const fail = (message: string): never => { throw new Error(message); };
// A problem the worker that handed in can fix itself (a malformed handoff, a missing or invalid artifact,
// a review of a version that has since changed): the stage goes back to it with the reason, the Run goes on.
class SentBack extends Error {}
// Completed PR work is retained while the coordinator resolves its document input.
class FinalSpecInvalid extends Error {}
const sendBack = (message: string): never => { throw new SentBack(message); };
function agentOption(): "claude" | "codex" | undefined {
  const agent = val("worker-agent");
  if (agent !== undefined && agent !== "claude" && agent !== "codex") fail("--worker-agent must be claude or codex");
  return agent as "claude" | "codex" | undefined;
}
// --rd-agent: the agent an "auto" RD uses for this Run, chosen once when it starts; it needs a stated reason.
function rdAgentOption(): { rd_agent: "claude" | "codex"; rd_agent_source: string } {
  const agent = val("rd-agent"), source = val("rd-agent-source");
  if (!args.includes("--rd-agent")) {
    if (args.includes("--rd-agent-source")) fail("--rd-agent-source requires --rd-agent");
    return { rd_agent: "claude", rd_agent_source: "未指定，按默认 Claude" };
  }
  if (agent !== "claude" && agent !== "codex") fail("--rd-agent must be claude or codex");
  if (!source?.trim()) fail("--rd-agent requires --rd-agent-source with the label or reason it was chosen by");
  return { rd_agent: agent as "claude" | "codex", rd_agent_source: source!.trim() };
}
// --issue: the GitHub Issue URL the Run was started from (the Issue watcher passes it).
function issueOption(): string | undefined {
  const url = val("issue");
  if (url === undefined) return undefined;
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(url)) fail("--issue must be a GitHub Issue URL");
  return url;
}

function defaultMailTo(): string | undefined {
  const path = resolve(homedir(), ".config/orca-feature-workflow/mail.json");
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8")).to;
  if (value === undefined || value === "") return undefined; // no recipient: conversation only
  if (typeof value !== "string" || !value.includes("@")) fail("invalid workflow mail recipient config");
  return value;
}
// Mail that needs the user waits this long, so an answer in conversation can make it unnecessary.
function mailDelaySeconds(): number {
  const path = resolve(homedir(), ".config/orca-feature-workflow/mail.json");
  const minutes = Number(val("mail-delay-minutes") ?? (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).delay_minutes : undefined) ?? 5);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) fail("mail delay must be 0..1440 minutes");
  return Math.round(minutes * 60);
}
const sendAfter = (config: Config) => new Date(Date.now() + (config.mail_delay_seconds ?? 300) * 1000).toISOString();
const skillDir = resolve(import.meta.dir, ".."); // scripts/ sits under the skill root
// Superpowers skills reused for working in parallel inside one stage; installed for Claude and for Codex
// (as a plugin, by the container's setup-agent-suites), so a worker uses them by name.
const superpowersSkill = (name: string) => `the superpowers ${name} skill`;
// Planning: look things up in parallel, write the document yourself.
// ownTools: the stage's sub-agents are the worker's own (no other provider named for it); then which tool is said here.
const OWN_TOOLS = " (Claude: the Agent tool; Codex: its multi-agent sub-agents)";
const RESEARCH_IN_PARALLEL = (ownTools = true) => "Investigate in parallel, write alone: split what you must find out (code, docs, interfaces, data, per module or area) into independent questions " +
  `and give them to sub-agents at the same time, following ${superpowersSkill("dispatching-parallel-agents")}${ownTools ? OWN_TOOLS : ""}. ` +
  "Then write the document yourself from their findings, as one consistent whole. For a small change, just do it yourself. " + SUBAGENT_DUTY;
// Whoever the work goes to, the worker answers for it: a full brief out, a review of what comes back.
const SUBAGENT_DUTY = "You answer for whatever a sub-agent does, the reviews and look-ups you add included. Brief each one fully, since it starts knowing nothing of this task: " +
  "the goal and why it matters, the accepted Spec and Plan points it serves (with their paths), what is already known or decided, the files it may read and change, " +
  "the interfaces and project rules it must keep, how its result is checked, and what it hands back. Review what comes back before you use it: read the result and the diff against the brief, " +
  "run the checks it affects, and have what falls short done again or do it yourself. In your hand-in summary name the sub-agents you used (provider, model, how many), or say you used none and why.";
// Who the split-off work of a stage goes to, when the workflow names someone other than the worker's own sub-agents
// (workflow.yaml: an agent's subagent / subagents). The worker still briefs, reads and answers for every result.
// The stage's sub-agents, first in line and fallback, with their models as this account has them.
function stageSubagentLine(state: State, stage: string) {
  const chosen = stageSubagent(runWorkflow(state), stage);
  if (!chosen) return undefined;
  // A Codex family name (luna, sol) is the newest model of that family this account has. None of that family: that
  // agent cannot be used here, and the next one in line is.
  const usable = (choice: { provider: string; model: string }) => {
    if (choice.provider !== "codex") return choice.model;
    try { return codexModel(choice.model) ?? ""; } catch { return undefined; }
  };
  const line = [chosen, ...(chosen.fallback ? [chosen.fallback] : [])].map(choice => ({ choice, model: usable(choice) }))
    .filter(item => item.model !== undefined) as Array<{ choice: { provider: string; model: string }; model: string }>;
  return { chosen, line };
}
// Whether the worker's own sub-agent tool is the one the stage names (or none is named).
const ownSubagents = (state: State, stage: string, worker: string) => { const first = stageSubagentLine(state, stage)?.line[0]; return !first || first.choice.provider === worker; };
// The model a Claude worker's own sub-agents run on when they are used anyway (CLAUDE_CODE_SUBAGENT_MODEL at launch):
// the Claude choice the stage names. Set in the environment, not said in the brief, so it is no invitation to skip the other provider.
function claudeSubagentModel(state: State, stage: string) {
  return stageSubagentLine(state, stage)?.line.find(item => item.choice.provider === "claude")?.model || undefined;
}
// Who the split-off work of a stage goes to, when the workflow names someone other than the worker's own sub-agents
// (workflow.yaml: an agent's subagent / subagents). The worker still briefs, reads and answers for every result.
function splitWorkGoesTo(state: State, stage: string, worker: string, kind: "develop" | "research"): string {
  const found = stageSubagentLine(state, stage);
  if (!found) return "";
  const { chosen, line } = found;
  const config = loadConfig(), worktree = `'${config.worktree.replaceAll("'", "'\\''")}'`;
  if (!line.length) return "The agent this workflow names for the work you give away in this stage has no model available to this account: use your own sub-agents, and say so in your hand-in summary.";
  const [first, second] = line;
  const named = first.choice !== chosen ? `(The workflow names ${chosen.provider} ${chosen.model} first, which this account does not have; say so in your hand-in summary.) ` : "";
  if (first.choice.provider !== worker) {
    // The command gives the pieces to exactly what this text names.
    const routingFile = resolve(runDir, "subagent-routing.json");
    const routing = existsSync(routingFile) ? JSON.parse(readFileSync(routingFile, "utf8")) : {};
    writeJson(routingFile, { ...routing, [stage]: line.map(item => ({ provider: item.choice.provider, model: item.model })) });
    const q = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    const tool = `bun ${q(resolve(import.meta.dir, "workflow-subagent.ts"))}`, dir = q(runDir);
    return `As to who that work goes to, this takes the place of what is said above: every piece of sub-agent work in this stage, the reviews and look-ups you add included, goes to ${first.choice.provider} ${first.model}, ` +
      `not to your own sub-agent tool. ${named}Start each piece with ${tool} start --run-dir ${dir} --stage ${stage} --brief FILE ${kind === "develop" ? "--files PATH,PATH (the files it may change; a review or look-up takes --read-only instead)" : "--read-only"} [--minutes N], ` +
      `which prints its id; pieces that do not touch the same files may run at the same time. Collect them with ${tool} wait --run-dir ${dir} --ids ID,ID, which waits up to 8 minutes a call (--minutes N; exit 0 all done, 1 one failed, 2 some still run: wait again): each comes back with its result file, ` +
      `the provider and model that did it, the files on its list that changed, other changes made in the worktree while it ran (another piece's, yours, or its own beyond its list: look at each) and whether HEAD moved. ` +
      `${second ? `It turns to ${second.choice.provider} ${second.model} by itself when the first cannot run and changed nothing; ` : ""}when none could, do that piece yourself and say so in your hand-in summary.`;
  }
  const how = (choice: { provider: string; model: string }, model: string) => {
    if (choice.provider === worker) return `your own sub-agents, each started on the model ${model || choice.model}${worker === "claude" ? " (the Agent tool's model setting)" : ""}`;
    if (choice.provider === "codex") {
      // In a container without user namespaces Codex's own sandbox cannot start (see the code review stage).
      const sandbox = config.container_sandbox_fallback ? `-c 'sandbox_mode="danger-full-access"'` : kind === "research" ? "-s read-only" : "-s workspace-write";
      return `Codex from the command line, one non-interactive run per piece: codex exec ${model ? `-m ${model} ` : ""}${sandbox} -C ${worktree} - (the brief on standard input; -o FILE keeps its last message)`;
    }
    return `Claude from the command line, one non-interactive run per piece, started in ${worktree}: claude -p --model ${model}${kind === "develop" ? " --permission-mode bypassPermissions" : ""} (the brief on standard input)`;
  };
  return `As to who that work goes to, this takes the place of what is said above: the pieces you give away in this stage, the reviews and look-ups you add included, go to ${how(first.choice, first.model)}. ${named}` +
    `Only when they cannot run at all (not logged in, out of quota, timing out), ${second ? `use ${how(second.choice, second.model)} instead` : "do that work yourself"}, and say so in your hand-in summary.`;
}
// Development: develop in parallel, integrate yourself.
const DEVELOP_IN_PARALLEL = (ownTools = true) => "Develop in parallel, integrate yourself: break your work into steps; steps that touch different files and do not depend on each other go to sub-agents " +
  `at the same time, following ${superpowersSkill("subagent-driven-development")} for each sub-agent's brief and review and ${superpowersSkill("dispatching-parallel-agents")} for running them together` +
  `${ownTools ? OWN_TOOLS : ""}. Steps that share files you do in order. Then integrate their work yourself: check each change, resolve overlaps, ` +
  "merge their existing evidence, run the checks introduced or invalidated by integration, and hand in as usual; you answer for the whole result. Tell the sub-agents too that running the tests after every small change is slow: " +
  "they batch their changes, and how often to run the tests is theirs to plan. " +
  "For a small change, just do it yourself. " + SUBAGENT_DUTY;
// Why a developer should not run the unit tests after every small change; when to run them is the developer's to plan.
const REPOSITORY_GATES = "Use the repository's existing CI configuration, required merge checks and explicit validation requirements as the authority. " +
  "Do not invent blanket per-commit build, clippy or full-suite requirements, add a parallel CI/local gate, or change CI triggers and required statuses without an explicit user request. " +
  "For ordinary documentation-only changes, follow the existing gates' applicable scope; do not add source builds/tests merely because a document or delivery report changed. Reuse valid current results, preserve required checks, and never fabricate test counts or a CI pass.";
const EFFICIENT_VERIFICATION = "Choose the fastest implementation and verification that sufficiently proves the affected behavior. Read existing results before planning new work. " +
  "Use the actual diff, callers, shared dependencies, build inputs and interface contracts to select checks; do not run an untouched platform's suite merely because it exists in this repository. " +
  "Batch related edits before testing. Merge already completed package evidence; do not repeat the same command on unchanged inputs because the phase or Agent name changed. " +
  "Classify each result fresh, carried, failed or unverified. Carried results retain their original Task/report, tested version and raw logs; explain why the check's code, tests, dependencies, environment and contract remain applicable. " +
  "Before repeating a check or reopening a phase, identify the concrete new failure mode or unresolved evidence gap, explain why existing evidence does not cover it, and choose the least costly sufficient way to resolve it. A merge, a new commit, two branches touching the same file, or an additive contract declaration alone does not justify rerunning tests. Read the actual combined changes and existing evidence first; carry applicable results when no new interaction or invalidated assumption remains. Resolve uncertainty by inspecting the relevant facts before defaulting to another test/review cycle; when a real gap remains, run only the smallest sufficient affected check. Preserve existing CI and required merge gates. A real-link acceptance requirement still needs real-link evidence. " +
  "Choosing related tests and carrying valid evidence does not skip a workflow phase; a coordinator may record a justified intervention to skip inapplicable or redundant phases, while actual user approval gates remain the user's decision. Do not claim cached, skipped or carried results were freshly executed.";
const WORKER_TEST_EVIDENCE = (state: State, stage: string) => "R&D and repair workers own the test/fix loop; there is no separate unit-test phase and the runner never executes or reruns project tests. " +
  `Before the final checks, obtain the current delivery version with bun ${resolve(import.meta.dir, "workflowctl.ts")} tree-sha --run-dir ${runDir}. ` +
  (loadConfig().unit_command ? `The coordinator suggested ${JSON.stringify(loadConfig().unit_command)} as a test command; choose the actually affected checks and explain any scope adjustment. ` : "") +
  (["implement", "review_fix", "test_fix", "merge"].includes(stage)
    ? "For changes affecting program behavior, complete affected module tests and required dependency/contract checks. For documentation-only changes, follow the existing repository gates rather than inventing tests just to fill this report; if the handoff contract cannot truthfully represent the available evidence, report that gap to the coordinator. Submit unit_results for this R&D handoff. "
    : "Read the accepted test evidence first. CR and QA do not rerun it merely because the stage changed; only changed code, tests, dependencies, contracts, earlier failures or uncovered acceptance criteria require the affected checks. Submit new unit_results only when your work invalidates the accepted evidence. ") +
  "In unit_results.checks list only commands that actually ran one or more tests; record git diff --check, type checking and other zero-test checks separately as supporting evidence. When unit_results is needed, save it as a JSON file outside the repository: " +
  '{"tree_sha256":"current delivery tree","exit_code":0,"failed_tests":0,"tests_run":N,"checks":[{"status":"fresh|carried","command":"actual command","cwd":"absolute path","tested_tree":"original tested tree","exit_code":0,"failed_tests":0,"tests_run":N,"evidence":"absolute raw log path","evidence_sha256":"SHA256 of raw file","source":"original Run/Task/report for carried","applicability":"unchanged inputs/dependencies/contracts for carried"}]}. ' +
  "Do not rewrite an old tested version as the current tree: tree_sha256 binds the applicability of this delivery's combined report, each check retains its actual tested_tree. " +
  "When only documents changed after a check ran (as the runner classifies them; agent instructions such as AGENTS.md or CLAUDE.md are code), keep it with its own tested_tree; it still covers the delivery and is not run again. " +
  "Aggregate tests_run counts only fresh executions; carried checks keep their original counts individually. Run commands with bounded duration and save their real output, exit status and counts. Failures or missing evidence stay explicit; ask the coordinator for an actual blocker rather than fabricate a successful report.";
// What makes a Run slow without making it better: rounds on one problem that does not give way, checks the acceptance
// criteria do not ask for, evidence kept whole, questions that need no one. Every worker that tests or repairs gets these.
const ROOT_CAUSE_FIRST = () => `Fix problems by ${superpowersSkill("systematic-debugging")}: root cause before any fix, one hypothesis at a time; after repeated failed fixes, look for the cause in the chosen technical approach or architecture instead of trying another fix of the same kind. ` +
  "The aim is to solve the problem: if a different approach solves it without changing the existing architecture and stays within the accepted Spec and Plan, switch to it yourself and say so in your hand-in; " +
  "if solving it needs the existing architecture changed, propose that to the coordinator (what to change, why, and what it costs) for the user to decide. " +
  "Fix the cause where it lives, not with a patch over the symptom (a special case, a flag, a retry or a catch that hides it): patches pile up into a system that breaks in ways no one understands. " +
  "Where the code at the cause is itself unsound, make a small local refactor so the fix fits cleanly, keeping behaviour elsewhere unchanged and covered by tests. " +
  "Where a library, platform, service or model interface is involved, look up known causes and solutions on the web (official documentation, issue trackers) first. " +
  `When the problem is how a model behaves under a prompt, skill or tool description, follow the "修模型行为" section of ${resolve(skillDir, "templates", "testing.md")} rather than rewording round after round.`;
const REPAIR_LIMIT = "If the same problem is still not fixed after three rounds of repair and retest (rounds on that one problem, not review rounds), stop working on it: ask the coordinator once, with the root cause as you understand it, what you tried and looked up, the change you propose to solve it (marking whether it changes the existing architecture), whether the key part of the problem is solved and only edge cases remain, and where the evidence is; do not start a fourth round unless told to. " +
  "That one problem must not hold up the rest: ask with a short --timeout-ms and, while it waits, go on with the work that does not depend on it (other test cases, other steps of the Plan); then wait for the answer with --resume and the original message ID, and hand in only once it has come. " +
  "The coordinator may let the case pass, send you back for one more round, ask the user, or have a technical expert propose a solution for the user to confirm; do what the answer says.";
// Where a worker's own files go: the project's rules first; the Run directory holds only what the workflow names.
function filePlaces(wt: string | undefined) {
  const places = wt ? scratchPlaces(wt) : undefined;
  return "Where files go: follow the project's own AGENTS.md/CLAUDE.md rules for where files belong first. " +
    "The Run directory holds only the files this workflow asks you for by path (hand-ins, handoffs, question details, judgment items); put nothing else there. " +
    (places?.scratch ? `Put any other file nobody commits (logs, screenshots, test output, build output, installation packages, downloads, device or database backups) under ${places.scratch}: Git leaves it out, so it is no code change, and it goes when the worktree is removed; a file left elsewhere in the worktree counts as a code change. ` +
      `Only a file that must outlive the worktree goes under ${places.cache}. ` : places ? `Put any other file nobody commits under ${places.cache}. ` : "") +
    "Refer to files by absolute path and do not make copies of a file that already exists elsewhere.";
}
const MESSAGE_RULES = "Send progress as heartbeats: they are filed without anyone reading them at the time. Anything you need the coordinator to decide or do, including a blocker, goes through orchestration ask (or an escalation). " +
  "Keep a question short: first what you need decided or done and the options, in a few sentences; put details in a file under the Run directory and give its path.";
const FIX_WITHOUT_ASKING = "Do not ask permission for a fix that stays within the accepted Spec and Plan: make it and list it in your hand-in.";
const WHY_NOT_TEST_EVERY_CHANGE = "Running the unit tests after every small change takes a lot of time (each run builds and tests again) and slows the work down. " +
  "Write the tests as you go or up front, and run them once a batch of changes is done; how often depends on the size of the work, and is yours to plan. " +
  "This holds over any skill that asks for a test run after each step.";
const BOUNDED_COMMANDS = "Do not run an endless foreground command or leave one tool call waiting for continuous output (for example log streams, tail -f, watch, or a server). " +
  "Use a bounded snapshot or a command with a finite timeout. If a service must keep running, start it in a managed background session, keep its session ID, poll finite output, and stop it when done. " +
  "For every external review, test or sub-agent, start long work in a managed background task and record its task/session ID, result paths and exit status. Wait only for the task ID or child process returned by this launch; use the tool's task/output API, or wait on your own child in its owning shell. Never infer completion from a system-wide process-name search (pgrep/ps matching codex, claude, a test runner or any shared command); it can match other Runs and the waiting shell itself. A result file appearing or output becoming quiet is not proof of completion. Keep each foreground wait at most 60 seconds, then handle pending coordinator messages before collecting again. Do not restart a completed review just because unrelated processes still run. " +
  `Use structured state for the exact operation, not an endless until/grep loop for one log phrase. Ordinary completion and completion after authorization/resumption may use different log names. For multi-step product waits use bun ${resolve(import.meta.dir, "workflow-wait.ts")} --spec WAIT_SPEC.json --output WAIT_RESULT.json (in a managed background session), or an equivalent identity-checked observer with an overall deadline, an inactivity bound and bounded read-only probes. Choose bounds for this test; poll its own session at most 60 seconds at a time. The observer result is not a product pass: task/model completion and the external business action are separate, and an unknown irreversible action result must never be retried. On timeout or no changed real step, inspect the original operation, authorization/resumption status and action records, save a concrete diagnosis and escalate it once; do not silently renew the same wait or send repeated progress-only nudges. A heartbeat or updated sampling timestamp is not real progress. ` +
  "While waiting for a user's answer, do not create timers, scheduled jobs or periodic background loops for unsolicited progress reports or notifications. Use Orca's native ask/reply; after an ask timeout, resume the same question ID silently, without creating another question or reporting 'still waiting'. The runner drives this workflow: whenever the runner or coordinator asks for progress or gives an instruction, respond promptly, including the requested nudge-reply heartbeat, even while waiting for the user. Keep the preamble's heartbeat cadence; a wait timeout alone is not a reason for an unsolicited report. " +
  "Keep your agent turn able to receive coordinator messages; pass this rule to any sub-agent you start.";
const ctl = resolve(import.meta.dir, "workflowctl.ts");
const dispatchScript = resolve(import.meta.dir, "orca-dispatch.ts");
const ade = process.env.ORCA_ADE_BIN || resolve(import.meta.dir, "orca-cli.ts");
const runDir = resolve(val("run-dir") ?? ".");
const configFile = resolve(runDir, "runner.json");
// All configured judgment points share the same intervention mechanism. The material and project versions,
// rather than a file category or a particular failure, determine whether a prior decision still applies.
function coordinatorContext(point: Point, material: Record<string, string>) {
  if (!point.name || !existsSync(configFile)) return;
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const state = loadState();
  if (!state.repo_path) return;
  const input = recordDecisionInput(runDir, point.stage ?? state.stage, point.name,
    currentSkipScope(runDir, config.worktree, { readOnly: true }), material);
  const override = applicableDecisionOverride(runDir, input);
  return { input, override };
}
function decide<T extends { reason?: unknown; read?: unknown }>(...args: Parameters<typeof judgeDecision<T>>) {
  const context = coordinatorContext(args[0], args[2]);
  try {
    const result = judgeDecision<T>(args[0], args[1], args[2], args[3], { ...args[4], override: context?.override });
    if (context) {
      recordDecisionResult(runDir, context.input, { ...result, source: context.override?.source ?? "agent" });
      if (context.override) console.log(JSON.stringify({ event: "coordinator_judgment_used", stage: context.input.stage,
        point: context.input.point, decision_id: context.override.source, answer: result.answer, reason: result.reason }));
    }
    return result;
  } catch (error) {
    if (context) recordDecisionResult(runDir, context.input, { unavailable: true, source: context.override?.source ?? "agent", reason: String(error), raw: error instanceof AgentDecisionUnavailable ? error.raw : undefined });
    throw error;
  }
}

const pendingFile = resolve(runDir, "runner-pending.json");
const parallelFile = resolve(runDir, "parallel-implementation.json");
function containerNeedsSandboxFallback() {
  if (process.platform !== "linux" || !existsSync("/.dockerenv")) return false;
  const probe = spawnSync("unshare", ["-Ur", "true"], { timeout: 5000, encoding: "utf8" });
  return probe.status !== 0;
}

// How long the loop rests between rounds: the Run's poll_seconds. Tests shorten both waits, since each of the many
// runners they start would otherwise sit idle for a second or more.
const pollMs = (config: { poll_seconds: number }) => Number(process.env.ORCA_WORKFLOW_POLL_MS) || config.poll_seconds * 1000;
const MERGE_POLL_MS = Number(process.env.ORCA_WORKFLOW_MERGE_POLL_MS ?? "30000");
// A wait on a person: after this long, rounds come this far apart (see restWhileWaiting).
const secondsFrom = (name: string, standard: number) => { const given = Number(process.env[name] ?? standard); return (Number.isFinite(given) && given >= 0 ? given : standard) * 1000; };
const WAIT_SLOW_AFTER_MS = secondsFrom("ORCA_WORKFLOW_WAIT_SLOW_AFTER_SECONDS", 60);
const WAIT_REST_MS = secondsFrom("ORCA_WORKFLOW_WAIT_REST_SECONDS", 30);
const DEFINITE_ANSWERS = ["terminal_handle_stale", "terminal_gone"];
// Waits between attempts of a call to an outside service that may not answer for a moment.
const RETRY_WAITS_MS = (process.env.ORCA_WORKFLOW_RETRY_WAITS_MS ?? "5000,20000,60000").split(",").map(Number).filter(n => n >= 0);
// Orca not answering after those retries, or a dispatch that never reached Orca, stops nothing for good: the runner
// waits and goes on by itself, as resume would. It stops only when the outage outlasts these waits (about an hour);
// a round that ran ten minutes before failing counts as a new outage.
const OUTAGE_WAITS_MS = (process.env.ORCA_WORKFLOW_OUTAGE_WAITS_SECONDS ?? "60,120,300,600,600,600,600,600").split(",")
  .map(Number).filter(n => n >= 0).map(n => n * 1000); // "none": no waiting, the runner stops at once
const orcaOutage = (message: string) => /dispatch did not happen|^Orca .*(unavailable or timed out|ETIMEDOUT)/.test(message);
// GitHub saying there is no such PR is not retried; anything else (no answer, rate limit) is.
// Login, permission or rate-limit errors are outside trouble, not a missing PR.
const answered = (p: ReturnType<typeof Bun.spawnSync>) => /could not resolve to a pullrequest|no pull requests? found|HTTP 404/i.test(p.stderr.toString());
function retried(call: () => ReturnType<typeof Bun.spawnSync>) {
  let p = call();
  for (const wait of RETRY_WAITS_MS) { if (p.exitCode === 0 || answered(p)) break; Bun.sleepSync(wait); p = call(); }
  return p;
}
function run(argv: string[], env?: Record<string, string>) {
  const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: env ? { ...process.env, ...env } : process.env });
  if (p.exitCode !== 0) fail(`${argv.slice(0, 3).join(" ")} exited ${p.exitCode}: ${p.stderr.toString().trim()} ${p.stdout.toString().trim()}`);
  return p.stdout.toString().trim();
}
function controller(...argv: string[]) { return run([process.execPath, ctl, ...argv, "--run-dir", runDir]); }
function orca(...argv: string[]) {
  return orcaWithTimeout(undefined, ...argv);
}
function orcaWithTimeout(timeoutMs: number | undefined, ...argv: string[]) {
  let data: any;
  const send = argv[0] === "terminal" && argv[1] === "send";
  const workerStart = argv[0] === "orchestration" && argv[1] === "worker-start";
  const call = () => spawnSync(ade, [...argv, "--json"], { encoding: "utf8", timeout: timeoutMs ?? (send || workerStart ? 90_000 : 30_000), maxBuffer: 16 * 1024 * 1024 });
  // Orca sometimes does not answer for a while; only a read is asked again. A call that changes something
  // (creating a Run, sending a prompt, closing a terminal) is never repeated blindly.
  const read = ["task-list", "dispatch-show", "run-show"].includes(argv[1]) || argv[0] === "terminal" && argv[1] === "show";
  // A definite answer about a terminal (its handle unknown, it is gone) is not retried; "Orca unavailable"
  // and other errors are, since Orca prints those as ok:false JSON too.
  const answered = (q: ReturnType<typeof call>) => { try { const out = JSON.parse(q.stdout); return out?.ok === false && DEFINITE_ANSWERS.includes(out.error?.code); } catch { return false; } };
  let p = call();
  for (const wait of read ? RETRY_WAITS_MS : []) { if (!p.error && p.status === 0 || answered(p)) break; Bun.sleepSync(wait); p = call(); }
  if (send) {
    let response: any;
    try { response = JSON.parse(p.stdout); } catch { /* no receipt is not proof of rejection */ }
    const stages = response?.result?.send?.prompt?.stages;
    const accepted = Array.isArray(stages) && (stages.includes("input_accepted") || stages.includes("turn_started"));
    const error = response?.error;
    const notSent = !accepted && ((p.error as NodeJS.ErrnoException)?.code === "ENOENT" || response?.ok === false &&
      (["terminal_not_found", ...DEFINITE_ANSWERS].includes(error?.code) ||
        error?.code === "native_not_found" && error?.message === "Orca native CLI was not started, so no input was sent." ||
        error?.code === "runtime_unavailable" && error?.message === "Orca could not verify prompt-delivery support, so no input was sent. Wait for the execution host to become reachable and retry."));
    if (notSent) throw Object.assign(new Error(`Orca terminal send did not send input: ${p.error?.message ?? JSON.stringify(error)}`),
      { orca_not_sent: true, orca_code: error?.code });
  }
  try { data = JSON.parse(p.stdout); } catch { /* Preserve malformed output in the diagnostic below. */ }
  if (p.error || p.status !== 0 || !data?.ok) {
    const code = data?.error?.code ?? (p.error as NodeJS.ErrnoException)?.code ?? (p.signal ? "process_signalled" : !data ? "invalid_json" : "orca_error");
    const message = data?.error?.message ?? p.error?.message ?? "Orca returned no successful receipt";
    const diagnostic = { command: argv.slice(0, 2).join(" "), code, message, error: data?.error, result: data?.result,
      stdout: p.stdout, stderr: p.stderr, exit_code: p.status, signal: p.signal,
      process_code: (p.error as NodeJS.ErrnoException)?.code };
    const unavailable = p.error || p.status !== 0 && !data ? " unavailable or timed out" : "";
    throw Object.assign(new Error(`Orca ${diagnostic.command}${unavailable} ${code}: ${String(message).slice(0, 180)}; stderr: ${String(p.stderr ?? "").slice(0, 180)}; exit: ${p.status}; signal: ${p.signal ?? "none"}`),
      { orca_code: code, orca_diagnostic: diagnostic, orca_unavailable: Boolean(p.error || p.status !== 0 && !answered(p)) });
  }
  return data.result;
}

// The Tasks whose hand-in the runner accepted: their done reports need no one's attention.
const acceptedTasksFile = resolve(runDir, "accepted-tasks.json");
const acceptedTasks = (): Array<{ task: string; at: string }> => {
  try {
    if (!existsSync(acceptedTasksFile)) return [];
    // An earlier form listed only the Task ids: those were accepted no later than the file was last written.
    const written = new Date(statSync(acceptedTasksFile).mtimeMs).toISOString();
    return (JSON.parse(readFileSync(acceptedTasksFile, "utf8")) as unknown[]).map(item => typeof item === "string" ? { task: item, at: written } : item as { task: string; at: string }).filter(item => typeof item?.task === "string");
  } catch { return []; }
};
const noteAcceptedTask = (task?: string) => { if (task && !acceptedTasks().some(item => item.task === task)) writeJson(acceptedTasksFile, [...acceptedTasks(), { task, at: new Date().toISOString() }].slice(-500)); };
// A report that comes well after its Task was accepted is not the one the runner acted on: the worker did something more.
const DONE_REPORT_WINDOW_MS = 5 * 60_000;
// A worker's answer to the runner's own nudge, the done report of a Task whose hand-in the runner accepted, and a
// worker's progress reports are read and acted on by the runner alone, or call for nothing. They are settled here
// instead of being handed to the coordinator to file.
function settleOwnMessages() {
  const accepted = new Map(acceptedTasks().map(item => [item.task, Date.parse(item.at)]));
  const settledBefore = new Set(listInbox(runDir, "resolved").filter(entry => entry.settled_by_runner === "accepted-task" || entry.resolution_id === "runner:accepted-task").map(entry => entry.task_id));
  for (const entry of listInbox(runDir, "received")) {
    const acceptedAt = entry.type === "worker_done" && entry.task_id ? accepted.get(entry.task_id) : undefined;
    // One done report per accepted Task, from around the time it was accepted.
    const acted = acceptedAt !== undefined && !settledBefore.has(entry.task_id) && Date.parse(entry.received_at) <= acceptedAt + DONE_REPORT_WINDOW_MS;
    // A progress report asks nothing of anyone: filed, and still to be read under "resolved".
    const why = isCoordinatorWake(entry.raw, loadConfig()) ? "coordinator-wake" : isNudgeReply(entry.raw) ? "nudge-reply" : acted ? "accepted-task" :
      isProgressReport(entry) ? "heartbeat" : undefined;
    if (acted) settledBefore.add(entry.task_id);
    if (!why) continue;
    try { settleByRunner(runDir, entry.id, why); } catch { /* being taken by the coordinator right now: next round */ }
  }
}
function notifyCoordinatorInbox(config: Config) {
  settleOwnMessages();
  const path = resolve(runDir, "runner-inbox-notice.json");
  const actionable = inboxToTell(runDir);
  const entries = listInbox(runDir);
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const rawOutstanding = new Set(inboxNoticeOutstanding(runDir).map(entry => entry.id));
  const notices = listNotifications(runDir).filter(item => item.key.startsWith("inbox:"));
  for (const notice of notices) {
    const entry = byId.get(notice.key.slice("inbox:".length));
    if (!entry) retireNotification(runDir, notice.id, "inbox source is no longer available");
    else if (entry.claimed_at && !entry.settled_by_runner) {
      if (notice.status === "pending") acknowledgeNotification(runDir, { run: config.orca_run, id: notice.id, instance_id: notice.instance_id, coordinator: config.coordinator });
    } else if (entry.resolved_at || entry.settled_by_runner) {
      retireNotification(runDir, notice.id, "inbox source was settled by the runner");
    } else if (!rawOutstanding.has(entry.id) && notice.status === "pending") {
      retireNotification(runDir, notice.id, "inbox source was routed elsewhere");
    }
  }
  const records: any[] = [], pending: typeof actionable = [];
  for (const entry of actionable) {
    try {
      const record = ensureNotification(runDir, { run: config.orca_run, key: `inbox:${entry.id}`, kind: "inbox",
      body: `An unclaimed inbox message of type ${entry.type} needs coordinator handling.`, coordinator: config.coordinator,
      source: { message_id: entry.id, type: entry.type } });
      if (record.status === "pending") { records.push(record); pending.push(entry); }
    }
    catch (error) { recordNotificationFault(`inbox:${entry.id}`, error); }
  }
  const notifications = records.map(record => {
    try { return notifyCoordinatorNotification(config, record.id); }
    catch (error) { recordNotificationFault(record.key, error); return record; }
  });
  let previous: any = {};
  let legacyCorrupt = false;
  if (existsSync(path)) {
    try { previous = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) {
      legacyCorrupt = true;
      writeJson(resolve(runDir, "runner-inbox-notice-fault.json"), { path, status: "fault", observed_at: new Date().toISOString(), error: String(error).slice(0, 300) });
    }
  }
  // Retain this old file as migration evidence; only the notification ledger is authoritative.
  if (!pending.length) {
    if (!legacyCorrupt && !inboxNoticeOutstanding(runDir).length) rmSync(path, { force: true });
    return;
  }
  if (!legacyCorrupt) writeJson(path, { ids: pending.map(entry => entry.id).sort(), notification_ids: notifications.map(item => item.id),
    instance_id: previous.instance_id ?? randomUUID(), at_ms: Date.now(), transport_started: notifications.some(item => item.attempts.at(-1)?.state === "turn_started"),
    status: "pending_feedback" });
}
function matchesOriginalDispatch(receipt: any, task: any, dispatch: any) {
  return task?.id === receipt.task && task.run_id === receipt.run && coordinatorOwnsTask(task, dispatch, receipt.from) &&
    dispatch?.id === receipt.dispatch && dispatch.run_id === receipt.run && dispatch.task_id === receipt.task &&
    dispatch.assignee_handle === receipt.terminal &&
    (task.dispatch_id == null || task.dispatch_id === receipt.dispatch) &&
    (task.assignee_handle == null || task.assignee_handle === receipt.terminal);
}
// Orca may confirm a worker's turn late (its first heartbeat, a slow prompt). Until this long after the
// dispatch an unconfirmed turn is waited for, not reported; after it, the coordinator inspects.
const TURN_WAIT_MS = Number(process.env.ORCA_WORKFLOW_TURN_WAIT_SECONDS ?? "600") * 1000;
const stillWaiting = (since: string | undefined) => since !== undefined && Date.now() - Date.parse(since) < TURN_WAIT_MS;
// A dispatch whose worker never showed its turn: only facts count, never the wait alone. Past the wait, no
// heartbeat on the Dispatch and its terminal closed (the coordinator closes it after looking).
// Whether Orca says a terminal is closed: not connected, or gone. A stale handle is not "closed": after an
// Orca restart a live terminal gets a new handle and the old one goes stale, so that is "unknown".
function terminalState(terminal: string): "open" | "closed" | "unknown" {
  try { return orca("terminal", "show", "--terminal", terminal).terminal?.connected === false ? "closed" : "open"; }
  catch (error) { return /terminal_gone/.test(String(error)) ? "closed" : "unknown"; }
}
// A worker the nudges reported (silent, or its terminal gone) whose terminal is now closed: no worker is on
// the task any more, so the coordinator may redo or send back without a second worker beside it.
function reportedAndClosed(pending: Pending) {
  if (!pending.task || !pending.terminal) return false;
  try {
    const seen = JSON.parse(readFileSync(resolve(runDir, "worker-watch.json"), "utf8"))[pending.task];
    if (!seen?.reported) return false;
  } catch { return false; }
  return terminalState(pending.terminal) === "closed";
}
// Or the coordinator looked (in Orca, after a restart left only stale handles) and confirms no worker is on it.
const noWorkerOn = (pending: Pending) => args.includes("--confirm-no-worker") || turnNeverStarted(pending) || reportedAndClosed(pending);
function turnNeverStarted(pending: Pending) {
  if (pending.phase !== "dispatching" || stillWaiting(pending.sent_at) || !pending.task) return false;
  try {
    if (orca("orchestration", "dispatch-show", "--task", pending.task).dispatch?.last_heartbeat_at) return false;
  } catch { return false; }
  if (!pending.terminal) return true;
  // Only Orca saying the terminal is not connected counts; no answer is taken as still connected.
  try { return orca("terminal", "show", "--terminal", pending.terminal).terminal?.connected === false; } catch { return false; }
}
class TurnConfirmationPending extends Error {}
class BootstrapReadinessPending extends Error {}
// Only the dispatch program can prove this: missing Task fields alone are not evidence.
function bootstrapReadinessFailed(config: Config, pending: { task?: string; terminal?: string }, receipt: any): boolean {
  if (receipt?.failure_kind !== "bootstrap_readiness") return false;
  const instance = receipt.bootstrap_instance ?? receipt.created_instance;
  const inputUnready = Array.isArray(receipt.readiness) && receipt.readiness.length === 2 &&
    receipt.readiness.every((item: any) => item?.satisfied !== true || item?.status !== "running");
  const identityUnconfirmed = receipt.bootstrap_failure === "identity_unconfirmed" &&
    Array.isArray(receipt.readiness) && receipt.readiness.some((item: any) => item?.satisfied === true && item?.status === "running") &&
    ["codex", "claude"].includes(receipt.expected_agent) &&
    Array.isArray(receipt.identity_checks) && receipt.identity_checks.length === 10 &&
    receipt.identity_checks.every((item: any) => item?.instance === instance &&
      (item.connected !== true || item.writable !== true || item.agent == null || item.worktree == null) &&
      (item.agent == null || item.agent === receipt.expected_agent) &&
      (item.worktree == null || item.worktree === config.worktree));
  if (receipt.state !== "failed_needs_inspection" || receipt.task_creation_attempted !== false ||
      receipt.task || receipt.dispatch || pending.task || pending.terminal ||
      receipt.run !== config.orca_run || receipt.from !== config.coordinator || receipt.worktree !== `path:${config.worktree}` ||
      typeof receipt.terminal !== "string" || !receipt.terminal ||
      typeof instance !== "string" || !instance || !(inputUnready || identityUnconfirmed))
    fail("bootstrap failure proof differs from the reserved Run or Task state; inspect the original receipt");
  return true;
}
function waitForBootstrap(config: Config, pending: { task?: string; terminal?: string }, receipt: any): void {
  if (bootstrapReadinessFailed(config, pending, receipt))
    throw new BootstrapReadinessPending(`worker bootstrap readiness failed before Task creation; inspect ${receipt.terminal} and use a receipt-bound retry_bootstrap decision`);
}

function confirmOriginalAgentTurn(receiptPath: string, receipt: any, task: any, since?: string) {
  if (receipt.turn_started === true && receipt.state === "turn_started") return receipt;
  if (task.status === "completed" || task.status === "failed") {
    let result: any;
    try { result = JSON.parse(task.result); } catch { fail(`settled Task ${task.id} has no structured report`); }
    if (result.reportedBy !== receipt.terminal || result.outcome !== (task.status === "failed" ? "failed" : "succeeded")) {
      fail(`settled Task ${task.id} has no matching worker report from its original terminal`);
    }
    receipt.turn_started = true; receipt.state = "turn_started";
    writeJson(receiptPath, receipt);
    return receipt;
  }
  // A worker only heartbeats inside its turn. Sending into an author's retained terminal may not report
  // turn_started even though the agent took the prompt, so its heartbeat on this Dispatch is the proof.
  const dispatch = orca("orchestration", "dispatch-show", "--task", receipt.task).dispatch;
  if (!matchesOriginalDispatch(receipt, task, dispatch)) fail(`original Orca Task/Dispatch changed while confirming ${receiptPath}`);
  if (dispatch.last_heartbeat_at) {
    receipt.turn_started = true; receipt.state = "turn_started"; receipt.turn_evidence = `heartbeat ${dispatch.last_heartbeat_at}`;
    writeJson(receiptPath, receipt);
    return receipt;
  }
  if (!receipt.request_id || !receipt.preamble || !receipt.terminal || receipt.state !== "send_outcome_unknown" || receipt.prompt_retried) {
    if (stillWaiting(since)) return undefined;
    throw new TurnConfirmationPending(`Orca has not confirmed the original agent turn within ${TURN_WAIT_MS / 60_000} minutes; inspect receipt ${receiptPath} without redispatching`);
  }
  // The prompt is retried once (marked before sending, so a send that fails is not repeated either);
  // after that only the worker's heartbeat can confirm the turn.
  receipt.prompt_retried = true; writeJson(receiptPath, receipt);
  const result = orca("terminal", "send", "--terminal", receipt.terminal, "--text", receipt.preamble,
    "--enter", "--wait-submit", "60", "--retry-request", receipt.request_id);
  if (result.send?.prompt?.observation === "incarnation_replaced") {
    receipt.recovery_error = "original request belongs to a replaced process";
    writeJson(receiptPath, receipt);
    fail(`original request ${receipt.request_id} belongs to a replaced process; inspect its Task and terminal without redispatching`);
  }
  if (result.send?.prompt?.stages?.includes("turn_started") !== true) {
    if (stillWaiting(since)) return undefined;
    throw new TurnConfirmationPending(`Orca has not confirmed the original agent turn within ${TURN_WAIT_MS / 60_000} minutes; original request ${receipt.request_id} remains pending, inspect it without redispatching`);
  }
  receipt.turn_started = true; receipt.state = "turn_started";
  writeJson(receiptPath, receipt);
  return receipt;
}
// Runs started before the flow kept the test loop as two marks; read as the route and the checks still to run.
const loadState = () => { const state = JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8")); upgrade(state); return state as State; };
const loadConfig = () => JSON.parse(readFileSync(configFile, "utf8")) as Config;
const parkFile = resolve(runDir, "runner-park.json");
const readPark = () => existsSync(parkFile) ? JSON.parse(readFileSync(parkFile, "utf8")) as { status: "requested" | "parked"; reason: string; worktree?: string } : undefined;
function hasUnsettledWorkers() {
  const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
  const parallel = existsSync(parallelFile) ? JSON.parse(readFileSync(parallelFile, "utf8")) : undefined;
  return Boolean(pending && !pending.accepted && (!pending.task || !workerTaskSettled(runDir, pending.task)) ||
    Object.values(parallel?.packages ?? {}).some((item: any) => item.phase === "dispatching" ||
      item.phase === "dispatched" && (!item.task || !workerTaskSettled(runDir, item.task))));
}
function projectDirectoryState(path: string, identity?: Config["worktree_identity"]): "present" | "missing" | "unavailable" | "replaced" {
  try {
    const stats = statSync(path);
    if (!stats.isDirectory()) return "missing";
    if (identity && (stats.dev !== identity.dev || stats.ino !== identity.ino)) return "replaced";
    accessSync(path, fsConstants.R_OK | fsConstants.X_OK);
    return "present";
  }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return "missing";
    return "unavailable"; // A permission or filesystem error does not prove deletion.
  }
}
// Write then rename, so a crash mid-write never leaves a half-written state file behind.
const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
};
// Consume the token here so workers and helper commands cannot inherit it.
const backgroundStartId = process.env.ORCA_WORKFLOW_BACKGROUND_START_ID;
delete process.env.ORCA_WORKFLOW_BACKGROUND_START_ID;
if (backgroundStartId && !/^[a-f0-9-]{36}$/.test(backgroundStartId)) fail("invalid background startup ID");
const startupFile = (id: string) => resolve(runDir, "runner-starts", `${id}.json`);
let backgroundReady = false;
let backgroundProcess: Record<string, unknown> | undefined;

function backgroundReceipt(status: string, details: Record<string, unknown> = {}) {
  if (!backgroundStartId) return;
  const receipt = { start_id: backgroundStartId, pid: process.pid, status, at: new Date().toISOString(), ...details };
  writeJson(startupFile(backgroundStartId), receipt);
  if (backgroundProcess) {
    backgroundProcess = { ...backgroundProcess, ...receipt };
    writeJson(resolve(runDir, "runner-process.json"), backgroundProcess);
  }
}

function confirmBackgroundReceiver(config: Config) {
  if (!backgroundStartId || backgroundReady) return;
  backgroundProcess = { mode: "background", command, coordinator: config.coordinator, orca_run: config.orca_run,
    started_at: new Date().toISOString(), log: resolve(runDir, "runner-starts", `${backgroundStartId}.log`) };
  backgroundReady = true;
  backgroundReceipt("running", { coordinator: config.coordinator, orca_run: config.orca_run });
}

function verifyBackgroundCoordinator(config: Config) {
  if (!backgroundStartId) return;
  verifyCoordinatorWorktree(config.coordinator, config.worktree, orca);
  verifyCoordinatorRun(config.coordinator, config.orca_run, orca);
}

async function launchBackgroundRunner() {
  required("run-dir");
  const id = randomUUID(), directory = resolve(runDir, "runner-starts");
  mkdirSync(directory, { recursive: true });
  const log = resolve(directory, `${id}.log`), fd = openSync(log, "a", 0o600);
  const childArgs = args.filter(arg => arg !== "--background");
  for (const option of ["--run-dir", "--worktree", "--managed-parent"]) {
    const index = childArgs.indexOf(option);
    if (index >= 0 && childArgs[index + 1]) childArgs[index + 1] = resolve(childArgs[index + 1]);
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [resolve(import.meta.dir, "workflow-runner.ts"), ...childArgs], {
      detached: true, stdio: ["ignore", fd, fd], cwd: runDir,
      env: { ...process.env, ORCA_WORKFLOW_BACKGROUND_START_ID: id },
    });
  } finally { closeSync(fd); }
  let spawnError: Error | undefined;
  child.on("error", error => { spawnError = error; });
  child.unref();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (spawnError) fail(`background startup failed: ${spawnError.message}; log: ${log}`);
    if (existsSync(startupFile(id))) {
      const receipt = JSON.parse(readFileSync(startupFile(id), "utf8"));
      if (receipt.start_id !== id || receipt.pid !== child.pid) fail("background startup receipt identity differs");
      if (receipt.status === "running") {
        const owner = readRunLock(runDir);
        if (child.exitCode !== null || !owner || owner.pid !== child.pid || !ownerIsLive(owner))
          fail(`background receiver stopped during startup; log: ${log}`);
        console.log(JSON.stringify({ event: "background_started", ...receipt, log }));
        return;
      }
      fail(`background startup failed: ${receipt.error ?? receipt.status}; log: ${log}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) fail(`background process exited before confirming reception; log: ${log}`);
    await Bun.sleep(100);
  }
  child.kill("SIGTERM"); // Only this new child, never an existing runner.
  fail(`background startup unconfirmed after 90 seconds; new child asked to stop; log: ${log}`);
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
// The reviewed "给用户的摘要" section of a Spec, Plan or delivery report, if present.
function userSummary(artifact?: { path: string }) {
  if (!artifact || !existsSync(artifact.path)) return undefined;
  return readFileSync(artifact.path, "utf8").match(/^##\s*给用户的摘要\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m)?.[1].trim() || undefined;
}
const artifactJson = (artifact?: { path: string }) => { try { return artifact ? JSON.parse(readFileSync(artifact.path, "utf8")) : undefined; } catch { return undefined; } };

// Plain-text approval request shown in the conversation and sent by email: readable on a phone,
// with the choices spelled out and only links the user can open.
function approvalSummary(state: State) {
  // The summary shown for approval is read from these files: they must still be the reviewed versions.
  if (state.stage === "implementation_approval") for (const key of ["spec", "plan"]) {
    const entry = state.artifacts[key];
    if (entry && sha(readFileSync(entry.path)) !== entry.sha256) fail(`the accepted ${key} changed after its review (${entry.path}); restore the reviewed version (kept in ${resolve(runDir, "accepted")}) before asking for approval`);
  }
  const path = resolve(runDir, "approvals", `summary-${state.stage}.txt`);
  mkdirSync(dirname(path), { recursive: true });
  const missing = "（文档里没有“给用户的摘要”，请在对话里问协调者）";
  const lines = state.stage === "change_approval" ? [
    "【需要你决定】是否做这次需求变更",
    `需求：${state.request}`, "",
    "变更原话：", ...currentChanges(state).map(change => `  · ${change.text}`), "",
    "变更说明（需求、计划、代码影响和要重跑的验证都在里面）：", "",
    state.artifacts.change_proposal && existsSync(state.artifacts.change_proposal.path) ? readFileSync(state.artifacts.change_proposal.path, "utf8").trim() : missing, "",
    "你可以回复：",
    "  · 同意，直接开发：按上面改需求和计划，在已写好的代码上接着改",
    "  · 同意，但先重新审查：改过的需求和计划重新审一遍，审完直接开发，不再问你",
    "  · 不改：按原来的需求继续",
  ] : state.stage === "merge_approval" ? [
    // One mail at merge time: the whole delivery report, then the merge decision.
    "【交付报告】请看完后决定是否合入这次改动",
    `需求：${state.request}`, "",
    state.artifacts.delivery && existsSync(state.artifacts.delivery.path) ? readFileSync(state.artifacts.delivery.path, "utf8").trim() : "（没有找到交付报告，请在对话里问协调者）", "",
    `PR：${artifactJson(state.artifacts.pr)?.url ?? "未找到"}（提交 ${String(artifactJson(state.artifacts.pr)?.head_commit ?? "").slice(0, 7)}）`, "",
    "你可以回复：",
    "  · 同意合入：由工作流合入这个 PR",
    "  · 我自己合入：工作流不再合入，直接结束",
    "  · 有 bug 要修，并写明现象：回到修复、单测、真机测试的循环，修好后更新 PR 再请你合入",
    "  · 要改需求，并写明意见：把需求、计划和代码要怎么改整理成变更说明，请你确认一次",
  ] : [
    "【需要你决定】是否批准开始写代码",
    `需求：${state.request}`, "",
    "需求与方案摘要：", userSummary(state.artifacts.spec) ?? missing, "",
    "实施计划摘要：", userSummary(state.artifacts.plan) ?? missing, "",
    ...(artifactJson(state.artifacts.issue)?.url ? [`详情：${artifactJson(state.artifacts.issue).url}`, ""] : []),
    "你可以回复：",
    "  · 同意：开始实现",
    "  · 要改，并写明意见：退回修改需求与方案",
    "  · 取消：结束本次任务",
  ];
  writeFileSync(path, [...lines, "", "直接回复这封邮件，或在对话里告诉协调者都可以；以先收到的明确回复为准。"].join("\n") + "\n");
  return path;
}
function agentMailPath(state: State, kind: "approval" | "delivery_report") {
  const keys = state.stage === "merge_approval" ? ["pr"] : kind === "approval" ? ["spec", "plan"] : ["delivery"];
  if (kind === "approval" && state.stage === "change_approval") {
    const subject = changeSubject(state);
    return { path: resolve(runDir, "mail", `${kind}-${state.stage}-${sha(JSON.stringify(subject)).slice(0, 12)}.json`), subject };
  }
  const subject: Record<string, string> = Object.fromEntries(keys.filter(key => state.artifacts[key]).map(key => [key, state.artifacts[key].sha256]));
  if (state.stage === "merge_approval" && state.artifacts.pr) {
    const pr = JSON.parse(readFileSync(state.artifacts.pr.path, "utf8"));
    subject.pr_url = String(pr.url);
    subject.head_commit = String(pr.head_commit);
  }
  return { path: resolve(runDir, "mail", `${kind}-${state.stage}-${sha(JSON.stringify(subject)).slice(0, 12)}.json`), subject };
}
function queueAgentMail(config: Config, state: State, kind: "approval" | "delivery_report", content: string) {
  if (!config.mail_to || !asksUserByMail(state)) return undefined;
  const { path, subject } = agentMailPath(state, kind);
  if (!existsSync(path)) writeJson(path, {
    kind, run_id: state.run_id, stage: state.stage, to: config.mail_to,
    content_path: content,
    subject,
    title: `${kind === "delivery_report" ? "【交付报告】" : state.stage === "merge_approval" ? "【交付报告】是否合入这次改动" : state.stage === "change_approval" ? "【需要你决定】是否做这次需求变更" : "【需要你决定】是否批准开始写代码"}｜${requestSummary(state)}`,
    ...(kind === "approval" ? { send_after: sendAfter(config) } : {}),
    status: "pending_agent_send", created_at: new Date().toISOString(),
  });
  console.log(JSON.stringify({ event: "agent_mail_pending", kind, path }));
  ensureMailWatch(runDir);
  return path;
}

const STAGE_LABELS: Record<string, string> = {
  spec: "写需求 Spec", spec_review: "审查 Spec", issue: "建 GitHub Issue", plan: "写实施计划", plan_review: "审查计划",
  implementation_approval: "等待实施批准", implement: "写代码", unit_verify: "单元测试", code_review: "代码审查", review_fix: "按审查修复",
  e2e_verify: "真实环境验证", test_fix: "按测试修复", test_acceptance: "独立测试验收", docs_update: "更新文档", docs_review: "文档复审",
  create_pr: "创建 PR", report: "写交付报告", merge_approval: "等待合入批准", merge: "合入", blocked: "已阻塞",
  change_proposal: "写需求变更说明", change_approval: "等待确认需求变更",
};

// Emails the user once per distinct reason when the Run needs a person: an error exit,
// a blocked Run, or a worker whose queued prompt cannot be recovered while the runner is alive.
function notifyCoordinatorNotification(config: Config, id: string, timeoutMs?: number) {
  return notifyNotification(runDir, id, {
    retryMs: Number(process.env.ORCA_WORKFLOW_NOTIFICATION_RETRY_MS ?? 300_000),
    mailAvailable: Boolean(config.mail_to),
    send: (text, requestId, terminal) => {
      const destination = terminal ?? config.coordinator;
      const args = coordinatorSendArgs({ ...config, coordinator: destination }, text, requestId);
      const result = timeoutMs ? orcaWithTimeout(timeoutMs, ...args) : orca(...args);
      return coordinatorSendReceipt(destination, result, args[args.indexOf("--retry-request") + 1]);
    },
    onAlert: notification => queueAlert(config, loadState(), "协调者尚未确认收到事项通知，且当前无法确认备用提醒已送达", undefined,
      { kind: "notification", identity: notification.id, instanceId: notification.instance_id }),
  });
}
function deliverCoordinatorNotification(config: Config, key: string, kind: string, body: string, source?: Record<string, unknown>, timeoutMs?: number) {
  try {
    const record = ensureNotification(runDir, { run: config.orca_run, key, kind, body, coordinator: config.coordinator, source });
    return notifyCoordinatorNotification(config, record.id, timeoutMs);
  } catch (error) { recordNotificationFault(key, error); return undefined; }
}
function recordNotificationFault(key: string, error: unknown) {
  const dir = resolve(runDir, "notification-faults"); mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `${sha(key)}.json`);
  if (!existsSync(path)) writeJson(path, { key, status: "fault", observed_at: new Date().toISOString(), error: String(error).slice(0, 500) });
}
function retireNotification(dir: string, id: string, reason: string) {
  try { return retireStoredNotification(dir, id, reason); }
  catch (error) { recordNotificationFault(id, error); return undefined; }
}
function sweepCoordinatorNotifications(config: Config, stage = loadState().stage) {
  try { retireInactiveRunNotifications(runDir, config.orca_run, stage); }
  catch (error) { recordNotificationFault("source-retirement", error); }
  const inbox = new Map(listInbox(runDir).map(entry => [entry.id, entry]));
  const actionableInbox = new Set(inboxToTell(runDir).map(entry => entry.id));
  const rawInbox = new Set(inboxNoticeOutstanding(runDir).map(entry => entry.id));
  for (const notification of listNotifications(runDir).filter(item => item.run_id === config.orca_run && item.status === "pending")) {
    if (notification.kind === "inbox") {
      const messageId = (notification.source as any)?.message_id ?? notification.key.slice("inbox:".length), entry = inbox.get(messageId);
      if (entry?.claimed_at && !entry.settled_by_runner) { acknowledgeNotification(runDir, { run: config.orca_run, id: notification.id,
        instance_id: notification.instance_id, coordinator: config.coordinator }); continue; }
      if (!entry || entry.resolved_at || entry.settled_by_runner || !rawInbox.has(messageId)) {
        retireNotification(runDir, notification.id, "inbox source is no longer actionable"); continue;
      }
      if (!actionableInbox.has(messageId)) continue; // temporary delivery grace
    }
    if (notification.key.startsWith("passed-") && stage !== "merge_approval") {
      retireNotification(runDir, notification.id, "CI approval wait ended"); continue;
    }
    try { notifyCoordinatorNotification(config, notification.id); }
    catch (error) { recordNotificationFault(notification.key, error); }
  }
}

// Advisory reads have a short bound and no retry sleep, so an unavailable native
// service does not pin the approval/hold loop inside the normal command retry policy.
function readSupplementDispatch(task: string, timeout = 5000) {
  const result = spawnSync(ade, ["orchestration", "dispatch-show", "--task", task, "--json"],
    { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error("cannot read supplemental Dispatch");
  const data = JSON.parse(result.stdout);
  if (!data.ok || !data.result?.dispatch) throw new Error("supplemental Dispatch snapshot is unavailable");
  return data.result.dispatch;
}

// Only the observation cache is time-based; incidents are identified by durable facts.
let conflictTasks: { key: string; at: number; value: TaskObservation } | undefined;
let conflictPr: { key: string; at: number; value: PullRequestObservation } | undefined;
let conflictDispatchAfter: string | undefined;
function observeStateConflicts(config: Config, state: State, suppliedPr?: PullRequestObservation, githubReadDeferred = false) {
  try {
    const hold = existsSync(coordinatorHoldFile) ? JSON.parse(readFileSync(coordinatorHoldFile, "utf8")) : undefined;
    const entered = (state.history ?? []).findLastIndex(entry => entry.to === state.stage && entry.from !== state.stage);
    const approvalGate = ["implementation_approval", "change_proposal", "change_approval"].includes(state.stage);
    const gate = JSON.stringify([state.stage, entered, state.change_request?.round, state.change_request?.revision ?? 1,
      approvalGate ? undefined : hold?.decision_id]);
    const gated = !!hold || approvalGate;
    const now = Date.now();
    if (gated && (!conflictTasks || conflictTasks.key !== gate || now - conflictTasks.at >= 30_000)) {
      let value: TaskObservation;
      try {
        const items = readContinuationTasks(runDir, config.orca_run, ade);
        if (items.some(item => !item?.id || item.run_id !== config.orca_run)) throw new Error("native Task identities differ from this Run");
        value = { ok: true, items };
      }
      catch (error) { value = { ok: false, error: String(error) }; console.error(JSON.stringify({ event: "state_conflict_read_failed", source: "tasks", error: String(error) })); }
      if (value.ok) {
        const deadline = Date.now() + 5000;
        const onError = (task: string, error: unknown) => console.error(JSON.stringify({ event: "state_conflict_read_failed", source: "supplement_dispatch", task, error: String(error) }));
        try {
          reconcileNativeSupplementCompletions(runDir, config.orca_run, value.items, task => {
            if (Date.now() >= deadline) throw new Error("supplement Dispatch observation deadline exceeded");
            conflictDispatchAfter = task;
            return readSupplementDispatch(task, Math.max(1, deadline - Date.now()));
          }, { afterTask: conflictDispatchAfter, onError });
        } catch (error) { onError("registration", error); }
      }
      conflictTasks = { key: gate, at: now, value };
    }
    const beforeMerge = !["merge", "complete", "cancelled"].includes(state.stage);
    const recorded = state.artifacts.pr;
    // A deferred read is unknown, including when a previous successful PR snapshot is cached.
    let pr: PullRequestObservation | undefined = githubReadDeferred ? { ok: false, error: "GitHub read backoff active" } : suppliedPr;
    if (!pr && beforeMerge && recorded) {
      const key = `${recorded.path}:${recorded.sha256}`;
      if (!conflictPr || conflictPr.key !== key || now - conflictPr.at >= 60_000) {
        let value: PullRequestObservation;
        try {
          const body = readFileSync(recorded.path);
          if (sha(body) !== recorded.sha256) throw new Error("registered PR artifact changed");
          const registered = JSON.parse(body.toString());
          if (!registered.url) throw new Error("registered PR has no URL");
          const result = Bun.spawnSync(["gh", "pr", "view", String(registered.url), "--json", "url,number,state,mergeCommit"],
            { cwd: config.worktree, stdout: "pipe", stderr: "pipe", timeout: 5000 });
          if (result.exitCode !== 0) throw new Error(result.stderr.toString() || "cannot read registered PR");
          const actual = JSON.parse(result.stdout.toString());
          if (actual.url !== registered.url || !["OPEN", "CLOSED", "MERGED"].includes(actual.state)) throw new Error("PR identity/state is unverifiable");
          value = { ok: true, url: actual.url, number: actual.number, state: actual.state, mergeCommit: actual.mergeCommit?.oid };
        } catch (error) { value = { ok: false, error: String(error) }; console.error(JSON.stringify({ event: "state_conflict_read_failed", source: "pr", error: String(error) })); }
        conflictPr = { key, at: now, value };
      }
      pr = conflictPr.value;
    }
    const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : {};
    const parallel = existsSync(parallelFile) ? JSON.parse(readFileSync(parallelFile, "utf8")) : {};
    const conflicts = observeWorkflowStateConflicts(runDir, { run: config.orca_run, stage: state.stage, gateInstance: gate,
      coordinator: config.coordinator, held: !!hold, beforeMerge,
      changeRound: state.change_request?.round, changeRevision: state.change_request ? state.change_request.revision ?? 1 : undefined },
      { ...(gated && conflictTasks?.key === gate ? { tasks: conflictTasks.value } : {}), ...(pr ? { pr } : {}),
        excludedTaskIds: [pending.task, pending.sent_back, ...Object.values(parallel.packages ?? {}).map((item: any) => item.task),
          ...loadSendBacks().filter(item => item.stage === state.stage).map(item => item.task)].filter(Boolean) });
    // A hold returns before the regular notification sweep; these matters must still reach the coordinator.
    for (const item of conflicts) if (item.status === "pending") notifyCoordinatorNotification(config, item.id);
  } catch (error) { console.error(JSON.stringify({ event: "state_conflict_observation_failed", error: String(error) })); }
}

function queueAlert(config: Config, state: State, reason: string, worker?: { task: string; requestId: string }, notice?: { kind: "inbox" | "wait" | "notification"; identity: string; instanceId?: string }) {
  const alertIdentity = notice?.kind === "notification" ? `notification:${notice.identity}:${notice.instanceId}`
    : `${state.stage}\0${reason}\0${JSON.stringify(worker ?? notice ?? {})}`;
  const name = `alert-${sha(alertIdentity).slice(0, 12)}`;
  const path = resolve(runDir, "mail", `${name}.json`), content = resolve(runDir, "mail", `${name}.txt`);
  if (!config.mail_to) {
    const dir = resolve(runDir, "alert-failures"); mkdirSync(dir, { recursive: true });
    const failurePath = resolve(dir, `${name}.json`);
    if (!existsSync(failurePath)) writeJson(failurePath, { run_id: state.run_id, stage: state.stage, reason,
      ...(worker ? { worker_task: worker.task, worker_request_id: worker.requestId } : {}),
      ...(notice ? { coordinator_notice: notice.kind, notice_identity: notice.identity, coordinator_notice_id: notice.instanceId } : {}),
      status: "unavailable_no_mail", observed_at: new Date().toISOString() });
    return;
  }
  if (existsSync(path)) return;
  const text = ["【工作流卡住了】需要有人处理", `需求：${state.request}`, `停在：${STAGE_LABELS[state.stage] ?? state.stage}`, `原因：${reason}`, "",
    "协调者可以查看状态、处理原因后让工作流继续；需要你决定的事会另外问你。"].join("\n") + "\n";
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(content, text, { mode: 0o600 });
  writeJson(path, { kind: "alert", run_id: state.run_id, stage: state.stage, to: config.mail_to, content_path: content,
    ...(worker ? { worker_task: worker.task, worker_request_id: worker.requestId } : {}),
    ...(notice ? { coordinator_notice: notice.kind, notice_identity: notice.identity, coordinator_notice_id: notice.instanceId } : {}),
    subject: { alert_sha256: sha(text) }, title: `【工作流卡住了】｜${requestSummary(state)}`, status: "pending_agent_send", created_at: new Date().toISOString(),
    // Held like other mail; dropped if the Run is running again or has moved on by then.
    send_after: worker || notice ? new Date().toISOString() : sendAfter(config), history_length: state.history?.length ?? 0 });
  console.log(JSON.stringify({ event: "agent_mail_pending", kind: "alert", path }));
  ensureMailWatch(runDir);
}

function queueClarificationMail(config: Config, state: State) {
  if (!config.mail_to || !asksUserByMail(state) || !state.pending_question) return;
  const question = state.pending_question;
  if (sha(readFileSync(question.path)) !== question.sha256) fail("clarification question changed before email queueing");
  const subject = { question_sha256: question.sha256, question_path: question.path, stage: "clarify" };
  const mail = resolve(runDir, "mail", `clarification-${sha(JSON.stringify(subject)).slice(0, 12)}.json`);
  const content = resolve(runDir, "mail", `clarification-${sha(JSON.stringify(subject)).slice(0, 12)}.txt`);
  if (!existsSync(content)) {
    const detail = JSON.parse(readFileSync(question.path, "utf8"));
    mkdirSync(dirname(content), { recursive: true });
    writeFileSync(content, ["【需要你回答】需求里有一处要你来定", `需求：${state.request}`, "", `问题：${detail.question}`, "选项：",
      ...(detail.options ?? []).map((item: any, i: number) => `  ${i + 1}. ${item.label}${item.impact ? `：${item.impact}` : ""}`), "",
      "直接回复这封邮件写明你选哪一项或补充要求，或在对话里告诉协调者都可以。收到回答后，工作流会按你的选择修改需求文档后继续。"].join("\n") + "\n");
  }
  if (!existsSync(mail)) writeJson(mail, { kind: "clarification", run_id: state.run_id, stage: "clarify",
    to: config.mail_to, content_path: content, subject, title: `【需要你回答】需求问题｜${requestSummary(state)}`, send_after: sendAfter(config), status: "pending_agent_send", created_at: new Date().toISOString() });
  console.log(JSON.stringify({ event: "agent_mail_pending", kind: "clarification", path: mail }));
  ensureMailWatch(runDir);
}


const config_worktree = (state: State) => state.repo_path ?? loadConfig().worktree;
// The Run's frozen copy of workflow.yaml; hand-built states in tests may not have one.
// The workflow table the Run follows: the published one (its latest rules), or the file it was started from.
// A development mode's settings beyond the stages it omits (workflow.yaml: documents, owners, approval, code_review),
// as frozen into the Run when it started. A Run started before they were frozen has none.
const modeSetting = (state: State, key: string): any => {
  const profile = (state as any).development_profile;
  if (key !== "documents" || !profile || "documents" in profile) return profile?.[key];
  // How heavy the Spec and Plan are changes no gate: a Run of that mode started before this was frozen follows the mode as published.
  try { return readWorkflow(workflowOf(state as any)).development_modes?.[(state as any).development_mode]?.documents; } catch { return undefined; }
};
// The Run's workflow, with the stages its mode gives to another agent moved there.
const runWorkflow = (state: State): any => {
  try {
    // A Run started before RD could be "auto" (or a hand-built state with no runner.json) has none recorded: Claude.
    let rdAgent: "claude" | "codex" | undefined;
    try { rdAgent = loadConfig().rd_agent; } catch { rdAgent = undefined; }
    const workflow: any = resolveRdAgent(readWorkflow(workflowOf(state as any)), rdAgent), owners = modeSetting(state, "owners");
    if (!owners || typeof owners !== "object" || !workflow.agents) return workflow;
    const agents = Object.fromEntries(Object.entries(workflow.agents).map(([role, agent]: [string, any]) => [role, { ...agent,
      stages: [...(agent.stages ?? []).filter((stage: string) => !(stage in owners)), ...Object.keys(owners).filter(stage => owners[stage] === role)] }]));
    return { ...workflow, agents };
  } catch { return {}; }
};

// The review this author stage feeds, when that review has used up its rounds and will be skipped.
function finalFix(state: State, stage: string) {
  const review = { spec: "spec_review", plan: "plan_review", docs_update: "docs_review" }[stage];
  if (!review) return undefined;
  const limit = reviewLimit(runWorkflow(state), loadConfig(), review);
  return limit && reviewRounds(state.history, review) >= limit ? review : undefined;
}

// The delivery report is written in the PR's task when one agent owns both steps and the report follows the PR
// directly: one dispatch instead of two. Otherwise (another agent, an older configuration) it stays its own step.
const reportComesWithPr = (workflow: any): boolean => {
  try { return workflow?.stages?.create_pr?.next === "report" && (workflow.stages.create_pr.carries ?? "report") === "report" && stageOwner(workflow, "create_pr").role === stageOwner(workflow, "report").role; } catch { return false; }
};
// A stage may declare (carries: <stage>) that its worker can hand in the following stage's work too, in the same
// task: the one session owns both, and nothing but stages this Run's mode omits or the runner's own steps lies
// between them. The carried hand-in is a second file; it is accepted by that stage's own rules when the Run gets
// there, and when it is missing or not accepted that stage is dispatched as usual.
// The fast mode's code review: both providers read the first round; what was repaired is then read by one of them.
const LATER_ROUNDS_ONE = "have one of the two reviewers (one that is available; the one that reported the finding when both are) review what the repair changed: the difference between the tree it last reviewed and the current tree, and what that affects. The other reviewer does not review again in this mode. " +
  "Repeat, with one reviewer, until a round has zero critical/high findings. In the report, the provider that reviewed the final code gives the final tree as its review_tree; a provider that only took part in the first round gives the tree it read then and adds \"rounds\": \"first\" to its entry";
const carriedHandIn = (stage: string) => resolve(runDir, "handoffs", `carried-${stage}.json`);
const carriedNextFile = resolve(runDir, "carried-next.json");
// What the carried stage's task said the round reaches, as it stood when that task was written. The first stage's
// own acceptance can change it (a repair's reach is read again then); work done to the old one is not this round's.
const carriedMarkFile = resolve(runDir, "carried-mark.json");
// Compared by what is to be checked again (no narrower reach is the whole round, however that came about), not by when it was read.
const reachMark = () => {
  let scope: any;
  try { scope = existsSync(scopeFile) && !existsSync(wholeRoundFile) ? JSON.parse(readFileSync(scopeFile, "utf8")) : undefined; } catch { scope = undefined; }
  const list = (value: unknown) => Array.isArray(value) ? [...value].map(String).sort() : [];
  return sha(Buffer.from(scope ? JSON.stringify({ acs: list(scope.acs), modules: list(scope.modules), files: list(scope.files), docs: !!scope.docs }) : "whole"));
};
function carriedStage(workflow: any, state: State, stage: string): { stage: string; through: string[] } | undefined {
  try {
    const target = workflow?.stages?.[stage]?.carries;
    if (typeof target !== "string" || !workflow.stages[target] || target === "report") return undefined;
    const omitted = new Set(activeDevelopmentProfile(workflow, state as any).omit_stages);
    if (omitted.has(target) || stageOwner(workflow, stage).role !== stageOwner(workflow, target).role) return undefined;
    const through: string[] = [];
    let at = workflow.stages[stage].next;
    for (let step = 0; step < 6 && typeof at === "string"; step++) {
      if (at === target) return { stage: target, through };
      const between = workflow.stages[at];
      if (!omitted.has(at) && between?.type !== "linked_issue") return undefined;
      through.push(at);
      at = between?.next ?? between?.on?.pass ?? between?.on?.done;
    }
  } catch { /* an old workflow without owners: nothing is carried */ }
  return undefined;
}
// Remembered when the first stage is accepted: whose task wrote the carried hand-in, and which stages may pass before it is used.
function noteCarriedHandIn(config: Config, pending: Pending) {
  rmSync(carriedNextFile, { force: true });
  const state = loadState(), carried = carriedStage(runWorkflow(state), state, pending.stage);
  if (!carried || !existsSync(carriedHandIn(carried.stage)) || ![carried.stage, ...carried.through].includes(state.stage)) return;
  let marked: any;
  try { marked = JSON.parse(readFileSync(carriedMarkFile, "utf8")); } catch { marked = undefined; }
  if (marked?.stage !== carried.stage || marked.task_stage !== pending.stage || marked.reach !== reachMark()) {
    rmSync(carriedHandIn(carried.stage), { force: true });
    console.log(JSON.stringify({ event: "carried_hand_in_not_used", stage: carried.stage, from: pending.stage, reason: "what this round reaches changed after the task was written" }));
    return;
  }
  writeJson(carriedNextFile, { stage: carried.stage, from: pending.stage, through: carried.through, after_history: (state.history ?? []).length,
    task: pending.task, terminal: pending.terminal, dispatch_receipt: pending.dispatch_receipt, model: pending.model, agent: (pending as any).agent, sent_at: pending.sent_at,
    contract: marked.contract ?? {} });
}
// The Run has reached a stage whose work came with the previous hand-in: accept it by this stage's own rules.
function acceptCarriedHandIn(config: Config, state: State): boolean {
  if (!existsSync(carriedNextFile)) return false;
  let carried: any;
  try { carried = JSON.parse(readFileSync(carriedNextFile, "utf8")); } catch { carried = undefined; }
  rmSync(carriedNextFile, { force: true });   // used once, whatever comes of it
  const handoff = carried && carriedHandIn(carried.stage);
  const since = (state.history ?? []).slice(Number(carried?.after_history ?? Infinity));
  if (!carried || carried.stage !== state.stage || !existsSync(handoff) || since.some(entry => !carried.through.includes(entry.from))) { if (handoff) rmSync(handoff, { force: true }); return false; }
  const notUsed = (reason: string) => { rmSync(handoff, { force: true }); rmSync(pendingFile, { force: true });
    console.log(JSON.stringify({ event: "carried_hand_in_not_used", stage: carried.stage, from: carried.from, reason: reason.slice(0, 300) })); return false; };
  if (openQuestions(runDir, carried.task).length || heldQuestions(runDir, carried.task).length) return notUsed("a question from that task waits for an answer");
  const pending = { ...carried.contract, stage: carried.stage, handoff, task: carried.task, terminal: carried.terminal, dispatch_receipt: carried.dispatch_receipt, model: carried.model,
    agent: carried.agent, sent_at: carried.sent_at, phase: "dispatched", carried_from: carried.from } as unknown as Pending;
  try {
    if (!acceptHandoff(config, pending)) return notUsed("the task that wrote it is not settled");
  } catch (error) {
    // The stage was already settled when this failed: it is not dispatched again from a stage the Run has left.
    if (loadState().stage === carried.stage) return notUsed((error as Error).message);
    console.log(JSON.stringify({ event: "accepted_with_previous", stage: carried.stage, with: carried.from, next: loadState().stage, error: (error as Error).message.slice(0, 300) }));
    return true;
  }
  console.log(JSON.stringify({ event: "accepted_with_previous", stage: carried.stage, with: carried.from, next: loadState().stage }));
  return true;
}
// The delivery report's figures, skipped steps, rework and links, as the runner already holds them: written out for
// the report's author to copy, so that a session which took no part in the earlier stages does not read every
// artifact again to count them. What only a reader can write (the summary, what changed, the risks) stays the author's.
const reportFactsFile = resolve(runDir, "delivery", "report-facts.md");
// RD's agent as configured (auto's choice, a provider written in the workflow file, or --worker-agent) and as the RD
// session actually ran (a quota fallback can differ), so the report never names one while the other did the work.
function rdAgentFact(state: State, workflow: any): string {
  let config: Config | undefined, written: unknown, configured: string | undefined;
  try { config = loadConfig(); } catch { config = undefined; }
  try { written = readWorkflow(workflowOf(state as any)).agents?.RD?.provider; } catch { written = undefined; }
  try { configured = config?.worker_agent ?? stageOwner(workflow, "implement").provider; } catch { configured = undefined; }
  const why = config?.worker_agent ? `本 Run 用 --worker-agent 指定所有阶段用 ${config.worker_agent}`
    : written === "auto" ? `auto 首选 ${config?.rd_agent ?? "claude"}，来源：${config?.rd_agent_source ?? "未记录（按默认 Claude）"}` : `工作流配置写死 ${written ?? "未知"}`;
  const used = loadAuthors().RD?.agent;
  return `- RD 执行程序：按配置为 ${configured ?? "未知"}（${why}）；实际 RD 会话：${used ?? "未记录"}${used && configured && used !== configured ? "（额度不足时回退）" : ""}`;
}
function writeReportFacts(state: State): string {
  const workflow = runWorkflow(state), omitted = new Set(activeDevelopmentProfile(workflow, state as any).omit_stages);
  const artifact = (name: string) => { try { const entry = state.artifacts[name]; return entry && existsSync(entry.path) ? JSON.parse(readFileSync(entry.path, "utf8")) : undefined; } catch { return undefined; } };
  const lastOutcome = (stage: string) => [...(state.history ?? [])].reverse().find(entry => entry.from === stage)?.outcome;
  const lines: string[] = ["# 交付报告的事实清单（运行器生成，照抄进报告对应的小节，不要改数字）", ""];
  const mode = (state as any).development_mode;
  lines.push("## 验证结果", "", `- 研发模式：${mode ? `${mode}（${workflow.development_modes?.[mode]?.label ?? mode}），来源：${(state as any).development_mode_selection?.source ?? "未记录"}` : "未记录（按全流程）"}`);
  lines.push(rdAgentFact(state, workflow));
  const unit = artifact("unit_results");
  if (unit && Array.isArray(unit.checks)) {
    const fresh = unit.checks.filter((check: any) => check.status === "fresh"), carried = unit.checks.filter((check: any) => check.status === "carried");
    const failed = unit.checks.reduce((sum: number, check: any) => sum + (Number(check.failed_tests) || 0), 0);
    lines.push(`- 研发测试：本次实际执行的检查 ${fresh.length} 项、沿用旧结果的检查 ${carried.length} 项；本次执行的测试共 ${Number(unit.tests_run) || 0} 条，失败 ${failed} 条。`);
  } else lines.push("- 研发测试：没有可读的测试结果记录，按实际情况写。");
  const stageLine = (stage: string, label: string) => lines.push(`- ${label}：${omitted.has(stage) ? "本模式不执行" : lastOutcome(stage) === undefined ? "未执行" : `最近一次结果为 ${lastOutcome(stage)}`}`);
  stageLine("e2e_verify", "真实环境测试");
  const review = artifact("code_review");
  if (omitted.has("code_review")) lines.push("- 代码审查：本模式不执行");
  else if (review) {
    const rounds = (state.history ?? []).filter(entry => entry.from === "code_review").length;
    const done = (review.reviews ?? []).filter((item: any) => item.source).map((item: any) => item.rounds === "first" ? `${item.source}（只参与了第一轮，修复后的最终代码没有读）` : item.source), absent = (review.unavailable ?? []).map((item: any) => `${item.source}（${item.reason}）`);
    let kept: any[] | undefined;
    try { kept = existsSync(openFindingsFile) ? JSON.parse(readFileSync(openFindingsFile, "utf8")) : undefined; } catch { kept = undefined; }
    const open = (Array.isArray(kept) ? kept : review.findings ?? []).reduce((count: Record<string, number>, finding: any) => ({ ...count, [finding.severity]: (count[finding.severity] ?? 0) + 1 }), {});
    lines.push(`- 代码审查：共交稿 ${rounds} 次；完成审查的模型：${done.join("、") || "无"}${absent.length ? `；未能审查的：${absent.join("、")}` : ""}；最终致命和严重问题 ${Number(review.blocking_count) || 0} 个；列出未修的问题：${Object.entries(open).map(([severity, count]) => `${severity} ${count} 个`).join("、") || "无"}。`);
  } else lines.push("- 代码审查：没有可读的审查记录，按实际情况写。");
  for (const carried of loadCarriedCodeReviews()) lines.push(`- 沿用的代码审查：代码与此前通过审查的版本完全一致（${carried.tree.slice(0, 12)}），没有再审。`);
  stageLine("docs_review", "文档审查");
  lines.push("", "## 跳过或沿用的步骤", "");
  const skips = listSkipResults(runDir);
  if (!skips.length) lines.push("无（所选模式本身省略的阶段不算）。");
  for (const item of skips) lines.push(`- 步骤 ${item.stage}，状态 ${item.status}，授权来源 ${skipAuthorizationSource(item.authorization).source_id}，缺口：${item.gap}${item.prior_evidence?.sha256 ? `，旧证据版本 ${item.prior_evidence.sha256}` : ""}。不能写成已通过。`);
  const resultDir = resolve(runDir, "decision-results");
  const results = existsSync(resultDir) ? readdirSync(resultDir).filter(name => name.endsWith(".json")).map(name =>
    JSON.parse(readFileSync(resolve(resultDir, name), "utf8"))).sort((a, b) => b.at.localeCompare(a.at)) : [];
  for (const decision of allCoordinatorDecisions(runDir).filter(item => item.action === "override" && item.status === "applied")) {
    const result = results.find(item => item.result?.source === decision.decision_id)?.result;
    const usage = !result ? "已登记，尚未采用" : result.unavailable ? "不可执行，未采用" : "已采用";
    lines.push(`- 协调者判断 ${decision.decision_id}（${usage}）：${decision.override?.stage}/${decision.override?.point} → ${decision.override?.answer}；依据：${decision.reason}；核对范围：${decision.verification_scope.join("；")}${result?.unavailable ? `；未采用原因：${result.reason}` : ""}。这是流程判断，不是测试执行。`);
  }
  const reworks = (state.history ?? []).filter(entry => entry.details?.trigger);
  lines.push("", "## 返工经过（用大白话转述给用户，条数和原因以此为准）", "");
  if (!reworks.length) lines.push("无。");
  for (const entry of reworks) lines.push(`- ${(entry as any).at ?? ""} 在 ${entry.from} 因 ${entry.details!.trigger} 回到 ${entry.to}${entry.details!.reason ? `：${String(entry.details!.reason).slice(0, 400)}` : ""}`);
  const let_through = acceptedChanges();
  if (let_through.length) {
    lines.push("", "## 审查后未做完整检查就放行的改动（每个文件都要在报告里写出来）", "");
    for (const change of let_through) lines.push(`- ${change.stage}：${change.paths.join("、")}；判断为 ${change.decision}；理由：${change.reason}`);
  }
  const pr = artifact("pr"), issue = artifact("issue");
  // While the PR is still to be created or pushed to again, the commit on record is the previous round's.
  lines.push("", "## 链接", "", `- PR：${pr?.url && state.stage !== "create_pr" ? `${pr.url}（提交 ${String(pr.head_commit ?? "").slice(0, 8)}）` : `${pr?.url ? `${pr.url}，` : ""}建好或更新 PR 后填它的完整网址和这次推送后的短提交号`}`,
    `- Issue：${issue?.url ?? (issue?.issues_disabled ? "仓库关闭了 Issues，没有关联 Issue" : "没有记录")}`, "");
  mkdirSync(dirname(reportFactsFile), { recursive: true });
  writeFileSync(reportFactsFile, lines.join("\n"));
  return reportFactsFile;
}
// The agent's own skill directory (where install.sh puts it) comes first; a shared skill directory and the skill's former name, code-review-double, are still accepted.
function reviewSkillPath(agent: string): string {
  const own = agent === "codex" ? (process.env.CODEX_HOME || resolve(homedir(), ".codex")) : (process.env.CLAUDE_CONFIG_DIR || resolve(homedir(), ".claude"));
  const candidates = ["cross-model-review", "code-review-double"].flatMap(name => [resolve(own, "skills", name, "SKILL.md"), resolve(homedir(), ".shared-agent-skills", agent, name, "SKILL.md")]);
  return candidates.find(path => existsSync(path)) ?? candidates[0];
}
function stageTask(stage: string, state: State, handoff: string, agent: string, alone = false): string {
  const carried = alone ? undefined : carriedStage(runWorkflow(state), state, stage);
  let carriedText = "";
  if (carried) try {
    carriedText = `This session also does the step that follows, ${carried.stage}; only the runner's own bookkeeping lies between the two. When this stage is finished with nothing left to ask the user, do that step in this same task as well and write its hand-in to ${carriedHandIn(carried.stage)}: a second JSON file beside this task's own hand-in, in the form that step's task gives. If this stage ends any other way, or that step cannot be done properly now, leave the second file out; the step is then dispatched on its own. Its inputs include what this stage produces. That step's task, as it would be dispatched:\n<<<\n${stageTask(carried.stage, state, carriedHandIn(carried.stage), agent, true)}\n>>>`;
  } catch { /* that step cannot be described yet: it is dispatched on its own */ }
  const reviewSkill = reviewSkillPath(agent);
  if (stage === "code_review" && !existsSync(reviewSkill)) fail(`cross-model-review skill missing: ${reviewSkill}`);
  const paths = Object.fromEntries(Object.entries(state.artifacts).filter(([key]) => !reviewStages.includes(stage) || key !== (outputs[stage] ?? [])[0]).map(([key, entry]) => [key, entry.path]));
  const activeSkips = listSkipResults(runDir).filter(item => {
    const last = [...(state.history ?? [])].reverse().find(entry => entry.from === item.stage);
    return last?.outcome === "skipped" && last.details?.skip_proposal === item.authorization.proposal_id;
  });
  const withReport = stage === "create_pr" && reportComesWithPr(runWorkflow(state)), writesReport = stage === "report" || withReport;
  const outputList = [...(outputs[stage] ?? []), ...(withReport ? ["delivery"] : [])];
  const profile = activeDevelopmentProfile(runWorkflow(state), state as any);
  const downstreamWork = ["code fix and affected module tests owned by R&D",
    !profile.omit_stages.includes("code_review") && "independent Codex+Claude review",
    !profile.omit_stages.includes("e2e_verify") && "real end-to-end verification",
    !profile.omit_stages.includes("docs_update") && "update of the project functional spec docs/functional-spec.html and design doc docs/design.html",
    !profile.omit_stages.includes("docs_review") && "independent docs review", "CHANGELOG", "PR"].filter(Boolean).join(", ");
  const review = stage !== "code_review" && stage.endsWith("_review");
  const template = (name: string) => resolve(skillDir, "templates", name);
  // The mode's own setting for how heavy this requirement's Spec and Plan are (the project's documents are not affected).
  const documents = modeSetting(state, "documents"), lightDocuments = documents === "light", noteDocuments = documents === "note";
  const checker = resolve(import.meta.dir, "check-project-docs.ts");
  return [
    `Workflow Run ${state.run_id}. Stage: ${stage}. One-line user request: ${state.request}`,
    `Git worktree: ${state.repo_path ?? "unknown"}. Read the nearest AGENTS.md/CLAUDE.md. The accepted artifacts so far: ${JSON.stringify(paths)}. Read the ones this stage's work rests on; one you already read in this session need not be read again unless it changed since or you no longer have it in mind.`,
    profile.omit_stages.length ? `The user selected this Run's development mode. Omitted stages: ${JSON.stringify(profile.omit_stages)}. Do not restore them, request their absent reports or count them as passed. Every retained stage keeps its full responsibilities and hand-in requirements, including R&D unit tests and self-testing.` : "",
    BOUNDED_COMMANDS,
    filePlaces(state.repo_path),
    ["e2e_verify", "code_review"].includes(stage) ? "Complete the test/review, repair and verification loop within this same Task, then make one final handoff. Do not run a full suite after each repair. During QA fixes use the smallest necessary diagnostic reproduction and affected checks; during CR fixes use only a minimal reproduction needed to confirm a finding and defer regression checks until reviews are clean. Batch final verification after QA repairs or CR repair reviews are complete, and run a full suite only when the impact or uncertainty actually requires it. Carry valid results with unchanged inputs instead of rerunning them, and never hide failed or unverified checks behind a targeted pass." : "",
    REPOSITORY_GATES,
    ["plan", "implement", "review_fix", "test_fix", "code_review", "e2e_verify", "docs_update", "docs_review"].includes(stage) ? EFFICIENT_VERIFICATION : "",
    ["implement", "review_fix", "test_fix", "code_review", "e2e_verify", "merge"].includes(stage) ? WORKER_TEST_EVIDENCE(state, stage) : "",
    activeSkips.length ? `These steps were skipped by the recorded authority: ${JSON.stringify(activeSkips.map(item => ({ stage: item.stage, gap: item.gap,
      source: skipAuthorizationSource(item.authorization).source_id, authority: item.authorization.coordinator_source ? "coordinator" : "user" })))}. Their outputs are absent, not passed. Use available evidence and name any remaining uncertainty.` : "",
    approvedChanges(state).length && ["spec", "plan", "implement"].includes(stage) ? `After implementation had started, the requirement was changed, in these exact words: ${JSON.stringify(approvedChanges(state).map(change => change.text))}. The user approved the change and the Spec and Plan already include it. ` +
      ({ spec: "Keep the changed REQ and AC items as the user approved them; revise only what the review asks for.",
         plan: "Keep the Plan to the tasks this change needs on top of the code already on this branch; do not redo finished work.",
         implement: "The branch already holds the earlier implementation; change it to meet the revised Spec and Plan instead of starting over." } as Record<string, string>)[stage] : "",
    supplementTaskContext(runDir, stage),
    stage === "change_proposal" ? changeProposalTask(state, template("change-proposal.md")) : "",
    stage === "merge" ? `The approved PR conflicts with the latest remote main. A merge of main (${mergeSyncInfo()?.main}) into this branch was started and stopped on conflicts in ${JSON.stringify(mergeSyncInfo()?.files ?? [])}. ` +
      "Resolve them keeping both the approved change and main's updates, and change nothing else. Commit the merge with git commit --no-edit; do not push (you test the affected resolution and supply unit_results; the runner checks evidence and pushes). Hand in with outcome done and your test artifact." : "",
    ["implement", "test_fix"].includes(stage) && mainConflict() ? (mainConflict()!.committed
      ? `Before the tests, merging the latest remote main (${mainConflict()!.main}) clashed with work already committed on this branch in ${JSON.stringify(mainConflict()!.files)}. ` +
        "Merge it yourself: first commit your uncommitted change (git add -A && git commit -m \"wip before merging main\"; git refuses to merge over uncommitted edits to the same files), then git merge " + mainConflict()!.main +
        ", resolve the conflicts keeping both sides and commit the merge. Then hand in as usual."
      : `Before the tests, the latest remote main was merged into this branch and your change clashed with it: ${JSON.stringify(mainConflict())}. ` +
        "Resolve those files keeping both your change and main's updates; do not redo the feature. Where both sides edited a text file it carries conflict markers. Other conflicts have no markers; git's notes say which version was left: " +
        "a file you deleted but main changed is back with main's content (delete it again if your change still needs that), a binary file holds your version, a file moved aside to path~<id> is yours where main put something else at that path. " +
        "Compare with main's version (git show <main>:<path>) and choose by hand. " +
        "Your change as it was before the sync is kept in commit \"change\" for reference (git show <change>). Then hand in as usual.") : "",
    state.clarifications?.length ? `The user has answered earlier questions for this Run: ${JSON.stringify(state.clarifications)}. Apply the latest answer before writing or revising the artifact.` : "",
    state.history?.at(-1)?.outcome === "sent_back" && state.history.at(-1)?.to === stage && state.history.at(-1)?.details?.reason
      ? `The coordinator sent this stage back for a concrete check: ${state.history.at(-1)!.details!.reason}. Check that scenario explicitly and include its result in your evidence.` : "",
    stage === "code_review" && !activeDevelopmentProfile(runWorkflow(state), state as any).omit_stages.includes("e2e_verify") ? CR_FIXES_ON_REAL_ENVIRONMENT : "",
    stage === "code_review" && existsSync(carriedReviewsFile) ? `Before the Run was sent back, earlier reviews of this change reported findings in ${readFileSync(carriedReviewsFile, "utf8").trim()}. Check each of them again on the current code; drop one only if the code now resolves it.` : "",
    loadSendBacks().some(item => item.stage === stage && item.entered === (state.history?.length ?? 0)) ? `The previous hand-in for this stage was not accepted: ${JSON.stringify(loadSendBacks().filter(item => item.stage === stage && item.entered === (state.history?.length ?? 0)).map(item => item.reason))}. ` +
      "Keep the work already done and fix what the latest reason names (often only the handoff file or an artifact), then hand in again." : "",
    loadLateAnswers().some(item => item.stage === stage && !item.package) ? `User questions and answers carried from an earlier worker: ${JSON.stringify(loadLateAnswers().filter(item => item.stage === stage && !item.package))}. Continue from the existing work, check and fulfill these answers, and preserve parts already completed correctly.` : "",
    loadLateAnswers().some(item => item.stage === stage && item.package) ? `User questions and answers carried from work package workers: ${JSON.stringify(loadLateAnswers().filter(item => item.stage === stage && item.package))}. Check that these answers are fulfilled while integrating; fix omissions without repeating completed actions.` : "",
    review ? `Independent read-only reviewer: inspect evidence and report concrete findings. Write your report to ${resolve(runDir, "reviews", `${stage}-${Date.now()}.md`)} (outside the repository) and submit that path; do not create, edit or delete any file inside the Git worktree.` : "Do only this stage. Follow the accepted Spec and Plan. Preserve unrelated changes." +
      (state.artifacts.approval && stage !== "change_proposal" ? " Do not edit the accepted Spec or Plan files: if they are wrong, unclear or incomplete, tell the coordinator with orchestration ask and wait for the answer." : ""),
    // A review after a revision reads what the revision changed, not the whole document a second time.
    review && reviewRounds(state.history, stage) > 0 ? "The author revised the document after your previous review. Check that each finding of that review is resolved and review what the revision changed and what it affects; " +
      "the rest was reviewed in the previous round and is not reviewed again. If you did not do the previous review, review the whole document." : "",
    ["spec", "plan", "change_proposal", "spec_review", "plan_review", "implement", "review_fix", "test_fix", "code_review", "e2e_verify"].includes(stage) ? `Read and apply ${template("testing.md")} when choosing, writing or reviewing acceptance criteria and tests: user outcomes and reachable risks, sufficient evidence at the cheapest suitable level, and outcome-based LLM evaluation. Keep accepted requirements and project gates; report conflicts rather than silently changing them.` : "",
    stage === "spec" ? `Investigate before writing, in three passes (the method of gstack's /spec skill, given here in full: do not read that skill). Why: who is affected, what happens now (verified in the code or by running it, not assumed), what should happen instead, why now, and how anyone will know it is done (an observable, measurable outcome). Scope: what is explicitly out of scope, which existing files, tables, services and endpoints this touches, any ordering constraint, the smallest version that delivers the value, and how it fails and is rolled back. Technical: read the relevant code first and cite path:line for what you rely on; then settle, where they apply, the data model, API and backward compatibility, background processing, UI, infrastructure and how each layer is tested. Think in failure modes (input empty, null, enormous, duplicated, from the wrong role, sent twice) and give exact counts and measurable targets rather than "several" or "faster". What the code can answer is answered from the code, not asked. This task is one iteration Spec: do not create an Issue, dispatch implementation, request routine draft approval or write code. The document itself follows the sections and REQ/AC numbering of ${template(lightDocuments ? "requirements-light.md" : "requirements.md")}, because later stages trace every requirement and acceptance criterion by those IDs.${noteDocuments ? ` This Run is in the fast mode, to fix a bug or an urgent problem: instead of that form, write the short problem note ${template("requirements-note.md")} (with the same REQ/AC numbering). Keep it to about fifteen lines in all: one line for each thing the form asks, no list of every case and no code copied in; what does not fit belongs in the tests you write. Reproduce the problem first, or establish from the logs and the code why it happens; read the code you will change and find the callers, interface contracts and shared configuration the fix affects. You fix it yourself in this same session afterwards.` : ""}${lightDocuments ? " This Run is in the light mode, for a small requirement: the Spec is one page. The investigation is not lighter: read the code you will change before writing, and find the callers, interface contracts and shared configuration the change affects; they go into the Spec. If it turns out to reach more than a small requirement does, say so in the hand-in summary." : ""} Place the Spec under the repository's docs/iterations/ directory when project instructions allow. If a prior review flagged ambiguity, investigate it yourself; ask the user only if project evidence cannot resolve a product-changing choice.` : "",
    ["plan", "plan_review", "code_review"].includes(stage) ? `Read and apply only the “运行规模与方案依据” guidance in ${template("plan.md")} when scale affects the design. In code_review, pass that guidance and the Plan's scale evidence or explicit assumptions to each independent reviewer running this round.` : "",
    stage === "plan" ? "If a prior review flagged ambiguity, investigate it yourself; ask the user only if project evidence cannot resolve a product-changing choice." : "",
    ["spec", "plan", "change_proposal"].includes(stage) ? ((lightDocuments || noteDocuments) && stage !== "change_proposal" ? "Do this investigation yourself; a small requirement or a fix is not split among sub-agents." : [RESEARCH_IN_PARALLEL(ownSubagents(state, stage, agent)), splitWorkGoesTo(state, stage, agent, "research")].filter(Boolean).join(" ")) : "",
    ["implement", "review_fix", "test_fix"].includes(stage) ? [DEVELOP_IN_PARALLEL(ownSubagents(state, stage, agent)), splitWorkGoesTo(state, stage, agent, "develop")].filter(Boolean).join(" ") : "",
    ["implement", "review_fix", "test_fix"].includes(stage) ? "Test from cheap to costly, as testing.md lays out: deterministic checks first (unit, component and integration tests, replays of recorded external responses), " +
      "then real dependencies in a controlled setting (a real database, browser, emulator, model or third-party sandbox) for what depends on their real behaviour (a model's regression samples kept as an evaluation script that reruns with one command), " +
      "the real environment last and for what the first two cannot show. Test a risk's full set of inputs at the cheapest level that proves it, unless the project's gates or a layered defence ask for more. " +
      (stage === "implement" ? "Where the approach stands or falls on how an outside system behaves (a model, a third-party API, hardware, a platform limit), probe it once for real early, before building out the details. " : "") : "",
    ["implement", "review_fix", "test_fix", "e2e_verify"].includes(stage) ? "Before handing in, go over the tests you added or changed as testing.md says: merge duplicates, drop states production cannot reach that guard nothing of safety or data, and replace fixed waits that prove nothing happened with a definite event or a controlled clock; name any you merged or dropped." : "",
    // The real-environment stage gives nothing away unless the workflow names someone for it: then the writing may go there.
    stage === "e2e_verify" && splitWorkGoesTo(state, stage, agent, "develop") ? `What you verify in the real environment you do yourself. The writing this stage calls for (a missing test, the fix of a defect you reproduced) may be given away. ${splitWorkGoesTo(state, stage, agent, "develop")} ${SUBAGENT_DUTY}` : "",
    stage === "plan" ? `Write an executable implementation and validation Plan under the same repository iteration directory as the Spec when project instructions allow. What was found out while writing the Spec stands: look into the code again only for what the Spec left open. Say how each task is verified in the task table; which commands to run is the developer's choice when the change is known, not the Plan's. Cover the selected downstream delivery with the fastest sufficient path: reproduce relevant bugs before fixing them, ${downstreamWork}. Include only stages enabled by this Run’s selected mode; do not reduce the responsibilities of retained stages. When the change has large modules that do not depend on each other and own disjoint files (for example a server part and a phone part), include the workflow-work-packages JSON block from the Plan template so several workers build them at once; do not cut a package that holds only a small change. For each package distinguish its own validation from the one integration owner's checks. Do not assign the same repository-wide suite to every package. How each package is split further is its worker's call, not the Plan's. Structure the Plan with ${template(noteDocuments ? "plan-note.md" : lightDocuments ? "plan-light.md" : "plan.md")}.${lightDocuments ? " This Run is in the light mode: the Plan is one task table, with no work packages." : ""}${noteDocuments ? " This Run is in the fast mode: the Plan is those few lines (the fix and the test that keeps the problem from coming back), with no work packages; keep it to about ten lines." : ""} Do not write code.` : "",
    stage === "plan_review" ? `Plan review checks only what later stages cannot catch, or catch only after code has been written: (1) every REQ and AC of the accepted Spec is covered by a task with a way to verify it; (2) no required work is missing: the downstream workflow stages (${downstreamWork}) and whatever the repository's instructions and comparable past changes show this kind of change also needs; (3) no design error in the chosen approach that would force rewriting code later, such as wrong data flow, interfaces, concurrency or compatibility; (4) when the Plan contains workflow-work-packages, file ownership does not overlap, dependencies are right and there is one integration owner. Do not send the Plan back over how tests are run, whether individual commands are exactly right, wording or formatting: writing the code and running the tests expose those; list them as low findings at most. This does not downgrade a testing strategy that cannot prove the intended outcome, rejects valid LLM paths, uses an ineffective grader, or duplicates costly checks without an independent risk. Grade those by their impact on acceptance. A stage-local note 'do not commit' applies only to the implementation worker; the workflow's create_pr stage still commits.` : "",
    ["spec_review", "plan_review", "docs_review"].includes(stage) ? `Write the review report with ${template("review.md")}.` : "",
    review ? "Grade every finding critical, high, medium or low. Send the work back only for critical, high or medium findings; when all findings are low, pass and list them for the author. Do not hold back a pass over wording, style or nice-to-have improvements that would not change the delivered quality." : "",
    finalFix(state, stage) ? `The ${finalFix(state, stage)} has reached its limit of review rounds. Fix the critical, high and medium findings of the latest review. After this revision the coordinator decides whether to request another review or ask the user to authorize skipping it.` : "",
    stage === "code_review" ? (surfaceOf(state) ? "Review this round's impact surface, described below, against the current Spec" : `Review the whole change the PR will hold: everything in the worktree that differs from ${(() => { try { return reviewBase(config_worktree(state)); } catch { return "the remote default branch"; } })()} (git diff that commit, committed and uncommitted changes and untracked files included)`) + `, by reading and following the cross-model-review skill at ${reviewSkill}: an independent Codex review and an independent Claude review, then merge their findings. ${agent === "codex" ? "Use the skill's Codex subagent as the Codex review; do not start a second Codex CLI review." : `The skill's one Codex command-line review is the Codex review; do not start a second one. Start the skill's Claude review with the Agent tool's model setting set to ${(() => { try { return stageModelName(runWorkflow(state), "code_review", "claude") ?? "opus"; } catch { return "opus"; } })()}: your own sub-agents run on a lighter model by default.`} When the code and its test inputs are unchanged, tell both reviewers to inspect existing test evidence without rerunning project tests. You are the shared R&D/CR owner: fix confirmed critical/high code findings yourself in this same Task, then ${modeSetting(state, "code_review")?.later_rounds === "one_reviewer" ? LATER_ROUNDS_ONE : "obtain fresh independent reviews of the final code. Repeat until one final round has zero critical/high findings"}; do not send ordinary findings to the coordinator merely for redispatch. Do not run full suites between repair review rounds, and have the reviewers run none. Use a minimal diagnostic reproduction only if needed to establish a finding; defer regression verification until the repair reviews are clean. Once the review is clean, run the checks the repairs affect, once, on the final code, and hand in their result; if one fails, repair it, have only that repair reviewed as above, then run the affected checks again. Record the Git tree before the first review with bun ${resolve(import.meta.dir, "workflowctl.ts")} tree-sha --run-dir ${runDir}; save both reviewers' raw outputs before changing code. If you fix critical/high findings inside this Task, record the new tree and inspect git diff <previous-reviewed-tree> <current-tree>. You decide which unchanged callers, contracts and shared state are affected; give both independent reviewers the same two trees, actual diff, chosen impact surface and prior raw findings. Do not reset the second round to all uncommitted changes just because nothing was committed. Advance the baseline after each completed round. The final report must describe the cumulative coverage from the first full review and each repair review, identify the final reviewed tree, and link every round's raw outputs. For a multi-round review, each completed provider's evidence file is a small JSON index of that provider's raw output paths and reviewed trees across the rounds; this cumulative evidence covers the final code tree. For a single round, the evidence file remains the raw output. Escalate only a genuine requirement, authorization or environment blocker. Reviewers themselves remain independent and read-only. If one provider cannot run (not logged in, no quota, timeout), record it as unavailable with the exact error and continue with the other; never present one review as both. If neither can run, still hand in the JSON with both unavailable and their errors: the runner reads the verdict from the JSON and has the review redone once a provider is back. Save each completed review's raw output to a file. The code_review artifact you hand in is this JSON file itself, not a Markdown report (keep any report as a separate file listed in the JSON's evidence): {"review_tree":"final tree from workflowctl tree-sha","blocking_count":N,"findings":[{"severity":"critical|high|medium|low","file":"...","line":N,"summary":"...","sources":["codex","claude"]}],"reviews":[{"source":"codex","status":"completed","review_tree":"same final tree","evidence":"/absolute/path"},{"source":"claude","status":"unavailable","reason":"exact error"}]}. blocking_count counts critical and high findings only; medium and low findings are listed for the author but do not block. ` +
      "CodeReview reviews code, tests, product build/dependency configuration and executable agent instructions only. Do not review human-facing documentation, its wording, layout, diagrams or presentation assets, wherever located. Documentation-only generators and assets are owned by the documentation stage; assess their role, not their suffix. The entire root docs/ directory is out of scope, including scripts, assets and agent instructions, regardless of their role. Outside root docs/, prompt templates and executable agent instructions remain code. Give both independent reviewers this same boundary, and exclude documentation findings from the code-review verdict; do not assign them back as required fixes. " +
      (profile.omit_stages.includes("docs_update") ? "This Run does not update project documents; report that fact without reviewing them." : "The documentation stage owns document correctness and presentation.") : "",
    stage === "code_review" && state.artifacts.change_proposal && !surfaceOf(state) ? `This Run took a requirement change (the approved change proposal: ${state.artifacts.change_proposal.path}; the current Spec says what holds now). ` +
      "Review the whole change against the current Spec, not only what was written for the requirement change: look in particular for code written before the change that relies on something " +
      "the change altered (when a step runs, what must finish first, what counts as done, what is now a hard dependency) and is wrong or fragile under the new requirement." : "",
    stage === "code_review" ? "A passing review with only medium/low findings is already complete. If you fix only those findings without expanding scope, run affected self-checks and finish; do not request another independent review. In the handoff top-level review_followup, provide {review_sha256: SHA256 of the exact worker code_review JSON you submit in this handoff, base_tree: its actual review_tree, scope_unchanged: true, fixes: [{finding: zero-based index in its findings, files: [every changed path for that fix]}], validation: affected checks and retained evidence}. Include every changed path since that review, keep original reviewer severities and the original reviewed tree; do not label the author's final repair as independently reviewed. A high/critical issue or expanded scope uses the ordinary review path. " + "Use the actual passing worker review JSON submitted as artifacts.code_review, before the nonblocking repairs; do not use an earlier controller-captured receipt or its SHA256." : "",
    "Resolve routine command quoting and disposable-output problems yourself with simpler commands and isolated temporary outputs. Do not turn a repairable command rejection into a user approval request; ask only for authority or information you actually lack.",
    "A new Git tree alone does not invalidate tests. You decide which inputs, dependencies and contracts affect each check and record carried evidence applicability. Keep tests_run at zero for carried-only evidence; do not run an unrelated suite merely to create fresh evidence. The runner records your assessment and never chooses tests from file suffixes or tree changes.",
    scopeTask(state, stage),
    stage === "review_fix" ? "Fix every critical and high finding of the latest code review. For its medium and low findings, judge each: fix the ones " +
      "that are simple and contained, and say in the hand-in summary which you left and why. Findings about documentation are the docs stage's; leave them." : "",
    stage === "test_fix" ? (profile.omit_stages.includes("e2e_verify") ? "Repair the product or verification gap named in the dispatch reason. Complete affected unit tests and self-testing in this retained R&D session; QA is omitted by the selected mode. Do not ask for an absent e2e_results artifact." : testLoopTask(state)) : "",
    // The review is told what the user asked to land, so it does not read that code as beyond the Spec.
    // Every review, not only the one after they landed: a later round must not read that code as beyond the Spec either.
    stage === "code_review" && landedChanges(state).length ? `${LANDED}: ${JSON.stringify(landedChanges(state))}. ${SUPERSEDES} Code for them is wanted: review it against the user's words, not as work beyond the Spec.` : "",
    stage === "e2e_verify" && loopItems(state).bugs.length ? `${REPORTED}: ${JSON.stringify(loopItems(state).bugs)}. Reproduce each the way the user met it and check it is fixed; one still there is a failure.` : "",
    stage === "e2e_verify" && loopItems(state).changes.length ? `These landed in this round: ${JSON.stringify(loopItems(state).changes)}. Check in the real environment that each works the way the user described; one that does not is a failure.` : "",
    // All of them, in every round: an acceptance criterion one of them changed is checked as the user's words say.
    stage === "e2e_verify" && landedChanges(state).length ? `${LANDED} (all of this Run's): ${JSON.stringify(landedChanges(state))}. ${SUPERSEDES}` : "",
    stage === "e2e_verify" && state.artifacts.test_acceptance ?
      `This old Run has a retired TR report at ${state.artifacts.test_acceptance.path}. Read every concrete gap in it, confirm whether each applies to the current code, and close applicable gaps through QA testing, repair and retest in this Task. ${state.artifacts.tr_recovery_results ? `Compare the owner's old recovery claims at ${state.artifacts.tr_recovery_results.path} with current independent evidence; a recovery report is not a QA pass. ` : ""}Record each outcome in e2e_results; the old report itself is historical evidence, not a current pass.` : "",
    stage === "docs_update" && landedSinceDocs(state).length ? `${LANDED}: ${JSON.stringify(landedSinceDocs(state))}. Record each as delivered: describe it in the functional spec and the design doc, and append it ` +
      "to the Spec's final-status note as a note added during implementation: what the user asked, that it was not in the Plan and was built in the user's words, the check that verified it, " +
      "and each requirement or acceptance criterion it changed (by its id, inside the sentence, never at the start of a line) and how it holds now. One these already record (an earlier pass of this stage) is not added again. " +
      "Leave the approved requirement and acceptance lines as they are." : "",
    writesReport && landedChanges(state).length ? `Name, under their own heading, the changes the user asked to land directly and how each was verified: ${JSON.stringify(landedChanges(state))}.` : "",
    stage === "test_fix" && findingsNote(openFindingsFile) ? `An earlier code review left medium or low findings that did not block (${openFindingsFile}): fix any that are simple and contained while you are in the code; they need not all be fixed.` : "",
    stage === "docs_update" ? "Update documentation against delivered behaviour. CodeReview suggestions about documentation are outside its scope, not mandatory repair instructions; do not create a code-review cycle to polish documents." : "",
    writesReport && findingsNote(openFindingsFile) ? `List the code review's medium and low findings that were not fixed (${openFindingsFile}) in the report, so the user sees them.` : "",
    writesReport && findingsNote(docFindingsFile) ? `Name, under their own heading, the behaviour recorded in the documents after implementation (${docFindingsFile}), for the user to see; nothing for them to decide.` : "",
    stage === "code_review" && loadConfig().container_sandbox_fallback ? `This container does not allow Codex's bubblewrap sandbox (no unprivileged user namespaces). ${agent === "codex" ? "Use the independent Codex subagent required by cross-model-review. If that reviewer must launch a Codex CLI process, it" : "The Codex command-line review the skill runs"} needs -c 'sandbox_mode="danger-full-access"'; do not launch an additional review process.` : "",
    stage === "e2e_verify" ? "Verify what each acceptance criterion asks, and no more: add no requirement it does not state (exact wording, one particular tool path, extra devices, environments or setup). " +
      "Where a result comes from a model, judge it on the facts and the outcome, not its wording, unless the criterion fixes the wording. " +
      "Of what the criteria ask, hold strictly to what a rule settles: consent before sending, paying or booking; no leak; true facts; data, recovery and other contracts; a condition the user stated (budget, deadline, quantity). " +
      "Judge the rest yourself by whether the user's need is met, the way the user would see the result, not by one expected answer, a path or a scenario's script. " +
      "One you cannot settle does not hold up the rest: set it aside and keep testing. Once everything else is tested, write all of them to one JSON file under the Run directory " +
      `([{"id", "criterion", "observed", "why_unsure", "evidence"}]) and run bun ${resolve(import.meta.dir, "workflow-pm-judge.ts")} --run-dir ${runDir} --items FILE, which answers in minutes with meets, not_met or unsure for each, judged as the PM. ` +
      "Count meets as passed; fix and retest not_met like any failure; ask the coordinator once, through orchestration ask, about the unsure ones together, saying for each whether the PM answered it (its answered field): what the PM left open is the user's call, what it did not answer the coordinator judges first. Items that turn up unsettled after a fix or a retest go the same way, together, once that retest is done. Name each such item, its judgment and the judgment file in e2e_results. " +
      "Start with a readiness check of a few minutes: each real-environment dependency the Plan names (a device, an account, a service, a network address, test data) works; report what does not at once and test the rest meanwhile. " +
      "Before asking for a person, use what can stand in for them (recorded or generated input, a test account, a simulated counterpart) where the criterion does not require the real person or input. A missing device, login or person does not hold up the rest: " +
      "ask the coordinator once, at the start, for everything only the user can do (a login, an authorization, handling the device) and whether it can be provided now, and keep verifying every criterion that does not need it while the answer is pending (wait for the answer in the background and resume the question by its ID; testing what does not depend on it is not carrying on with an assumed answer); " +
      "when the answer is that it cannot be provided now, finish those and hand in unavailable, listing each criterion left unverified and exactly what it needs, rather than keeping the Task waiting." : "",
    stage === "e2e_verify" ? `Verify real-environment acceptance: run scenarios that lack valid current evidence and carry earlier real-link results only when their inputs and environment still apply. Record command, observed result and failure; mocks cannot replace an explicitly required real link. Install a missing dependency you can, or use a test environment the project already has, before calling a planned check unavailable; do not build a new simulated environment to stand in for one a criterion requires. Write e2e_results with ${template("verification.md")}. ` +
      "For each criterion verified on a real device, keep one to three screenshots that show its result (before and after for a fixed bug) for the PR, placed and checked as that template's screenshot section says; other checks get no screenshots. " +
      "Fix product defects you reproduce in this same QA task when the accepted requirements make the intended behavior clear. A routine failure is an intermediate finding: repair and retest here, not a fail handoff to ask for another test_fix Task. Submit one final pass handoff after the loop; if the required environment cannot be made available, use unavailable with truthful evidence and gaps, never relabel an unfixed defect as unavailable. Reproduce a failure first at the cheapest level that shows it, as testing.md says, updating the existing check that covers it or adding one there, fix it, run those checks, then recheck in the real environment; record both the failure and the verified fix in e2e_results. If a genuine blocker prevents completing the fix, ask the coordinator through the native preamble and keep the Task open until the answer; do not submit an intermediate fail handoff or assume the answer. A code change will receive worker-produced affected test evidence and final code-review checks before acceptance. " +
      "Changes the user asked to land directly are checked against their words (where those differ from the Spec, the user's words win); bugs they reported are checked against their words too, unless that would contradict the Spec: then ask. " +
      (profile.omit_stages.includes("code_review") ? "Before handing in, read the accepted Spec and Plan and audit every applicable acceptance criterion against the R&D evidence and your checks. For each, identify the test level, meaningful assertion, actual outcome, command or reproduction steps, and tested code/dependency/environment version; mark fresh, valid carried, failed or unverified in e2e_results. Inspect affected callers, contracts and shared configuration even if their source files did not change. Check broader-suite failures; a targeted pass cannot erase them. A Mock pass cannot prove a required real link. Before calling a scenario untestable, try the dependencies and environments the project already has, then state exactly what remains unproved. Close missing tests and clear defects yourself in this QA task, rerunning the affected checks. Ask the coordinator only about what you cannot settle yourself (a requirement ambiguity, authorization, environment help or a check only the user can do); hand in once answered, and never report failed or unverified criteria as passed."
      : "Before handing in, go through the accepted Spec's acceptance criteria. Those whose verification calls for the real environment (a device, a running service, a page, a real link) are verified there: record the steps or command, the expected and the actual outcome, the evidence and the tested version, and mark each fresh, failed or unverified in e2e_results. For every other criterion write one line naming the R&D check in unit_results that covers it, with that check's own status; those tests are not audited again here, the code review that follows reads them. Check evidence status, version and applicability for every criterion. Look further (assertions, unchanged callers) where evidence failed, is missing or stale, the scenario does not prove the intended outcome, or the grader cannot distinguish incorrect behavior. A Mock pass cannot prove a required real link. Where the real environment is not available, state what you tried and exactly what remains unproved. Close missing tests and clear defects yourself in this QA task, rerunning the affected checks. Ask the coordinator only about what you cannot settle yourself (a requirement ambiguity, authorization, environment help or a check only the user can do); hand in once answered, and never report failed or unverified criteria as passed.") : "",
    stage === "docs_update" ? `Update the project's two docs and submit them: docs/functional-spec.html as functional_spec (what the product does, one row per feature marked shipped, in-progress or planned to match what is actually delivered) and docs/design.html as project_design (overall design plus one section per module; the overall design and every module each need an architecture diagram and a sequence diagram; when only a module changed, edit only that module's section). Start missing ones from ${template("project-functional-spec.html")} and ${template("project-design.html")}, and copy ${resolve(skillDir, "templates", "assets")} into docs/assets/ if it is missing. If the project still has docs/functional-spec.md or docs/technical-design.md, move their content into the HTML docs and delete them. Follow the editing rules at the top of each file and keep every section id. Run bun ${checker} docs/functional-spec.html docs/design.html and fix every error before handing off. Also update related docs and CHANGELOG. ` +
      `Copy the accepted iteration Spec and Plan into the repository unchanged if they are not there yet, and link them from CHANGELOG; never change the accepted text of ${state.artifacts.spec?.path ?? "the Spec"} or ${state.artifacts.plan?.path ?? "the Plan"}: a hand-in that changed it goes back to you. ` +
      `The Spec may only gain one section appended after its accepted text, headed "## 最终状态" (what was delivered, and behaviour recorded during implementation under "### 实现中补记"); it must not define REQ or AC items (no line starting with REQ-n or AC-n; refer to them inside sentences instead), and must not change what any requirement asks. ` +
      "Documents may change, code may not: source, tests, build and config files, and agent instructions (CLAUDE.md, AGENTS.md, SKILL.md, anything under .github/, .claude/ or .codex/) count as code, because they change how the project or its agents behave. " +
      "Changing any of them requires the responsible developer to supply affected test evidence and fresh code review, so leave them alone unless the delivered change truly needs it." : "",
    stage === "test_fix" && !profile.omit_stages.includes("e2e_verify") ? "The real-environment check failed (its evidence is in e2e_results), or the bugs above were reported. Fix the cause. Complete your own affected test/fix loop now; the next QA stage rechecks the failed or affected real-environment scenarios and carries valid untouched results. " +
      "Hand in substantive_logic_change when you changed code (source, tests, build or config files, agent instructions such as CLAUDE.md), other_change when you changed only the test environment, test data or notes. " +
      "Hand in unit_results for your own verification, and update the implementation notes if they no longer match." : "",
    stage === "docs_review" && state.artifacts.spec && specWithStatus(runDir, state.artifacts.spec) ? `The Spec has a section appended after its accepted text (the accepted text is kept at ${resolve(runDir, "accepted", `spec-${state.artifacts.spec.sha256.slice(0, 16)}${extname(state.artifacts.spec.path)}`)}): ` +
      "check that it only records what was delivered and changes no requirement or acceptance criterion (nothing dropped, loosened, added or meaning something else), " +
      (landedChanges(state).length ? `except where one of the changes the user asked to land directly changed it (${JSON.stringify(landedChanges(state))}): such a change is recorded there in the user's words, which win over the accepted line. ` +
        "A change to a requirement that none of them accounts for is a finding to remove. " : "one that does is a finding to remove. ") : "",
    stage === "docs_review" ? "The accepted Spec's requirement and acceptance lines are what the user approved and are not under review here: behaviour added during implementation is recorded " +
      "in the documents and in a note appended to the Spec, which is enough; do not send the work back to have the approved lines changed. Judge whether the documents describe the delivered behaviour correctly. " : "",
    stage === "docs_review" ? "You own document acceptance and the decision to request revisions. Run the structure check when useful and interpret its result against the document requirements. Check that feature statuses match the delivered code, that changed modules have current diagrams, and when old Markdown docs were migrated, that nothing was lost." : "",
    writesReport ? `${withReport ? 'Once the PR exists, write the delivery report too, in this same task, and list it in this hand-in as the artifact "delivery" beside "pr": use' : "Write the delivery report with"} ${template("delivery-report.md")}. It is emailed to the user as plain text: use full URLs (GitHub PR and Issue) and never local file paths or Markdown link syntax.` : "",
    writesReport && !alone ? `The runner has written out what it already holds for this report in ${writeReportFacts(state)}: the mode, the counts of checks run and carried, each check's latest result, the skipped or carried steps, every rework and the links. Copy those into the report's matching sections as they stand (put the rework into plain words); do not go through the artifacts again to count or collect them. What is left for you to write is the summary for the user, what changed, the modules and what they affect, and the risks and what was not verified.` : "",
    writesReport && listSkipResults(runDir).length ? `List every skipped or carried step in the report, including its step ID, status, user authorization source ID, and exact evidence gap. The audit records are ${JSON.stringify(listSkipResults(runDir).map(item => ({ stage: item.stage, status: item.status,
      source_id: skipAuthorizationSource(item.authorization).source_id, gap: item.gap, prior_evidence_sha256: item.prior_evidence?.sha256 })))}. Do not call any of them passed.` : "",
    // Every rework of this Run (a failed check, a bug, code changed after it was checked): what started it, where, and why.
    writesReport && loadCarriedCodeReviews().length ? `These code reviews were not run again because the code was exactly the version an earlier review had passed; say so in the report, naming the review each relied on: ${JSON.stringify(loadCarriedCodeReviews())}.` : "",
    writesReport && (state.history ?? []).some(entry => entry.details?.trigger) ? `During this Run the work went back and was checked again; name each of these for the user in plain words, with where and why: ` +
      JSON.stringify((state.history ?? []).filter(entry => entry.details?.trigger).map(entry => ({ at: (entry as any).at, stage: entry.from, trigger: entry.details!.trigger, to: entry.to, ...(entry.details!.reason ? { reason: entry.details!.reason } : {}) }))) : "",
    writesReport && acceptedChanges().length ? `After the last full code review some code changed and was let through without another full review, on the recorded assessment (an author closure is not another independent review) ` +
      `("nonblocking_fixes_closed": medium/low fixes closed by the author with affected validation, not independently reviewed again; "ignore": neither retested nor reviewed; "review_changes": unit tests and one review of only that change; "not_retested": reviewed but not retested; "formatting" or "not_this_work": a difference between the reviewed code and the PR read as formatting or as not part of this work; "changed_outside_too": files the PR changes that also held changes outside this work (uncommitted when the Run began, in other worktrees, or made by the runner's own environment setup) — ask the user to check the PR's changes to them are all this work's). ` +
      `Name each of these in the report for the user, with the files and the reason: ${JSON.stringify(acceptedChanges())}` : "",
    stage === "create_pr" && existsSync(parallelFile) && (JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).outside_changes?.length
      ? `These paths changed outside every work package during the parallel work and may be the user's own work: ${JSON.stringify((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).outside_changes)}. Commit one only if the implementation handoff says it belongs to this change; never revert or delete them. ` : "",
    stage === "create_pr" ? (() => {
      let paths: string[] = [];
      try { const wt = config_worktree(state); paths = filesChangedOutside(wt, worktreeTree(wt, runDir)); } catch { /* not a Git worktree: nothing to tell */ }
      return paths.length ? `These files also hold changes made outside this work (uncommitted in the worktree when the Run began, uncommitted in other worktrees of the repository, or made by the runner's own environment setup during the Run): ` +
        `${JSON.stringify(paths)}. Compare each with the accepted Spec and the reviewed change, and commit only this work's part of them.${withReport ? " Name each of these files in the delivery report too, as files that also held changes outside this work, so the user checks the PR's changes to them: a report that leaves one out is not taken with the PR." : ""}` : "";
    })() : "",
    stage === "create_pr" && profile.omit_stages.includes("docs_update") ? "This Run's mode does not update the project's documents. Before creating the PR, add one entry for this change to the repository's changelog (CHANGELOG.md at the root unless the project's instructions name another place; if the project keeps none, leave it) and commit it with the PR; change no other document and no code. " +
      `The Run's own Spec and Plan (${["spec", "plan"].map(name => state.artifacts[name]?.path).filter(Boolean).join(", ") || "the problem note and the fix"}) are part of this work: commit them with the PR as they are, unchanged.` : "",
    writesReport && profile.omit_stages.includes("docs_update") ? "Say in the report that the project's documents (functional spec, design) were not updated in this mode, and that only a changelog entry was added." : "",
    stage === "create_pr" ? "Commit only current task files, push the branch, create a PR; if this branch already has an open PR (the work was redone after a requirement change), push to it and update its description instead of creating another. " +
      "Commit the real-device screenshots the verification record lists for the PR with it. In the PR description, give the verification results one acceptance criterion per row (what was verified, the result, its status) and show each listed screenshot as an image by its GitHub URL pinned to the pushed commit (https://github.com/OWNER/REPO/blob/COMMIT/PATH?raw=true); automated checks are text: command, passed and failed counts, exit code. " +
      (artifactJson(state.artifacts.issue)?.url ? "Include `Closes #<issue number>` for this Run's linked Issue in the PR description." : "This Run has no GitHub Issue (the repository has Issues turned off); leave out any Closes line.") + " The PR artifact must be JSON with url and head_commit." : "",
    stage === "implement" && existsSync(parallelFile) && (() => {
      // Only progress bound to the current Plan counts; an amended Plan may have dropped the packages.
      const progress = JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress;
      const packages = parseWorkPackages(readFileSync(state.artifacts.plan.path, "utf8"), state.repo_path ?? fail("repo missing"));
      return !!packages && progress.plan_sha256 === state.artifacts.plan.sha256 && allPackagesComplete(packages, progress);
    })() ? "Parallel work packages have completed. Integrate their changes and merge their test evidence first. Run only integration checks required by their combined changes, failed checks or invalidated evidence; preserve valid package results rather than rerun the same command on unchanged inputs. Fix integration issues and produce one implementation handoff with unit_results. Do not redo completed package work unless integration requires it." +
      ((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).outside_changes?.length ? ` These paths no package owns changed during the parallel work (perhaps by the user or the coordinator): ${JSON.stringify((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).outside_changes)}. Check each one: if it belongs to this change, keep it; if not, do not revert or delete it (it may be the user's own work), just name it in the handoff summary so it is not committed with this change.` : "") : "",
    ["implement", "review_fix", "test_fix"].includes(stage) ? WHY_NOT_TEST_EVERY_CHANGE : "",
    ["implement", "review_fix", "test_fix", "code_review", "e2e_verify"].includes(stage) ? `${ROOT_CAUSE_FIRST()} ${REPAIR_LIMIT} ${FIX_WITHOUT_ASKING}` : "",
    carriedText,
    `Required output artifact keys: ${outputList.join(", ") || "none"}. Allowed outcomes: ${(stage === "code_review" ? ["pass"] : stage === "e2e_verify" ? ["pass", "unavailable"] : outcomes[stage] ?? []).join(", ")}.`,
    MESSAGE_RULES,
    "If you need help, use the live Orca preamble's orchestration ask to contact the coordinator. Do not open a local ask_user/AskUserQuestion prompt. The coordinator may answer, delegate research, or route a genuine user decision to conversation and email. A question has no deadline: the user may answer by email hours later. When ask times out, run it again with --resume and the original message ID (not a new question), and keep doing so until you get the answer. While a question is unanswered, do not write the handoff, send worker_done, or carry on with an assumed answer.",
    `After completing, write ${handoff} as JSON: {"stage":"${stage}","outcome":"<allowed>","artifacts":{"artifact_key":"absolute path"},"summary":"...","reviewer":"agent identity if review"}. Use an atomic temporary file and rename into place. Paths must exist. For spec/plan needs_user, add "question":{"question":"...","options":[{"label":"...","impact":"..."},{"label":"...","impact":"..."}]}; the coordinator will pause until the user answers. Reviewers use needs_user only to return a finding to the producer; they do not question the user directly.`,
    "Use the live Orca dispatch preamble to report worker_done once. A handoff file is evidence, not a substitute for Orca's task lifecycle report.",
  ].filter(Boolean).join("\n\n");
}

const mergeSyncInfo = () => existsSync(mainSyncFile) ? JSON.parse(readFileSync(mainSyncFile, "utf8")) : undefined;

// The main sync conflict that sent the Run back to implement, while it is the latest step.
function mainConflict() {
  if (!existsSync(mainSyncFile)) return undefined;
  const last = JSON.parse(readFileSync(mainSyncFile, "utf8"));
  return last.result === "conflict" ? { main: last.main, files: last.files, change: last.change, committed: last.committed } : undefined;
}

// Changes the user approved, and the ones in the proposal now being written or decided.
const approvedChanges = (state: State) => (state.changes ?? []).filter(change => ["change_develop", "change_rereview"].includes(change.decision ?? ""));
const currentChanges = (state: State) => (state.changes ?? []).filter(change => change.round !== undefined && change.round === state.change_request?.round);

// A requirement change after implementation started: every change point written up for one user decision.
function changeProposalTask(state: State, template: string) {
  const request = state.change_request ?? fail("no change request is open");
  const unapproved = ["spec", "plan"].map(name => resolve(request.dir, `unapproved-${name}${extname(request[name as "spec" | "plan"])}`)).filter(existsSync);
  return [
    `After implementation had started, a requirement change was raised, in these exact words: ${JSON.stringify(currentChanges(state).map(change => change.text))}.`,
    (() => {
      const revision = [...(state.history ?? [])].reverse().find(entry => entry.outcome === "change_proposal_revised" && entry.details?.revision === String(request.revision));
      return revision ? `This proposal was returned for revision, not rejected by the user. Reason: ${revision.details?.reason}. Previous proposal and drafts: ${revision.details?.archive}. Rewrite only the unapproved draft copies; user approval is still required.` : "";
    })(),
    approvedChanges(state).length ? `Earlier approved changes, already in the accepted Spec and Plan: ${JSON.stringify(approvedChanges(state).map(change => change.text))}.` : "",
    `Copies of the accepted Spec and Plan are at ${request.spec} and ${request.plan}. Edit only these copies to include the change: mark which REQ and AC items are added, changed or removed, and keep the Plan to the work this change needs on top of the code already on this branch. Do not edit the accepted Spec or Plan, and do not change code.`,
    "If the Plan copy has a workflow-work-packages block, rewrite it to cover only the work this change adds, with new package IDs, or remove it when one worker can do that work: " +
      `the packages of the accepted Plan have already run, and a block left as it was would run them again. The block is checked when you hand in; its rules are in ${resolve(skillDir, "templates", "plan.md")}.`,
    // A change does not wait for a stopped package, so the work it left undone must not fall between the Plans.
    (() => {
      if (!existsSync(parallelFile)) return "";
      const unfinished = Object.values((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).packages).filter(item => item.phase !== "completed");
      return unfinished.length ? `These packages of the accepted Plan did not finish: ${JSON.stringify(unfinished.map(item => ({ id: item.id, phase: item.phase, ...(item.failure ? { why: item.failure } : {}) })))}. ` +
        "Their work is still to do: keep it in the revised Plan (as new packages or for the single worker) unless the change drops it, and say so in the proposal." : "";
    })(),
    unapproved.length ? `Someone edited the accepted files without approval; that version is kept at ${unapproved.join(" and ")} for reference only.` : "",
    `Then write the change proposal with ${template}: every change point in one place (Spec changes before and after, Plan changes, which code is affected and how much, which verification must run again and which is not affected), and whether the change is small (scope and external interfaces unchanged) or large, with your recommendation. The user decides from this proposal alone: approve and go straight to implementation, approve with a fresh review of Spec and Plan, or keep the original requirement. Submit it as change_proposal.`,
  ].filter(Boolean).join(" ");
}

// Rewrites the delivery report while the Run waits for merge approval. The mail already sent for the
// old report is set aside unless the user has answered it; then the decision stands and nothing is redone.
function redoReport() {
  const mail = resolve(runDir, "mail");
  const old = existsSync(mail) ? readdirSync(mail).filter(name => name.endsWith(".json") &&
    (name.startsWith("approval-merge_approval-") || name.startsWith("delivery_report-"))) : [];
  const answered = old.find(name => JSON.parse(readFileSync(resolve(mail, name), "utf8")).reply);
  if (answered) fail(`the user already replied to ${answered}; register that reply instead of redoing the report`);
  controller("redo-report");
  const stamp = Date.now();
  for (const name of old) renameSync(resolve(mail, name), resolve(mail, `${name}.superseded-redo-${stamp}`));
  console.log(JSON.stringify({ event: "report_redone", superseded: old }));
}

// Before each round of tests and review, bring in the latest remote main. The change is still
// uncommitted before create_pr: it is captured as a commit of its own (through a private index, so
// neither the shared stash nor the real index is touched), merged three-way onto main in memory, and
// the result written back as uncommitted changes on top of the new HEAD. A clash, including both sides
// adding the same file, leaves conflict markers in those files for the implementation author.
const mainSyncFile = resolve(runDir, "main-sync.json");
const reviewCarryFile = resolve(runDir, "review-carry.json");
function syncMain(config: Config, state: State): "up_to_date" | "synced" | "conflict" | "skipped" | "protected" | "incomplete" {
  const wt = config.worktree;
  const git = (argv: string[], env?: Record<string, string>) => Bun.spawnSync(["git", "-C", wt, "-c", "core.quotePath=false", ...argv], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const out = (argv: string[], env?: Record<string, string>) => git(argv, env).stdout.toString().trim();
  const must = (argv: string[], env?: Record<string, string>) => {
    const r = git(argv, env);
    if (r.exitCode !== 0) fail(`git ${argv[0]} failed during main sync: ${r.stderr.toString().trim().slice(0, 300)}`);
    return r.stdout.toString().trim();
  };
  const record = (result: string, extra: Record<string, unknown> = {}) => {
    writeJson(mainSyncFile, { at: new Date().toISOString(), history_length: state.history?.length ?? 0, result, ...extra });
    console.log(JSON.stringify({ event: "main_sync", result, ...extra }));
  };
  const previous = existsSync(mainSyncFile) ? JSON.parse(readFileSync(mainSyncFile, "utf8")) : {};
  if (git(["remote", "get-url", "origin"]).exitCode !== 0) {
    if (previous.result === "applying") return "incomplete";
    record("skipped", { reason: "no origin remote" }); return "skipped";
  }
  const target = remoteDefault(wt);
  const fetched = Bun.spawnSync(["git", "-C", wt, "fetch", "--quiet", "origin", target.replace(/^origin\//, "")], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  if (fetched.exitCode !== 0) {
    if (previous.result === "applying") return "incomplete";
    record("skipped", { reason: `fetch failed: ${fetched.stderr.toString().trim().slice(0, 200)}` }); return "skipped";
  }
  const main = must(["rev-parse", "--verify", `${target}^{commit}`]);
  if (previous.result === "applying") {
    // Never capture a partly materialized merge as a new local change. Completion
    // can only be recorded after its saved target is reached, or a coordinator has
    // independently brought the current remote into HEAD; retain conflict evidence.
    const headNow = must(["rev-parse", "HEAD"]);
    const originalFinished = previous.merged === headNow && previous.main === main;
    const safelySynced = git(["merge-base", "--is-ancestor", main, "HEAD"]).exitCode === 0;
    if (!originalFinished && !safelySynced) return "incomplete";
    const conflicted = Array.isArray(previous.files) && previous.files.length > 0;
    const result = conflicted ? "conflict" : originalFinished ? "synced" : "up_to_date";
    record(result, { main, change: previous.change, files: previous.files ?? [], notes: previous.notes ?? [], recovered: true });
    return result;
  }
  if (git(["merge-base", "--is-ancestor", main, "HEAD"]).exitCode === 0) { record("up_to_date", { main }); return "up_to_date"; }
  const head = must(["rev-parse", "HEAD"]);
  // Different commit history does not imply content to bring in. In particular, do
  // not capture local patches or rewrite protected index entries for an empty main commit.
  if (must(["rev-parse", `${head}^{tree}`]) === must(["rev-parse", `${main}^{tree}`])) {
    record("up_to_date", { main, head, same_tree: true }); return "up_to_date";
  }
  // A private index would discard these flags and capture patches Git deliberately
  // hides. Do not materialize/reset such a worktree or make the worker resolve it.
  const protectedPaths = must(["ls-files", "-v", "-z"]).split("\0")
    .filter(line => /^(?:S|[a-z]) /.test(line)).map(line => line.slice(2));
  if (protectedPaths.length) {
    record("protected", { main, head, files: protectedPaths,
      reason: "Main has content changes and the index has skip-worktree or assume-unchanged entries. Local files and flags were left untouched; the coordinator must choose a safe synchronization without clearing protections or overwriting local work." });
    return "protected";
  }
  const forked = out(["merge-base", head, main]);
  if (forked) carryChecksOntoMain(wt, forked, main);
  // The committed branch merged with main; committed work that clashes (rare before create_pr) is left to the author.
  const based = git(["merge-tree", "--write-tree", "--name-only", head, main]);
  const basedLines = based.stdout.toString().trim().split("\n");
  if (based.exitCode === 1) {
    record("conflict", { main, files: conflictedFiles(basedLines), notes: conflictNotes(basedLines), committed: true });
    return "conflict";
  }
  if (based.exitCode !== 0) fail(`cannot merge ${target} into the branch: ${based.stderr.toString().trim().slice(0, 300)}`);
  const merged = must(["commit-tree", basedLines[0], "-p", head, "-p", main, "-m", `Merge ${target} before the workflow's tests`]);
  // Capture the uncommitted change (tracked edits and new files, ignored files excepted) as its own commit.
  const index = resolve(runDir, `main-sync-index-${process.pid}`);
  let change = head;
  try {
    must(["read-tree", head], { GIT_INDEX_FILE: index });
    must(["add", "-A"], { GIT_INDEX_FILE: index });
    const tree = must(["write-tree"], { GIT_INDEX_FILE: index });
    if (tree !== must(["rev-parse", `${head}^{tree}`])) change = must(["commit-tree", tree, "-p", head, "-m", "workflow: uncommitted change before main sync"]);
  } finally { rmSync(index, { force: true }); }
  // Kept under a Run-owned ref so the change survives even if something below goes wrong.
  if (change !== head) must(["update-ref", `refs/workflow/main-sync/${state.run_id}`, change]);
  const result = change === head ? { code: 0, tree: basedLines[0], files: [] as string[], notes: [] as string[] } : (() => {
    const r = git(["merge-tree", "--write-tree", "--name-only", "--merge-base", head, change, merged]);
    const lines = r.stdout.toString().trim().split("\n");
    return { code: r.exitCode, tree: lines[0], files: r.exitCode === 0 ? [] : conflictedFiles(lines), notes: r.exitCode === 0 ? [] : conflictNotes(lines) };
  })();
  if (result.code !== 0 && result.code !== 1) fail(`main sync merge failed: ${git(["merge-tree", "--write-tree", "--merge-base", head, change, merged]).stderr.toString().slice(0, 300)}`);
  // Record an unfinished attempt before writing, never a successful sync that a
  // resume could reuse after read-tree failed. The captured work remains in its Run ref.
  record("applying", { main, head, merged, tree: result.tree, change, files: result.files, notes: result.notes });
  // Write the result to the worktree and index, then move HEAD to the merge keeping it as uncommitted changes.
  must(["read-tree", "--reset", "-u", result.tree]);
  must(["reset", "--mixed", "--quiet", merged]);
  if (result.code === 0) record("synced", { main, change });
  else record("conflict", { main, files: result.files, notes: result.notes, change });
  return result.code === 0 ? "synced" : "conflict";
}

// What the checks passed (and the base the round's reach was read from) carried onto the main just merged in, so the
// next checks see only this work's changes and their merge, not main's own code (workflow-git carryOntoMain).
function carryChecksOntoMain(wt: string, base: string, main: string) {
  try {
    const verified = loadVerified();
    const carried = Object.fromEntries(["review_tree", "docs_tree"].filter(key => verified[key]).map(key => [key, carryOntoMain(wt, verified[key], base, main)]));
    if (verified.review_tree && carried.review_tree && carried.review_tree !== verified.review_tree) {
      const history = existsSync(reviewCarryFile) ? JSON.parse(readFileSync(reviewCarryFile, "utf8")) : [];
      writeJson(reviewCarryFile, [...history, { from: verified.review_tree, to: carried.review_tree, forked: base, main }]);
    }
    if (Object.keys(carried).length) writeJson(verifiedFile, { ...verified, ...carried });
    const scope = loadScope();
    if (scope?.base) writeJson(scopeFile, { ...scope, base: carryOntoMain(wt, scope.base, base, main) });
    console.log(JSON.stringify({ event: "checks_carried_onto_main", main, trees: Object.keys(carried), scope: !!scope?.base }));
  } catch (error) { console.log(JSON.stringify({ event: "checks_not_carried_onto_main", reason: (error as Error).message.slice(0, 300) })); }
}
// R&D and repair workers execute tests; the runner only validates and records their evidence.
function acceptWorkerTests(config: Config, path: string) {
  let report: ReturnType<typeof verifyWorkerTests>;
  try {
    const bound = loadState().artifacts.unit_results;
    report = verifyWorkerTests(path, currentTree(config) ?? currentSkipScope(runDir, config.worktree, { readOnly: true }).code_sha256,
      bound ? { ...bound, tree: loadVerified().unit_tree } : undefined, config.worktree);
  }
  catch (error) { sendBack((error as Error).message); }
  controller("record", "--artifact", "unit_results", "--file", path);
  writeJson(verifiedFile, { ...loadVerified(), unit_tree: report!.tree_sha256, unit_at: new Date().toISOString(), unit_evidence: path });
  return report!;
}

// The worker's hand-in as the runner needs it: the outcome and the artifact paths. The stage is known from
// the dispatch, so a wrong or missing stage field does not matter. A hand-in that is not plain JSON with an
// allowed outcome is read by an outside agent; only one it cannot read either goes back to the worker.
function missingQaEnvironmentEvidence(pending: Pending, handoff: any): boolean {
  if (!pending.qa_self_fix || pending.stage !== "e2e_verify" || handoff?.outcome !== "unavailable") return false;
  const path = handoff.artifacts?.e2e_results;
  try { return typeof path !== "string" || !existsSync(path) || !statSync(path).isFile(); }
  catch { return true; }
}
function readHandoff(pending: Pending): any {
  const legacyOutcomes: Record<string, string[]> = { test_acceptance: ["pass", "supplement", "external_block"], tr_recovery: ["done"] };
  const legacyOutputs: Record<string, string[]> = { test_acceptance: ["test_acceptance"], tr_recovery: ["tr_recovery_results"] };
  const raw = readFileSync(pending.handoff, "utf8"), allowed = pending.stage === "unit_verify" ? ["pass", "fail", "unavailable"] : pending.stage === "code_review" && pending.cr_self_fix ? ["pass"] : pending.stage === "e2e_verify" && pending.qa_self_fix ? ["pass", "unavailable"] : outcomes[pending.stage] ?? legacyOutcomes[pending.stage] ?? [];
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  if (parsed && typeof parsed === "object" && allowed.includes(parsed.outcome)) {
    if (missingQaEnvironmentEvidence(pending, parsed)) sendBack("unavailable QA handoff must include its attempts and gaps as e2e_results");
    return { ...parsed, stage: pending.stage, artifacts: parsed.artifacts && typeof parsed.artifacts === "object" ? parsed.artifacts : {} };
  }
  if (pending.cr_self_fix && parsed?.outcome === "high_severity") sendBack("finish the CR fix/verification/review loop in this R&D context before handing in; ordinary findings are not a redistribution step");
  if (pending.qa_self_fix && parsed?.outcome === "fail") sendBack("finish the QA test/fix/retest loop in the QA session before final handoff; ordinary test failures are not a test_fix redistribution step. Ask the coordinator about a genuine requirement, authorization or environment blocker");
  let reading: { outcome?: string; artifacts?: Record<string, string>; summary?: string; unclear?: boolean };
  try {
    reading = judge(`A worker finished the "${pending.stage}" stage and wrote the hand-in below. Allowed outcomes: ${JSON.stringify(allowed)}. ` +
      `Artifact keys this stage hands in: ${JSON.stringify([...(outputs[pending.stage] ?? legacyOutputs[pending.stage] ?? []), ...(pending.stage === "create_pr" && reportComesWithPr(runWorkflow(loadState())) ? ["delivery"] : [])])}. Say which allowed outcome the worker reports and which file path it gives for each key. ` +
      'Answer {"outcome": "...", "artifacts": {"key": "absolute path"}, "summary": "...", "unclear": false}, or {"unclear": true} if it does not clearly report one allowed outcome.',
      { "hand-in": raw }, { ...readerAt(loadConfig()), light: true });
  } catch (error) { fail(`could not read the ${pending.stage} hand-in: ${(error as Error).message}`); }
  if (reading!.unclear || !allowed.includes(String(reading!.outcome))) {
    sendBack(`the hand-in does not clearly report one of the outcomes ${JSON.stringify(allowed)}; write ${pending.handoff} as JSON with "outcome" and "artifacts"`);
  }
  console.log(JSON.stringify({ event: "handoff_read_by_agent", stage: pending.stage, outcome: reading!.outcome }));
  const handoff = { ...(parsed && typeof parsed === "object" ? parsed : {}), stage: pending.stage, outcome: reading!.outcome,
    artifacts: reading!.artifacts && typeof reading!.artifacts === "object" ? reading!.artifacts : {}, summary: reading!.summary ?? parsed?.summary };
  if (missingQaEnvironmentEvidence(pending, handoff)) sendBack("unavailable QA handoff must include its attempts and gaps as e2e_results");
  return handoff;
}

// The code review verdict as the gate needs it: findings with a severity, and per provider (codex, claude)
// either a completed review with its evidence file or the reason it was unavailable. Taken as written when
// it fits (extra entries, such as a merged report, and letter case aside); otherwise read by an outside agent.
type ReviewReading = { findings: Array<{ severity: string; [key: string]: unknown }>; reviews: Array<{ source: string; status: string; evidence?: string; path?: string; reason?: string }> };
function readCodeReview(paths: string[]): ReviewReading {
  const fits = (data: any) => data && Array.isArray(data.findings) && Array.isArray(data.reviews) &&
    data.findings.every((item: any) => SEVERITIES.includes(String(item?.severity).toLowerCase())) &&
    data.reviews.filter((item: any) => ["codex", "claude"].includes(item?.source)).every((item: any) => ["completed", "unavailable"].includes(item?.status));
  for (const path of paths) {
    let data: any;
    try { data = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (!fits(data)) continue;
    const ignored = data.reviews.filter((item: any) => !["codex", "claude"].includes(item?.source)).map((item: any) => item?.source);
    if (ignored.length) console.log(JSON.stringify({ event: "review_entries_ignored", sources: ignored }));
    return { findings: data.findings.map((item: any) => ({ ...item, severity: String(item.severity).toLowerCase() })),
      reviews: data.reviews.filter((item: any) => ["codex", "claude"].includes(item?.source)) };
  }
  const material: Record<string, string> = {};
  // Only the reviewer's own report, not the raw review outputs: those quote the reviewed code, whose text
  // the code's author controls.
  const report = paths.find(path => typeof path === "string" && existsSync(path));
  if (report) material[report] = readFileSync(report, "utf8");
  let reading: ReviewReading;
  try {
    reading = judge("A code reviewer handed in the files below (a double review by Codex and Claude). List every finding with its severity, " +
      `mapped to one of ${JSON.stringify(SEVERITIES)} (critical or high: must be fixed before merging; medium and low: worth fixing but not blocking), and for each provider, codex and claude, ` +
      'whether its review completed (with the path of its raw output file) or was unavailable (with the reason). Answer ' +
      '{"findings": [{"severity": "...", "file": "...", "line": 0, "summary": "..."}], "reviews": [{"source": "codex|claude", "status": "completed|unavailable", "evidence": "path", "reason": "..."}]}.',
      material);
  } catch (error) { fail(`could not read the code review: ${(error as Error).message}`); }
  console.log(JSON.stringify({ event: "code_review_read_by_agent" }));
  // A severity outside the four is taken as one that must be fixed.
  if (!Array.isArray(reading!.findings) || !Array.isArray(reading!.reviews)) sendBack("the code review report could not be read into findings and reviews; hand in the JSON verdict");
  return { findings: (reading!.findings ?? []).map(item => ({ ...item, severity: SEVERITIES.includes(String(item.severity).toLowerCase()) ? String(item.severity).toLowerCase() : "high" })),
    reviews: (reading!.reviews ?? []).filter(item => ["codex", "claude"].includes(item?.source)) };
}

function plannedPackages(config: Config, state: State): WorkPackages | null {
  if (state.stage !== "implement") return null;
  const plan = state.artifacts.plan ?? fail("implementation requires the accepted Plan");
  if (sha(readFileSync(plan.path)) !== plan.sha256) {
    const copy = resolve(runDir, "accepted", `plan-${plan.sha256.slice(0, 16)}${extname(plan.path)}`);
    fail(`accepted Plan changed before implementation: ${plan.path} is no longer the approved version. ` +
      (existsSync(copy) ? `Put the approved one back (cp ${copy} ${plan.path}) and resume. ` : `No approved copy is kept in ${resolve(runDir, "accepted")}; restore it by hand and resume. `) +
      `If the edit only clarifies details and every REQ and AC stays, keep it with workflowctl amend --artifact plan --reason "…"${existsSync(parallelFile) ? " (once the parallel packages have finished)" : ""}; if it changes the requirement, record it with workflowctl change`);
  }
  return parseWorkPackages(readFileSync(plan.path, "utf8"), config.worktree);
}

function packageTaskText(config: Config, state: State, item: WorkPackage, handoff: string, redo: string | undefined, worker: string) {
  return [
    `Workflow Run ${state.run_id}. Implementation work package ${item.id}. User request: ${state.request}`,
    `Worktree: ${config.worktree}. Accepted Spec: ${state.artifacts.spec?.path}. Accepted Plan: ${state.artifacts.plan?.path}. Read project instructions first.`,
    BOUNDED_COMMANDS,
    filePlaces(config.worktree),
    `Task: ${item.description}`,
    `Your exclusive file ownership: ${item.owned_paths.join(", ")}. Do not edit other files, do not commit or push. Other workers may be running concurrently in this same worktree.`,
    loadLateAnswers().some(q => q.stage === "implement" && q.package === item.id) ? `User answers carried from the earlier worker: ${JSON.stringify(loadLateAnswers().filter(q => q.stage === "implement" && q.package === item.id))}. Apply these answers to your package.` : "",
    `Dependencies already completed: ${item.depends_on.join(", ") || "none"}. Required validation evidence: ${item.validation.join("; ")}. Record commands, exit codes and failures.`,
    redo ? `This package was worked on before and did not finish; the coordinator says: ${JSON.stringify(redo)}. Keep what is already right in your files and fix what that names.` : "",
    [DEVELOP_IN_PARALLEL(ownSubagents(state, "implement", worker)), splitWorkGoesTo(state, "implement", worker, "develop")].filter(Boolean).join(" "),
    REPOSITORY_GATES,
    WHY_NOT_TEST_EVERY_CHANGE,
    `${ROOT_CAUSE_FIRST()} Where the cause lies in files another package owns, tell the coordinator instead of editing them. ${REPAIR_LIMIT} ${FIX_WITHOUT_ASKING.replace("make it", "make it within the files you own")}`,
    MESSAGE_RULES,
    `Atomically write ${handoff} as JSON: {"package_id":"${item.id}","outcome":"done","changed_paths":["repo-relative path"],"summary":"...","validation":"..."}. Report worker_done succeeded once using the injected Orca preamble. A handoff file alone is not task completion.`,
  ].filter(Boolean).join("\n\n");
}

function progressImplementationPackages(config: Config, state: State, plan: WorkPackages, allowNewDispatch = true): boolean | "wait" | "user_wait" | "turn_wait" | "bootstrap_wait" {
  let progress: ParallelProgress;
  if (existsSync(parallelFile)) {
    progress = JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress;
    if (progress.plan_sha256 !== state.artifacts.plan.sha256) {
      // The Plan changed after the packages ran (requirement change or amendment): one worker carries on from here.
      if (Object.values(progress.packages).every(item => item.phase === "completed")) return true;
      fail("parallel implementation is bound to an older Plan");
    }
  } else {
    runnerSetup(config.worktree, () => prepareGradleWrappers(config.worktree));
    progress = { plan_sha256: state.artifacts.plan.sha256, packages: {}, baseline_dirty: dirtyFingerprints(config.worktree) };
    for (const item of plan.tasks) {
      const suffix = `${item.id}-${Date.now()}`;
      progress.packages[item.id] = { id: item.id, phase: "pending", handoff: resolve(runDir, "handoffs", `implement-${suffix}.json`), task_file: resolve(runDir, "tasks", `implement-${suffix}.txt`), dispatch_receipt: resolve(runDir, "dispatch-receipts", `implement-${suffix}.json`) };
    }
    writeJson(parallelFile, progress);
  }
  if (Object.keys(progress.packages).length !== plan.tasks.length || plan.tasks.some(item => !progress.packages[item.id])) fail("parallel task set differs from the accepted Plan");
  // A package that cannot be accepted stops, waiting for the coordinator to redo it alone (resume --redo-package).
  const stopPackage = (item: ParallelProgress["packages"][string], why: string) => {
    item.phase = "failed"; item.failure = why;
    writeJson(parallelFile, progress);
    console.log(JSON.stringify({ event: "package_stopped", package: item.id, task: item.task, reason: why }));
  };
  // A package whose dispatch never reached Orca goes back to pending; its receipt is set aside so the
  // next dispatch can write a fresh one at the same path.
  const undispatch = (item: ParallelProgress["packages"][string], why: string) => {
    if (item.dispatch_receipt && existsSync(item.dispatch_receipt)) renameSync(item.dispatch_receipt, `${item.dispatch_receipt}.not-dispatched-${Date.now()}`);
    item.phase = "pending"; delete item.sent_at; delete item.agent; delete item.model; delete item.quota_checked_at;
    writeJson(parallelFile, progress);
    console.log(JSON.stringify({ event: "dispatch_cleared", package: item.id, reason: why }));
  };
  let waits = false;
  let userBoundWait = false;
  let waitsOnlyOnUser = true;
  let turnWait = false;
  let bootstrapWait = false;
  for (const item of Object.values(progress.packages)) if (item.phase === "dispatching") {
    if (!item.dispatch_receipt || !existsSync(item.dispatch_receipt)) {
      if (!item.task && args.includes("--confirm-no-worker")) { undispatch(item, "the coordinator found no Orca Task for it"); continue; }
      fail(`dispatch outcome unknown for ${item.id}; inspect ${item.task_file} and Orca task-list before resuming; if Orca has no Task for it, resume --confirm-no-worker`);
    }
    let receipt = JSON.parse(readFileSync(item.dispatch_receipt, "utf8"));
    if (bootstrapReadinessFailed(config, item, receipt)) {
      if (config.question_router_enabled !== true || config.resident === false) waitForBootstrap(config, item, receipt);
      bootstrapWait = true;
      continue;
    }
    if (neverDispatched(receipt) || confirmedUndispatched(receipt)) { undispatch(item, receipt.error); continue; }
    if (receipt.state === "failed_needs_inspection" && !receipt.dispatch) {
      fail(`the ${item.id} dispatch failed before Orca recorded a Dispatch (${receipt.error}); look in Orca task-list for a Task from it, then resume --confirm-no-worker to send it again`);
    }
    if (receipt.run !== config.orca_run || receipt.from !== config.coordinator || receipt.worktree !== `path:${config.worktree}` ||
        !receipt.task || !receipt.dispatch || !receipt.terminal) {
      fail(`dispatch outcome unknown for ${item.id}; inspect original receipt ${item.dispatch_receipt}`);
    }
    const receiptAgent = receipt.agent ?? receipt.worker_launch?.agent;
    if (item.agent && receiptAgent && item.agent !== receiptAgent || item.model && receipt.model && item.model !== receipt.model)
      fail(`dispatch provider differs from the reserved ${item.id} worker`);
    item.agent ??= receiptAgent;
    if (typeof receipt.model === "string") item.model ??= receipt.model;
    const task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((entry: any) => entry.id === receipt.task);
    const dispatch = orca("orchestration", "dispatch-show", "--task", receipt.task).dispatch;
    if (!matchesOriginalDispatch(receipt, task, dispatch) ||
        !["dispatched", "completed", "failed"].includes(task.status)) {
      fail(`dispatch outcome unknown for ${item.id}; Orca state differs from ${item.dispatch_receipt}`);
    }
    // The Task is recorded even when it failed, so the package can be redone alone.
    if (task.status === "failed") { item.task = receipt.task; item.terminal = receipt.terminal; stopPackage(item, `Orca task ${task.id} failed`); continue; }
    try { receipt = confirmOriginalAgentTurn(item.dispatch_receipt, receipt, task, item.sent_at); }
    catch (error) {
      if (!(error instanceof TurnConfirmationPending)) throw error;
      if (config.question_router_enabled !== true || config.resident === false) throw error;
      turnWait = true;
      continue; // Keep its original identity; other packages can still be reconciled.
    }
    if (!receipt) continue; // not confirmed yet; looked at again next round
    item.phase = "dispatched"; item.task = receipt.task; item.terminal = receipt.terminal;
    writeJson(parallelFile, progress);
    console.log(JSON.stringify({ event: "package_dispatch_reconciled", package: item.id, task: item.task }));
  }

  const active = Object.values(progress.packages).filter(item => item.phase === "dispatched")
    .sort((a, b) => (a.quota_checked_at ?? 0) - (b.quota_checked_at ?? 0));
  if (active.length) {
    const tasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks ?? [];
    let quotaProbed = false;
    const switchPackageForQuota = (item: ParallelProgress["packages"][string], agent: Agent, limit: { until: Date; line: string }) => {
      const task = item.task ?? fail("package quota switch needs its original Task");
      const terminal = item.terminal ?? fail("package quota switch needs its original terminal");
      const stage = `implement ${item.id}`;
      const intent = quotaSwitchIntent(task);
      if (intent && (intent.task !== task || intent.stage !== stage || intent.terminal !== terminal || intent.agent !== agent ||
        intent.run !== config.orca_run || intent.dispatch_receipt !== item.dispatch_receipt))
        fail("package quota switch intent differs from the original worker");
      if (!intent) writeJson(quotaSwitchPath(task), { task, stage, terminal, agent, until: limit.until.toISOString(), line: limit.line,
        dispatch_receipt: item.dispatch_receipt, run: config.orca_run, at: new Date().toISOString() });
      const cleanupPath = resolve(runDir, "terminal-cleanup", `${task}.json`);
      if (existsSync(cleanupPath)) {
        const cleanup = JSON.parse(readFileSync(cleanupPath, "utf8"));
        if (cleanup.task !== task || cleanup.terminal !== terminal) fail("package quota switch cleanup belongs to another worker");
      } else {
        const terminalStatus = terminalState(terminal);
        if (terminalStatus === "closed") writeJson(cleanupPath, { task, terminal, closed_at: new Date().toISOString(), recovered_from_quota_intent: true });
        else if (terminalStatus === "open") closeQuotaTerminal(config, { stage, handoff: item.handoff, sent_at: item.sent_at ?? "",
          task, terminal, dispatch_receipt: item.dispatch_receipt, agent });
        else fail(`package quota switch cannot confirm whether ${terminal} stopped`);
      }
      carryUserAnswers({stage:"implement",task,terminal,handoff:item.handoff,sent_at:item.sent_at??"",dispatch_receipt:item.dispatch_receipt},item.id);
      markOutOfQuota(agent, limit.line, limit.until);
      // Leave this package stopped for an explicit redo; other packages keep their own Tasks.
      stopPackage(item, `its agent (${agent}) ran out of quota; resume --redo-package ${item.id} uses ${otherAgent(agent)}`);
    };
    for (const item of active) {
      const task = tasks.find((entry: any) => entry.id === item.task);
      if (!task) fail(`Orca task ${item.task} for ${item.id} is missing`);
      const quotaIntent = quotaSwitchIntent(item.task!);
      if (quotaIntent) {
        if (!item.agent || quotaIntent.agent !== item.agent || !Number.isFinite(Date.parse(quotaIntent.until)))
          fail(`package quota switch intent lacks the original provider or model for ${item.id}`);
        try { switchPackageForQuota(item, item.agent, { until: new Date(quotaIntent.until), line: quotaIntent.line }); }
        catch (error) { waits = true; waitsOnlyOnUser = false; console.log(JSON.stringify({ event: "quota_switch_unconfirmed", package: item.id, task: item.task, error: String(error) })); }
        continue;
      }
      const progressIdentity = currentWorker(runDir, item.task!);
      if (progressIdentity && workerUserWaitState(runDir, item.task!, progressIdentity.dispatch).waiting) {
        pauseWorkerNudges([item.task!]); userBoundWait = true; continue;
      }
      if (["failed", "blocked"].includes(task.status)) { stopPackage(item, `Orca task ${item.task} ended ${task.status}`); continue; }
      if (task.status !== "completed") {
        const silent = watchWorker(config, item.task!, item.terminal, item.dispatch_receipt, `implement ${item.id}`, () => {
          // Old receipts without provider/model proof cannot trigger an automatic quota switch.
          const original = originalQuotaWorker(config, { task: item.task, terminal: item.terminal,
            dispatch_receipt: item.dispatch_receipt, agent: item.agent, model: item.model } as Pending);
          if (!original) return false;
          if (quotaProbed) return "deferred";
          item.quota_checked_at = Date.now(); writeJson(parallelFile, progress);
          const { agent, model } = original;
          const limit = confirmedWorkerQuota(item.terminal!, agent, model, () => { quotaProbed = true; });
          if (!limit) return false;
          try { switchPackageForQuota(item, agent, limit); }
          catch (error) { waits = true; waitsOnlyOnUser = false; console.log(JSON.stringify({ event: "quota_switch_unconfirmed", package: item.id, task: item.task, error: String(error) })); return true; }
          return true;
        });
        if (silent) stopPackage(item, `${NUDGE_STOP} ${silent}`);
        continue;
      }
      // A package worker that finished with its question unanswered is held like a single worker's hand-in;
      // once answered, the answer goes on to the integration worker.
      const held = heldQuestions(runDir, item.task!);
      if (held.some(question => question.status === "orphaned")) {
        console.log(JSON.stringify({ event: "handoff_waits_for_answer", stage: "implement", package: item.id, task: item.task,
          questions: held.filter(question => question.status === "orphaned").map(question => ({ id: question.id, text: question.text, options: question.options, status: question.route === "user" ? "asked_user" : "not_routed" })) }));
        waits = true;
        waitsOnlyOnUser &&= held.filter(question => question.status === "orphaned").every(question => question.route === "user");
        continue;
      }
      if (!existsSync(item.handoff)) { stopPackage(item, `Orca task ${item.task} completed without the package hand-in ${item.handoff}`); continue; }
      let report: any;
      try { report = JSON.parse(task.result); } catch { fail(`Orca task ${item.task} has no structured worker report`); }
      if (report.outcome !== "succeeded" || report.reportedBy !== item.terminal) fail(`worker_done for ${item.id} came from the wrong terminal`);
      // outcome "done" in plain JSON is taken as is; anything else ("done, fixed 2 errors", prose, other fields) is read
      // by an outside agent, like a stage hand-in, and only a package it reads as unfinished or cannot read stops.
      // The package is known from its dispatch and git shows what really changed, so form does not matter.
      const raw = readFileSync(item.handoff, "utf8");
      let handoff: any;
      try { handoff = JSON.parse(raw) ?? {}; } catch { handoff = {}; }
      if (handoff.outcome !== "done") {
        let reading: { finished?: boolean; reason?: string } = {};
        try {
          reading = judge("A worker hands in one implementation work package with the note below. Say whether it reports the package as finished (the work done, " +
            'even if it mentions problems it fixed along the way) or not finished (failed, blocked, partly done, waiting for something). Answer {"finished": true|false, "reason": "one sentence"}; ' +
            'if the note does not say, answer {"finished": null}.', { "hand-in": raw }, { ...readerAt(config), light: true });
        } catch { /* no reading: the package stops below */ }
        if (reading.finished !== true) { stopPackage(item, reading.finished === false ? `its hand-in reports it unfinished: ${reading.reason ?? raw.slice(0, 300)}` : `its hand-in ${item.handoff} could not be read as finished or not`); continue; }
      }
      const changed: string[] = Array.isArray(handoff.changed_paths) ? handoff.changed_paths.filter((path: unknown) => typeof path === "string") : [];
      const owned = plan.tasks.find(task => task.id === item.id)!.owned_paths;
      // A package that touched files it does not own is reported, not stopped: the integration worker checks
      // them, and what ships is checked against what was tested and reviewed anyway.
      const beyond = changed.filter(changed => !owned.some(path => ownsPath(path, changed)));
      if (beyond.length) {
        progress.outside_changes = [...new Set([...(progress.outside_changes ?? []), ...beyond])];
        console.log(JSON.stringify({ event: "package_changed_outside_ownership", package: item.id, paths: beyond }));
      }
      // Only an accepted package passes its late answers on to integration; a stopped one keeps them for its redo.
      const userLate = progressIdentity ? lateUserAnswers(runDir,item.task!,progressIdentity.dispatch,{path:item.handoff,settled:true}) : [];
      if (userLate.length) {
        const answers=[...loadLateAnswers(),...userLate.map(question=>({stage:"implement",package:item.id,question:`coordinator-user:${question.id}: ${question.question}`,answer:question.answer}))];
        writeJson(lateAnswersFile,[...new Map(answers.map(item=>[`${item.stage}/${item.package??""}/${item.question}`,item])).values()]);
      }
      if (held.length) {
        writeJson(lateAnswersFile, [...loadLateAnswers(), ...held.map(question => ({ stage: "implement", package: item.id, question: question.text, answer: question.answer! }))]);
        for (const question of held) markAppliedLate(runDir, question.id);
      }
      item.phase = "completed"; item.completed_at = new Date().toISOString();
      writeJson(parallelFile, progress);
      for(const question of userLate) markLateUserAnswer(runDir,question.id,item.task!,progressIdentity!.dispatch);
      closeSettledTerminal(config, { stage: "implement", handoff: item.handoff, task: item.task, terminal: item.terminal, sent_at: item.sent_at ?? "", dispatch_receipt: item.dispatch_receipt });
      console.log(JSON.stringify({ event: "package_completed", package: item.id, task: item.task }));
    }
  }
  if (waits) return waitsOnlyOnUser && !turnWait && !bootstrapWait &&
    !Object.values(progress.packages).some(item => item.phase === "failed") ? "user_wait" : "wait";
  // An explicit park still settles workers already at work, but never starts a dependent package or integration.
  if (!allowNewDispatch) return false;
  const stopped = Object.values(progress.packages).filter(item => item.phase === "failed");
  if (stopped.length) {
    fail(`work package${stopped.length > 1 ? "s" : ""} stopped: ${stopped.map(item => `${item.id} (${item.failure ?? "stopped"})`).join("; ")}. ` +
      `Look at the task and its terminal, then run resume --run-dir ${runDir} --redo-reason "what to change" --redo-package ${stopped[0].id}${stopped.length > 1 ? " (likewise for the others)" : ""}`);
  }
  if (allPackagesComplete(plan, progress)) {
    // Ownership applies only to package edits; after this check the integration worker (and any
    // unit_verify rework) may edit shared files, so re-entering implement must not check again.
    if (!progress.ownership_verified_at) {
      progress.outside_changes = changesOutsidePackages(plan, progress.baseline_dirty, config.worktree);
      if (progress.outside_changes.length) console.log(JSON.stringify({ event: "changes_outside_packages", paths: progress.outside_changes }));
      progress.ownership_verified_at = new Date().toISOString();
      writeJson(parallelFile, progress);
    }
    return true;
  }
  const ready = readyPackages(plan, progress);
  // Chosen only when a package is to be dispatched: both agents out of quota stops the Run then, not while packages work.
  const packageAgent = ready.length ? stageAgentWithRevalidation(runWorkflow(state), config, "implement") : undefined!;
  for (const item of ready) {
    const record = progress.packages[item.id];
    mkdirSync(dirname(record.task_file), { recursive: true });
    writeFileSync(record.task_file, packageTaskText(config, state, item, record.handoff, record.redo_reason, packageAgent.agent) + "\n");
    record.phase = "dispatching"; record.sent_at = new Date().toISOString(); record.agent = packageAgent.agent; record.model = packageAgent.model;
    writeJson(parallelFile, progress);
    const p = Bun.spawnSync([process.execPath, dispatchScript, "--run", config.orca_run, "--from", config.coordinator,
      "--worktree", `path:${config.worktree}`, "--spec-file", record.task_file, "--agent", packageAgent.agent,
      ...(packageAgent.model ? ["--model", packageAgent.model] : []),
      ...(packageAgent.agent === "claude" && claudeSubagentModel(state, "implement") ? ["--subagent-model", claudeSubagentModel(state, "implement")!] : []),
      "--title", workerTitle(state, `${workerRole(runWorkflow(state), "implement")} ${item.id}`), "--receipt-file", record.dispatch_receipt!, "--unattended",
      ...(config.container_sandbox_fallback && packageAgent.agent === "codex" ? ["--container-sandbox-fallback"] : [])], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: ade } });
    let receipt: any;
    try { receipt = JSON.parse(p.stdout.toString().trim()); } catch {
      const saved = existsSync(record.dispatch_receipt!) ? JSON.parse(readFileSync(record.dispatch_receipt!, "utf8")) : undefined;
      if (bootstrapReadinessFailed(config, record, saved)) {
        if (config.question_router_enabled !== true || config.resident === false) waitForBootstrap(config, record, saved);
        bootstrapWait = true;
        continue;
      }
      if (neverDispatched(saved)) {
        undispatch(record, saved.error);
        fail(`the ${item.id} dispatch did not happen (${saved.error}); nothing reached Orca, so resume dispatches it again once Orca is back`);
      }
      fail(`dispatch outcome unknown for ${item.id}: ${p.stderr.toString()}`);
    }
    if (!receipt.task || !receipt.dispatch || !receipt.terminal || !receipt.receipt_file) fail(`dispatch outcome unknown for ${item.id}; inspect ${receipt.receipt_file ?? record.task_file}`);
    if (p.exitCode !== 0) {
      // The Task exists but its turn is not confirmed yet: the next rounds confirm it from the receipt.
      record.dispatch_receipt = receipt.receipt_file;
      writeJson(parallelFile, progress);
      console.log(JSON.stringify({ event: "turn_unconfirmed", package: item.id, task: receipt.task, receipt: receipt.receipt_file }));
      continue;
    }
    record.phase = "dispatched"; record.task = receipt.task; record.terminal = receipt.terminal; record.dispatch_receipt = receipt.receipt_file;
    writeJson(parallelFile, progress);
    console.log(JSON.stringify({ event: "package_dispatched", package: item.id, task: record.task, terminal: record.terminal }));
  }
  const othersWorking = Object.values(progress.packages).some(item => item.phase === "dispatching" || item.phase === "dispatched" &&
    !workerUserWaitState(runDir, item.task!, item.dispatch_receipt && existsSync(item.dispatch_receipt) ? JSON.parse(readFileSync(item.dispatch_receipt,"utf8")).dispatch : "").waiting);
  return bootstrapWait ? "bootstrap_wait" : turnWait ? "turn_wait" : userBoundWait && !othersWorking ? "user_wait" : false;
}

const carriedCodeReviewsFile = resolve(runDir, "carried-code-reviews.json");
const loadCarriedCodeReviews = (): Array<{ tree: string; review: string; at: string }> => existsSync(carriedCodeReviewsFile) ? JSON.parse(readFileSync(carriedCodeReviewsFile, "utf8")) : [];
// The code is exactly the version the last code review passed (documents aside): that review stands and no reviewer is
// dispatched (the user's standing instruction). Not when the coordinator asked for the review again, the requirement
// changed since, or earlier findings wait to be checked; the controller's gate still checks the review base is today's.
function carryUnchangedReview(config: Config, state: State): boolean {
  const accepted = (state as any).accepted_code_review, recorded = state.artifacts.code_review, tree = currentTree(config);
  // Documents changed since (TODO, CHANGELOG, docs/) leave the reviewed code as it was.
  if (!accepted || !tree || !sameCode(config.worktree, accepted.tree, tree) || recorded?.path !== accepted.path || recorded?.sha256 !== accepted.sha256) return false;
  // The latest review decides (one that found problems is not outvoted by an earlier pass), and a review from before
  // a requirement change judged the code against the old Spec.
  const reviews = resolve(runDir, "reviews");
  const latest = existsSync(reviews) ? readdirSync(reviews).filter(name => name.startsWith("code-double-")).sort().at(-1) : undefined;
  if (latest && resolve(reviews, latest) !== accepted.path) return false;
  if ((state.history ?? []).slice(accepted.history_index + 1).some(entry => entry.from === "change_approval")) return false;
  // Whatever was sent back since that review asked for the checks again (not a pause resumed where it stopped);
  // a change the user asked to land since then has not been reviewed against their words.
  if ((state.history ?? []).slice(accepted.history_index + 1).some(entry =>
      entry.outcome === "sent_back" && entry.details?.blocked_at !== entry.to || entry.outcome === "change_landed")) return false;
  if (loadScope()?.reason === "change" ||
      existsSync(carriedReviewsFile) || skippedReviewTree() ||
      loadSendBacks().some(item => item.stage === "code_review" && item.entered === (state.history?.length ?? 0))) return false;
  try { controller("transition", "--outcome", "pass"); } catch { return false; }
  writeJson(carriedCodeReviewsFile, [...loadCarriedCodeReviews(), { tree, review: accepted.path, at: new Date().toISOString() }]);
  console.log(JSON.stringify({ event: "code_review_carried", tree, review: accepted.path, reason: "the code is unchanged since this review passed" }));
  return true;
}
function dispatchStage(config: Config, state: State) {
  if (activeDevelopmentProfile(runWorkflow(state), state as any).omit_stages.includes(state.stage))
    fail(`stage ${state.stage} is omitted by the selected development mode; inspect the retained Run state before dispatch`);
  const stage = state.stage;
  if (!outcomes[stage]) fail(`stage ${stage} needs user intervention or has no automatic handler`);
  const workflow = runWorkflow(state);
  const review = reviewStages.includes(stage) ? reviewSettings(config, state, stage, (outputs[stage] ?? [])[0] ?? stage) : undefined;
  const handoff = resolve(runDir, "handoffs", `${Date.now()}-${stage}.json`);
  const taskFile = resolve(runDir, "tasks", `${Date.now()}-${stage}.txt`);
  mkdirSync(dirname(taskFile), { recursive: true });
  // The configured agent, or the other one while it is out of quota.
  const choice = stageAgentWithRevalidation(workflow, config, stage);
  if (choice.fallback) console.log(JSON.stringify({ event: "agent_fallback", stage, agent: choice.agent, reason: `${otherAgent(choice.agent)} is out of quota` }));
  const carriedNext = carriedStage(runWorkflow(state), state, stage);
  rmSync(carriedMarkFile, { force: true });
  if (carriedNext) {
    rmSync(carriedHandIn(carriedNext.stage), { force: true });   // a hand-in left by an earlier round is not this task's
    writeJson(carriedMarkFile, { stage: carriedNext.stage, task_stage: stage, reach: reachMark(), contract: pendingContract(carriedNext.stage) });
  }
  writeFileSync(taskFile, stageTask(stage, state, handoff, choice.agent) + "\n");
  // Reserve the stage before any Orca mutation. A crash during dispatch must
  // require inspection of this exact task file, never a second Task.
  if (review || stage === "code_review") runnerSetup(config.worktree, () => prepareGradleWrappers(config.worktree));
  const receiptFile = resolve(runDir, "dispatch-receipts", `${Date.now()}-${stage}.json`);
  // A rejected report must not hide real repairs made before that rejection. Keep this repair's original
  // start through redispatch; an old retry without a trusted start uses the original cumulative scope path.
  const retry = stage === "test_fix" ? loadSendBacks().filter(item => item.stage === stage && item.entered === (state.history?.length ?? 0)).at(-1) : undefined;
  const startedTree = ["code_review", "test_acceptance", "tr_recovery", "test_fix"].includes(stage)
    ? retry ? retry.started_tree : currentTree(config) : undefined;
  writeJson(pendingFile, { stage, ...pendingContract(stage), handoff, task_file: taskFile, sent_at: new Date().toISOString(), phase: "dispatching", dispatch_receipt: receiptFile, agent: choice.agent, ...(startedTree ? { started_tree: startedTree } : {}) });
  const argv = [process.execPath, dispatchScript, "--run", config.orca_run, "--from", config.coordinator,
    "--worktree", `path:${config.worktree}`, "--spec-file", taskFile, "--receipt-file", receiptFile,
    "--agent", choice.agent, "--title", workerTitle(state, workerRole(workflow, stage)), "--unattended"];
  if (config.container_sandbox_fallback && choice.agent === "codex") argv.push("--container-sandbox-fallback");
  // A new Claude terminal's own sub-agents run on the stage's Claude choice (only a new terminal takes it).
  const subagentModel = choice.agent === "claude" && !review ? claudeSubagentModel(state, stage) : undefined;
  if (subagentModel) argv.push("--subagent-model", subagentModel);
  const model = choice.fallback ? choice.model : review?.model ?? choice.model;
  // An author on the other agent (before or after a quota switch) is let go: the stage goes to the agent chosen.
  const key = reusableRole(workflow, stage);
  const kept = key ? loadAuthors()[key] : undefined;
  // Additional reviewers in one stage must have distinct terminals even when their role is reusable across stages.
  const alreadyReviewed = key && reviewStages.includes(stage) && (state.reviews?.[(outputs[stage] ?? [])[0] ?? stage] ?? []).some(item => item.reviewer === kept?.terminal);
  const family = stageModelName(workflow, stage, choice.agent);
  // A family name follows the newest version for new terminals, but an existing session keeps its model.
  const sameFamily = !review?.model && typeof family === "string" && /^[a-z]+$/.test(family) &&
    [kept?.model, model].every(name => typeof name === "string" && name.endsWith(`-${family}`));
  if (kept && !alreadyReviewed && ((kept.agent ?? stageAgent(workflow, config, stage).agent) !== choice.agent ||
    kept.model !== model && !sameFamily && (kept.model || reviewStages.includes(stage)))) releaseAuthor(config, key!);
  const author = alreadyReviewed ? undefined : liveAuthor(key, config);
  if (author) argv.push("--terminal", author, "--author-receipt", loadAuthors()[key!].dispatch_receipt!);
  else if (key) appendAuthorTransfer(key, taskFile); // send the revision back to the agent that wrote it
  // --model applies only when opening a terminal; a retained session still runs its original model.
  const effectiveModel = author && kept?.terminal === author ? kept.model : model;
  // A model set for this Run's review overrides the stage's model from workflow.yaml (not on the other agent it names no model for).
  if (effectiveModel) argv.push("--model", effectiveModel);
  const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: ade } });
  let receipt: any;
  for (const output of [p.stdout.toString(), p.stderr.toString()]) {
    try { receipt = JSON.parse(output.trim()); break; } catch { /* Orca dispatch may write an uncertain receipt to stdout with exit 2. */ }
  }
  if (!receipt) fail(`dispatch result unknown: ${p.stderr.toString()} ${p.stdout.toString()}`);
  if (p.exitCode !== 0) {
    waitForBootstrap(config, {}, receipt);
    if (neverDispatched(receipt)) {
      rmSync(pendingFile, { force: true });
      fail(`the ${stage} dispatch did not happen (${receipt.error}); nothing reached Orca, so resume dispatches it again once Orca is back`);
    }
    if (receipt.state === "failed_needs_inspection" && !receipt.dispatch) {
      fail(`the ${stage} dispatch failed before Orca recorded a Dispatch (${receipt.error}); look in Orca task-list for a Task from it, then resume --confirm-no-worker to send it again`);
    }
    if (!receipt.task || !receipt.dispatch || !receipt.terminal || !receipt.receipt_file) fail(`dispatch needs inspection: ${JSON.stringify(receipt)}`);
    writeJson(pendingFile, { stage, ...pendingContract(stage), handoff, task_file: taskFile, sent_at: new Date().toISOString(), phase: "dispatching",
      dispatch_receipt: receipt.receipt_file, task: receipt.task, terminal: receipt.terminal, model: effectiveModel, agent: choice.agent, ...(startedTree ? { started_tree: startedTree } : {}) });
    const task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((item: any) => item.id === receipt.task);
    const dispatch = orca("orchestration", "dispatch-show", "--task", receipt.task).dispatch;
    if (!matchesOriginalDispatch(receipt, task, dispatch) ||
        !["dispatched", "completed", "failed"].includes(task.status)) {
      fail(`dispatch outcome unknown; inspect original task ${receipt.task} and receipt ${receipt.receipt_file}`);
    }
    if (receipt.turn_started !== true || receipt.state !== "turn_started") {
      // The Task exists; confirming the turn is left to the next rounds (heartbeat or a retried prompt).
      console.log(JSON.stringify({ event: "turn_unconfirmed", stage, task: receipt.task, receipt: receipt.receipt_file }));
      return;
    }
    console.log(JSON.stringify({ event: "dispatch_reconciled", task: receipt.task, dispatch: receipt.dispatch, state: receipt.state }));
  }
  const pending: Pending = { stage, ...pendingContract(stage), handoff, dispatch_receipt: receipt.receipt_file, task: receipt.task, terminal: receipt.terminal, model: effectiveModel, agent: choice.agent, sent_at: new Date().toISOString(), phase: "dispatched",
    ...(startedTree ? { started_tree: startedTree } : {}) };
  writeJson(pendingFile, pending);
  console.log(JSON.stringify({ event: "dispatched", stage, task: receipt.task, dispatch: receipt.dispatch, terminal: receipt.terminal, handoff }));
}

// A dispatch that failed while creating the terminal: the Task is only created after the terminal, so
// none exists and dispatching again cannot make a second one. A failure at any later step may have
// created a Task whose answer was lost; that one needs the coordinator to look in Orca.
function neverDispatched(receipt: any) {
  return receipt?.state === "failed_needs_inspection" && !receipt.terminal && !receipt.task && !receipt.dispatch;
}

// The dispatch failed before a Dispatch was recorded (the Task may or may not exist), and the coordinator
// looked in Orca and found no worker given this task: resume --confirm-no-worker sends it again.
function confirmedUndispatched(receipt: any) {
  return args.includes("--confirm-no-worker") && receipt?.state === "failed_needs_inspection" && !receipt.dispatch;
}

function reconcileStageDispatch(config: Config, pending: Pending) {
  if (!pending.dispatch_receipt || !existsSync(pending.dispatch_receipt)) {
    // Runs from before receipts were reserved: the coordinator looked in Orca and found no Task for it.
    if (!pending.task && args.includes("--confirm-no-worker")) { rmSync(pendingFile, { force: true }); console.log(JSON.stringify({ event: "dispatch_cleared", stage: pending.stage })); return true; }
    fail(`dispatch outcome unknown for ${pending.stage}; inspect ${pending.handoff} and Orca task-list before resuming; if Orca has no Task for it, resume --confirm-no-worker`);
  }
  const receipt = JSON.parse(readFileSync(pending.dispatch_receipt, "utf8"));
  waitForBootstrap(config, pending, receipt);
  if (neverDispatched(receipt) || confirmedUndispatched(receipt)) { rmSync(pendingFile, { force: true }); console.log(JSON.stringify({ event: "dispatch_cleared", stage: pending.stage, reason: receipt.error })); return true; }
  if (receipt.state === "failed_needs_inspection" && !receipt.dispatch) {
    fail(`the ${pending.stage} dispatch failed before Orca recorded a Dispatch (${receipt.error}); look in Orca task-list for a Task from it, then resume --confirm-no-worker to send it again`);
  }
  // A runner stopped after the dispatch but before recording it: the receipt names the Task and terminal (both or neither).
  if (!pending.task && !pending.terminal && receipt.task && receipt.terminal) { pending.task = receipt.task; pending.terminal = receipt.terminal; }
  if (receipt.run !== config.orca_run || receipt.from !== config.coordinator || receipt.worktree !== `path:${config.worktree}` ||
      receipt.task !== pending.task || receipt.terminal !== pending.terminal || !receipt.dispatch) {
    fail(`dispatch receipt identity differs from pending ${pending.stage}: ${pending.dispatch_receipt}`);
  }
  const task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((entry: any) => entry.id === receipt.task);
  const dispatch = orca("orchestration", "dispatch-show", "--task", receipt.task).dispatch;
  if (!matchesOriginalDispatch(receipt, task, dispatch) ||
      !["dispatched", "completed", "failed"].includes(task.status)) fail(`original Orca Task/Dispatch differs from ${pending.dispatch_receipt}`);
  if (!confirmOriginalAgentTurn(pending.dispatch_receipt, receipt, task, pending.sent_at)) return false;
  pending.phase = "dispatched";
  writeJson(pendingFile, pending);
  console.log(JSON.stringify({ event: "dispatch_recovered", stage: pending.stage, task: pending.task }));
  return true;
}

// A recoverable document input problem, not failure of an already completed PR operation.
function finalSpecForIssue(current: State) {
  const spec = current.artifacts.spec;
  const final = spec && existsSync(spec.path) && (sha(readFileSync(spec.path)) === spec.sha256 ? spec :
    docsBegunFor(current.history ?? [], spec) && specWithStatus(runDir, spec) ? { ...spec, sha256: sha(readFileSync(spec.path)) } : undefined);
  if (!final) throw new FinalSpecInvalid("final iteration Spec is not the approved text plus a status-only appendix; " +
    `inspect ${spec?.path ?? "the missing Spec artifact"} against ${resolve(runDir, "accepted")}. ` +
    "Keep the completed PR Task and existing PR; have the coordinator resolve the document or the requirement change, then resume this same handoff. Do not recreate the PR or restart QA/CR for a documentation correction.");
  return final;
}

function acceptHandoff(config: Config, pending: Pending) {
  // Whether this hand-in started as a whole round: only then does a real-environment check bring every result up to date.
  const wholeAtStart = !loadScope();
  // Code the code review changed while fixing its findings: the real-environment check ran on the version before.
  let crFixed: { from: string; to: string; paths: string[] } | undefined;
  // A code review that passed on code the unit tests had not passed on, whose unit tests then failed: back to the fix.
  if (!pending.task || !pending.terminal || !pending.dispatch_receipt) fail(`pending ${pending.stage} lacks dispatch identity; inspect Orca before recovery`);
  const listed = orca("orchestration", "task-list", "--run", config.orca_run);
  const task = listed.tasks?.find((item: any) => item.id === pending.task);
  if (!task) fail(`Orca task ${pending.task} is missing; inspect dispatch ${pending.dispatch_receipt}`);
  if (task.status === "failed" || task.status === "blocked") {
    const controlledFailure = task.status === "failed" && ["unit_verify", "e2e_verify"].includes(pending.stage) && existsSync(pending.handoff);
    if (!controlledFailure) fail(`Orca task ${pending.task} ended ${task.status}; inspect it before retrying`);
  }
  if (task.status !== "completed" && task.status !== "failed") return false;
  let result: any;
  try { result = JSON.parse(task.result); } catch { fail(`Orca task ${pending.task} completed without a structured worker report`); }
  if (result.reportedBy !== pending.terminal || result.outcome !== (task.status === "failed" ? "failed" : "succeeded")) {
    fail(`Orca task ${pending.task} did not report ${task.status === "failed" ? "a controlled failure" : "success"} from expected terminal`);
  }
  if (answerHold(config, pending, true) === "rework") return true;
  const state = loadState();
  const retired = ["test_acceptance", "tr_recovery"].includes(pending.stage) && !runWorkflow(state).stages?.[pending.stage];
  if (state.stage !== pending.stage) {
    const migrated = [...(state.history ?? [])].reverse().find(item => item.from === pending.stage &&
      String(item.outcome).startsWith("retired_") && item.details?.task === pending.task);
    if (!migrated) fail(`state advanced from ${pending.stage} to ${state.stage}; inspect pending dispatch`);
    const archived = resolve(runDir, "handoffs", `accepted-retired-${pending.task}.json`);
    if (existsSync(pending.handoff) && !existsSync(archived)) writeJson(archived, { ...readHandoff(pending), accepted_at: new Date().toISOString(), dispatch_receipt: pending.dispatch_receipt });
    writeJson(pendingFile, { accepted: true, archived });
    return true;
  }
  if (!existsSync(pending.handoff)) sendBack(`the task finished without writing the handoff file ${pending.handoff}`);
  const handoff = readHandoff(pending);
  if (retired) {
    const allowed = pending.stage === "test_acceptance" ? ["pass", "supplement", "external_block"] : ["done"];
    if (!allowed.includes(handoff.outcome)) sendBack(`retired ${pending.stage} hand-in has invalid outcome ${handoff.outcome}`);
    const artifact = handoff.artifacts?.[pending.stage === "test_acceptance" ? "test_acceptance" : "tr_recovery_results"];
    if (typeof artifact !== "string") sendBack(`retired ${pending.stage} hand-in must include its historical report`);
    if (!existsSync(artifact)) sendBack(`retired ${pending.stage} hand-in artifact is missing: ${artifact}`);
    if (pending.stage === "tr_recovery") {
      if (typeof handoff.artifacts?.unit_results === "string") acceptWorkerTests(config, handoff.artifacts.unit_results);
    }
    controller("continue-retired-test", "--outcome", handoff.outcome, "--task", pending.task!, "--artifact", artifact);
    const archived = resolve(runDir, "handoffs", `accepted-retired-${pending.task}.json`);
    if (!existsSync(archived)) writeJson(archived, { ...handoff, accepted_at: new Date().toISOString(), dispatch_receipt: pending.dispatch_receipt });
    noteAcceptedTask(pending.task);
    writeJson(pendingFile, { accepted: true, archived });
    if (pending.stage === "tr_recovery") retainWorker(config, { ...pending, stage: "test_fix" });
    else closeReviewWorker(config, pending);
    console.log(JSON.stringify({ event: "retired_stage_accepted", stage: pending.stage, outcome: handoff.outcome, next: loadState().stage }));
    return true;
  }
  if (pending.stage === "e2e_verify" && handoff.outcome === "unavailable" && state.route !== "test_loop") {
    const scope = currentSkipScope(runDir, config.worktree);
    requireSkipAuthorization(runDir, "e2e_verify", scope);
  }
  if (pending.stage === "merge") return acceptMergeSync(config, pending);
  if (task.status === "failed" && (pending.stage === "unit_verify" && handoff.outcome !== "fail" ||
      pending.stage === "e2e_verify" && !["fail", "unavailable"].includes(handoff.outcome))) {
    sendBack(`the task was reported failed, but the handoff is not a test failure (outcome "${handoff.outcome}")`);
  }
  const stageOutputs = pending.stage === "unit_verify" ? ["unit_results"] : outputs[pending.stage] ?? [];
  const present = handoff.artifacts ?? {};
  if (task.status === "failed" && pending.stage === "e2e_verify" && !present.e2e_results) sendBack("a failed end-to-end test hand-in must include its test evidence as e2e_results");
  if (pending.stage === "implement" && existsSync(parallelFile)) {
    const plan = plannedPackages(config, state);
    if (!plan || !allPackagesComplete(plan, JSON.parse(readFileSync(parallelFile, "utf8")))) fail("integration handoff arrived before all parallel packages completed");
  }
  // The Issue and the PR link the Spec by its path in the repository, so it must be in the worktree; its author moves it.
  if (pending.stage === "spec" && handoff.outcome === "done" && typeof present.spec === "string") {
    const where = relative(config.worktree, resolve(present.spec));
    if (!where || where.startsWith("..") || isAbsolute(where)) sendBack(`the Spec must be inside the Git worktree ${config.worktree} (under docs/iterations/ when the project allows); move it there and hand in its new path`);
  }
  // The work-package block is checked when the Plan is handed in, so its author fixes it; after the Plan
  // review nobody can change the Plan any more.
  if (pending.stage === "plan" && handoff.outcome === "done" && typeof present.plan === "string" && existsSync(present.plan)) {
    try { parseWorkPackages(readFileSync(present.plan, "utf8"), config.worktree); }
    catch (error) { sendBack(`the Plan's workflow-work-packages block is not usable: ${(error as Error).message}`); }
  }
  // The same for the revised Plan of a requirement change: once the user approves it, implementation starts from
  // it directly. The accepted Plan's packages have run; a block copied unchanged would run them again.
  if (pending.stage === "change_proposal" && handoff.outcome === "done" && state.change_request && existsSync(state.change_request.plan)) {
    const revised = readFileSync(state.change_request.plan, "utf8");
    let packages: WorkPackages | null = null;
    try { packages = parseWorkPackages(revised, config.worktree); }
    catch (error) { sendBack(`the revised Plan's workflow-work-packages block is not usable: ${(error as Error).message}`); }
    // Compared as task lists, so the same block reformatted is still the same.
    const tasksOf = (wp: WorkPackages | null) => wp && JSON.stringify([...wp.tasks].sort((a, b) => a.id.localeCompare(b.id)));
    let accepted: string | null = null;
    try { accepted = state.artifacts.plan && existsSync(state.artifacts.plan.path) ? tasksOf(parseWorkPackages(readFileSync(state.artifacts.plan.path, "utf8"), config.worktree)) : null; } catch { /* nothing to compare */ }
    if (packages && accepted && tasksOf(packages) === accepted) {
      sendBack(`the revised Plan still holds the accepted Plan's workflow-work-packages block (${state.change_request.plan}); rewrite it for only the work this change adds, or remove it`);
    }
  }
  // A stage that does not write the accepted Spec or Plan must leave them as recorded: an edit would no longer be
  // what the user approved, and the stage gate (or a later stage reading them) would stop on it, blaming another
  // stage. Checked here, so it goes back to the worker that made it. Reviewers and a requirement change aside.
  // The Spec may have gained the docs stage's status section after its accepted text (workflow-spec.ts): that is not an edit.
  if (!reviewStages.includes(pending.stage) && !["change_proposal", "code_review", "unit_verify", "docs_update", "create_pr", "report"].includes(pending.stage)) {
    // Only from the docs stage on: before it, a section added to the Spec is an edit of what was approved.
    const appended = (name: string) => name === "spec" && !!state.artifacts.spec && docsBegunFor((state.history ?? []) as any, state.artifacts.spec as any) && specWithStatus(runDir, state.artifacts.spec);
    const edited = ["spec", "plan"].filter(name => !stageOutputs.includes(name) && state.artifacts[name] &&
      (!existsSync(state.artifacts[name].path) || sha(readFileSync(state.artifacts[name].path)) !== state.artifacts[name].sha256) && !appended(name));
    if (edited.length) sendBack(`the accepted ${edited.join(" and ")} changed (${edited.map(name => state.artifacts[name].path).join(", ")}); put back the accepted version ` +
      `(kept in ${resolve(runDir, "accepted")})${pending.stage === "docs_update" ? " and copy it into the repository instead of editing it; the Spec may only gain a section headed ## 最终状态 after its accepted text, defining no REQ or AC item" : ""}; ` +
      "if the requirement itself has to change, ask the coordinator instead of editing it");
  }
  if (pending.stage === "report" && handoff.outcome === "done" && typeof present.delivery === "string" && existsSync(present.delivery)) {
    const omitted = skipOmittedFromReport(present.delivery);
    if (omitted) sendBack(`the delivery report omitted the ${omitted.stage} ${omitted.status} result, its authorization source, evidence gap or prior evidence version; include the exact audit values before asking for merge approval`);
  }
  // A legacy in-flight unit Task still owns its hand-in; never rerun its command.
  if (pending.stage === "unit_verify") {
    if (typeof present.unit_results !== "string") sendBack("the legacy unit worker must supply its own test evidence; the runner no longer executes tests");
    if (handoff.outcome === "pass") acceptWorkerTests(config, present.unit_results);
  }
  if (["implement", "review_fix", "test_fix"].includes(pending.stage) && !["needs_user", "fail", "unavailable"].includes(handoff.outcome)) {
    if (typeof present.unit_results !== "string") sendBack("the R&D/repair handoff must supply unit_results with its own validation evidence");
    acceptWorkerTests(config, present.unit_results);
  }
  if (["code_review", "e2e_verify", "docs_update"].includes(pending.stage) && typeof present.unit_results === "string") acceptWorkerTests(config, present.unit_results);
  if (pending.stage === "tr_recovery") {
    if (typeof present.tr_recovery_results !== "string" || !existsSync(present.tr_recovery_results))
      sendBack("submit the recovery report closing the current TR gaps");
    try {
      verifyTRRecovery(present.tr_recovery_results, { trReport: state.artifacts.test_acceptance,
        tree: currentTree(config) ?? controller("tree-sha").trim(), worktree: config.worktree,
        unitResults: present.unit_results });
    } catch (error) { sendBack((error as Error).message); }
    if (typeof present.unit_results === "string") acceptWorkerTests(config, present.unit_results);
  }
  if (pending.stage === "test_acceptance" && ["pass", "supplement", "external_block"].includes(handoff.outcome)) {
    const rawPath = present.test_acceptance;
    let structured = false;
    try { structured = Array.isArray(JSON.parse(readFileSync(rawPath, "utf8")).gaps); } catch { /* old TR text contract */ }
    if (!structured && handoff.outcome === "supplement" && !pending.tr_recovery_contract) {
      const old = readFileSync(rawPath, "utf8");
      const extracted = judge<any>("Read the complete independent TR report below. Preserve all concrete acceptance gaps and required evidence; do not change its verdict or invent findings. Return {gaps:[{id: unique ID, kind: material|unit_test|scenario|product, description: concrete gap, required_evidence: what closes it}], summary: conclusion}. This is conversion of a legacy report for the original R&D owner's recovery Task, not another review.",
        { "legacy-tr-report": old }, readerAt(config));
      const converted = resolve(runDir, "reviews", `tr-legacy-${Date.now()}.json`);
      writeJson(converted, { ...extracted, outcome: handoff.outcome,
        reviewed_tree: pending.started_tree ?? currentTree(config) ?? controller("tree-sha").trim(),
        legacy_report: { path: rawPath, sha256: sha(old) } });
      present.test_acceptance = converted;
      structured = true;
    }
    if (pending.tr_recovery_contract || structured || state.artifacts.tr_recovery_results) {
      try {
        const report = readTRReport({ path: present.test_acceptance, sha256: sha(readFileSync(present.test_acceptance)) });
        if (report.outcome !== handoff.outcome) sendBack("the TR report and handoff disagree on the verdict");
        if (report.reviewed_tree !== (currentTree(config) ?? controller("tree-sha").trim()))
          sendBack("TR must independently verify the current delivery version");
      } catch (error) { sendBack((error as Error).message); }
    }
  }
  if (pending.stage === "code_review" && ["pass", "high_severity"].includes(handoff.outcome)) {
    // The worker ran cross-model-review. A provider without login or quota is recorded as unavailable
    // with its reason; one completed review is then enough, but never presented as two.
    if (typeof present.code_review !== "string" || !existsSync(present.code_review)) sendBack("the hand-in must list the code_review report file, and the file must exist");
    const review = readCodeReview([present.code_review, ...Object.values(present).filter(path => typeof path === "string" && path !== present.code_review) as string[]]);
    // Facts the gate checks itself: the runner counts the blocking findings, and each provider is either a
    // completed review whose raw output exists or unavailable with a reason.
    // The reviewer's own count stands only when it lists no findings; with a list, the runner counts it.
    // Only critical and high findings in code block; documents are the docs stage's (a fact: the file's path), and
    // medium or low findings are for the author to fix when worth it, never a reason for another round.
    let stated = 0;
    try { stated = Number(JSON.parse(readFileSync(present.code_review, "utf8")).blocking_count) || 0; } catch { /* no stated count */ }
    const rel = (file: string) => relative(config.worktree, resolve(config.worktree, file.replace(/:\d+(:\d+)?$/, "")));
    const inDocs = (item: { kind?: unknown }) => item.kind === "documentation";
    // A critical or high finding in code blocks wherever it is: outside a narrowed surface it means the surface missed it.
    const blocks = (item: { severity: string; file?: string }) => BLOCKING_SEVERITIES.includes(item.severity) && !inDocs(item);
    const counted = review.findings.filter(blocks).length;
    // The reviewer's own JSON is counted too, the same way, so a reading that dropped a finding cannot lower the count.
    let own = 0;
    try { const listed = JSON.parse(readFileSync(present.code_review, "utf8")).findings;
      if (Array.isArray(listed)) own = listed.map((item: any) => ({ ...item, severity: SEVERITIES.includes(String(item?.severity).toLowerCase()) ? String(item.severity).toLowerCase() : "high" })).filter(blocks).length; } catch { /* not plain JSON */ }
    const blocking = review.findings.length ? Math.max(counted, own) : Math.max(stated, own);
    if (pending.cr_self_fix && blocking > 0) sendBack("the CR loop still has critical/high findings; fix and re-review them in this shared R&D context before final handoff");
    // A narrowed review does not report again what earlier ones left open: those stay listed until a full review passes.
    // Files on the surface were reviewed again: their old findings give way to this round's (fixed ones drop out).
    let workerScope: any;
    try { workerScope = JSON.parse(readFileSync(present.code_review, "utf8")).review_scope; } catch { /* full legacy review */ }
    const surface = surfaceOf(loadState(), workerScope?.mode === "incremental" && Array.isArray(workerScope.files) ? workerScope.files : []);
    const keep = (file: string, items: any[]) => { let old: any[] = []; try { old = surface ? JSON.parse(readFileSync(file, "utf8")) : []; } catch { /* none */ }
      return [...old.filter((item: any) => !item.file || !surface!.files.includes(rel(String(item.file)))), ...items]; };
    // A blocking finding outside the surface widens it: the next narrowed review looks at that file again.
    const held = loadScope();
    if (surface && held && counted) {
      const widened = [...new Set([...held.files, ...review.findings.filter(blocks).map(item => item.file ? rel(String(item.file)) : "").filter(file => file && existsSync(resolve(config.worktree, file)))])];
      writeJson(scopeFile, { ...held, files: widened });
    }
    // Keep raw review evidence, but document comments are neither CR findings nor repair orders.
    writeJson(docFindingsFile, []);
    review.findings = review.findings.filter(item => !inDocs(item) && item.kind !== "documentation");
    writeJson(openFindingsFile, keep(openFindingsFile, review.findings.filter(item => !inDocs(item) && !blocks(item))));
    const completed: any[] = [], unavailable: Array<{ source: string; reason: string }> = [];
    for (const source of ["codex", "claude"]) {
      const item = review.reviews.find(entry => entry.source === source);
      if (item?.status === "completed") {
        // Worker handoffs and captured verdicts use different names for the same raw file.
        const evidence = typeof item.evidence === "string" ? item.evidence.trim() : "";
        const path = typeof item.path === "string" ? item.path.trim() : "";
        if (evidence && path && resolve(evidence) !== resolve(path))
          sendBack(`the ${source} review names two different raw output files in evidence and path`);
        const raw = evidence || path;
        if (raw && existsSync(raw) && statSync(raw).isFile()) {
          completed.push({ ...item, evidence: raw });
          continue;
        }
      }
      if (item?.status === "unavailable" && String(item.reason ?? "").trim()) unavailable.push({ source, reason: String(item.reason) });
      else sendBack(`the ${source} review must be completed with its raw output file, or unavailable with the reason`);
    }
    if (completed.length === 2 && sha(readFileSync(completed[0].evidence)) === sha(readFileSync(completed[1].evidence))) sendBack("the codex and claude reviews must each have their own raw output file (the two files are the same)");
    if (!completed.length) { markRedoable(pending, "no_review"); fail("no code review completed; both providers were unavailable. When one is available again, run resume --redo-reason for a new review"); }
    let reviewScope: any = { mode: "full" };
    if (workerScope?.mode === "incremental") {
      if (!surface || workerScope.base_tree !== surface.base || !Array.isArray(workerScope.files) ||
          !surface.files.every(path => workerScope.files.includes(path))) sendBack("incremental CR must cover the accepted baseline and every changed/affected path in its impact reading");
      const files = [...new Set(workerScope.files)] as string[];
      if (files.some(path => typeof path !== "string" || !path || isAbsolute(path) || relative(config.worktree, resolve(config.worktree, path)).startsWith(".."))) sendBack("the CR impact paths must belong to this worktree");
      if (completed.some(item => item.review_scope?.mode !== "incremental" || item.review_scope.base_tree !== surface.base ||
          !Array.isArray(item.review_scope.files) || JSON.stringify([...new Set(item.review_scope.files)].sort()) !== JSON.stringify([...files].sort())))
        sendBack("both completed reviewers must cover the same accepted baseline and impact files");
      reviewScope = { mode: "incremental", base_tree: surface.base, files, prior: surface.prior };
    } else {
      if (completed.some(item => item.review_scope !== undefined && item.review_scope?.mode !== "full"))
        sendBack("a full CR report cannot carry an explicitly incremental provider receipt");
      if (surface && (workerScope?.mode !== "full" || completed.some(item => item.review_scope?.mode !== "full")))
        sendBack("the impact review must identify its coverage, or each provider must explicitly record a full review fallback");
    }
    let reportPath = resolve(runDir, "reviews", `code-double-${Date.now()}.json`);
    const unitTested = existsSync(verifiedFile) ? JSON.parse(readFileSync(verifiedFile, "utf8")).unit_tree : undefined;
    // What the review read: the code when it was dispatched (a change made while it read is checked later, as any change after the review).
    const treeNow = currentTree(config);
    let workerReview: any, workerReviewBytes: Buffer | undefined;
    try { workerReviewBytes = readFileSync(present.code_review); workerReview = JSON.parse(workerReviewBytes.toString()); } catch { workerReview = {}; }
    const changedDuringReview = !!treeNow && !!pending.started_tree && codeChanges(config.worktree, pending.started_tree, treeNow,
      path => existsSync(resolve(config.worktree, path)) ? readFileSync(resolve(config.worktree, path)) : undefined).length > 0;
    const readTree = workerReview.review_tree ?? pending.started_tree ?? treeNow;
    if (changedDuringReview && !workerReview.review_tree) sendBack("CR repaired code but did not identify its final reviewed version");
    let followup;
    if (handoff.review_followup) {
      try {
        // Publish only a complete immutable snapshot. A stopped write cannot poison the content-addressed path.
        if (!workerReviewBytes) throw new Error("worker review summary is missing");
        const digest = sha(workerReviewBytes), receiptPath = resolve(runDir, "reviews", `worker-${digest}.json`);
        mkdirSync(dirname(receiptPath), { recursive: true });
        if (!existsSync(receiptPath)) {
          const temp = `${receiptPath}.${randomUUID()}.tmp`;
          try { writeFileSync(temp, workerReviewBytes, { flag: "wx" }); renameSync(temp, receiptPath); }
          finally { rmSync(temp, { force: true }); }
        }
        if (sha(readFileSync(receiptPath)) !== digest) throw new Error("archived worker review changed");
        followup = verifyReviewFollowup({ path: receiptPath, sha256: digest }, readTree,
          changedPaths(config.worktree, readTree, treeNow!), handoff.review_followup);
      }
      catch (error) { sendBack((error as Error).message); }
    }
    if (!followup && readTree && treeNow && !sameCode(config.worktree, readTree, treeNow)) sendBack("code changed after the final review; review the current delivery again in this Task (medium/low-only fixes may close with review_followup and affected self-checks)");
    // A mode whose later rounds are one reviewer's (workflow.yaml: code_review.later_rounds): after the first round by
    // both, the repairs are reviewed by one of them. The other's receipt then names the version it read in that first
    // round and says so; at least one completed provider must have read the final version.
    const oneLater = modeSetting(state, "code_review")?.later_rounds === "one_reviewer";
    const firstRoundOnly = (item: any) => oneLater && item.rounds === "first" && typeof item.review_tree === "string" && item.review_tree !== readTree &&
      !!pending.started_tree && item.review_tree === pending.started_tree;
    if (completed.some(firstRoundOnly) && !completed.some(item => item.review_tree === readTree)) sendBack("the repairs were reviewed by no provider: one completed provider must identify the final reviewed version");
    if (completed.some(item => !firstRoundOnly(item) && (item.review_tree !== undefined && item.review_tree !== readTree || (changedDuringReview || workerReview.review_tree) && item.review_tree !== readTree)))
      sendBack(oneLater ? 'every completed provider must identify the final reviewed version, or the version it read in the first round with "rounds": "first" (the version this task started from)' : "every completed provider must identify the same final reviewed version");
    if (changedDuringReview && readTree) crFixed = { from: pending.started_tree!, to: readTree, paths: codeChanges(config.worktree, pending.started_tree!, readTree,
      path => existsSync(resolve(config.worktree, path)) ? readFileSync(resolve(config.worktree, path)) : undefined) };
    // The digest binds the version the review read, so documents changed since leave it standing.
    const capturedReport = { diff_sha256: controller("diff-sha", ...(readTree ? ["--tree", readTree] : [])).trim(), review_tree: readTree, review_scope: reviewScope, unit_tree: unitTested, blocking_count: blocking, findings: review.findings,
      ...(followup ? { nonblocking_followup: followup, coverage_tree: treeNow } : {}),
      reviews: completed.map(item => ({ source: item.source, review_id: `${pending.task}:${item.source}`, path: item.evidence, sha256: sha(readFileSync(item.evidence)), review_tree: item.review_tree ?? readTree, ...(firstRoundOnly(item) ? { rounds: "first" } : {}), review_scope: item.review_scope ?? { mode: "full" } })),
      unavailable, worker_report: present.code_review, captured_by: "workflow-runner", at: new Date().toISOString() };
    const existing = state.artifacts.code_review;
    let replay = false;
    if (existing && existsSync(existing.path) && sha(readFileSync(existing.path)) === existing.sha256) {
      try {
        const previous = JSON.parse(readFileSync(existing.path, "utf8"));
        // A restart after record keeps this Task's immutable capture, including its original timestamp.
        const fields = ["diff_sha256", "review_tree", "review_scope", "blocking_count", "findings", "reviews", "unavailable", "worker_report", "captured_by", "nonblocking_followup", "coverage_tree"];
        replay = fields.every(key => JSON.stringify(previous[key]) === JSON.stringify((capturedReport as any)[key]));
        if (replay) reportPath = existing.path;
      } catch { /* a malformed prior capture cannot authorize replay */ }
    }
    if (!replay) writeJson(reportPath, capturedReport);
    present.code_review = reportPath;
    handoff.outcome = blocking === 0 ? "pass" : "high_severity";
    if (handoff.outcome === "pass") {
      const verified = loadVerified();
      const changes = loadScope()?.base && loadScope()?.files?.length ? verified.accepted_changes ?? [] : [];
      writeJson(verifiedFile, { ...verified, review_tree: followup ? treeNow : readTree, review_at: new Date().toISOString(),
        accepted_changes: followup ? [...changes, { stage: pending.stage, decision: "nonblocking_fixes_closed", ...followup }] : changes });
    }
  }
  if (pending.stage === "create_pr" && handoff.outcome === "done") {
    let claimed: any;
    try { claimed = JSON.parse(readFileSync(present.pr, "utf8")); } catch { sendBack("the pr artifact must be valid JSON with url and head_commit"); }
    const call = () => Bun.spawnSync(["gh", "pr", "view", String(claimed.url), "--json", "url,headRefOid,headRefName,state,body"], { cwd: config.worktree, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const problem = (raw: ReturnType<typeof call>) => githubReadFailure("cannot verify PR on GitHub", raw.stderr.toString().trim(), raw.exitedDueToTimeout ? "ETIMEDOUT" : undefined);
    let raw = call();
    if (!config.question_router_enabled || config.resident === false) {
      for (const wait of RETRY_WAITS_MS) {
        if (raw.exitCode === 0 || !(problem(raw) instanceof GitHubReadUnavailable)) break;
        Bun.sleepSync(wait); raw = call();
      }
    }
    // A private repository can return 404 for insufficient permissions. Keep the original hand-in;
    // an external read failure cannot authorize sending its author back or creating another Task.
    if (raw.exitCode !== 0) throw problem(raw);
    const actual = JSON.parse(raw.stdout.toString());
    const head = run(["git", "-C", config.worktree, "rev-parse", "HEAD"]);
    if (actual.url !== claimed.url || actual.headRefOid !== claimed.head_commit || actual.headRefOid !== head || actual.state !== "OPEN") sendBack("the pr artifact must match the open GitHub PR, and the PR head must be the current branch HEAD (push it)");
    const issue = artifactJson(loadState().artifacts.issue);
    if (issue?.url) { // none when the repository has Issues turned off
      const base = String(issue.url).replace(/\/issues\/\d+$/, "");
      if (!base || !String(actual.url).startsWith(`${base}/pull/`) || !new RegExp(`\\bCloses #${issue.number}\\b`, "i").test(String(actual.body ?? ""))) {
        sendBack(`the PR must belong to the linked Issue's repository and its body must include Closes #${issue.number}`);
      }
    }
  }
  // Anything beyond what this stage hands in is left out, not a reason to stop the Run: a fixer listing the
  // implementation notes it updated is common, and the runner records those notes itself each round.
  const extra = Object.keys(present).filter(key => !stageOutputs.includes(key) &&
    !(key === "unit_results" && ["code_review", "e2e_verify", "tr_recovery", "docs_update"].includes(pending.stage)) && !(key === "delivery" && pending.stage === "create_pr"));
  if (extra.length) console.log(JSON.stringify({ event: "ignored_artifacts", stage: pending.stage, keys: extra }));
  // Validate before recording the PR artifact: an unresolved document must not mutate the
  // state version on every resident retry. Recheck immediately before the Issue write below.
  if (pending.stage === "create_pr" && handoff.outcome === "done" && artifactJson(loadState().artifacts.issue)?.url) finalSpecForIssue(loadState());
  for (const key of stageOutputs) {
    if (handoff.outcome !== "pass" && handoff.outcome !== "done" && !reviewStages.includes(pending.stage) && !present[key]) continue;
    if (!present[key]) sendBack(`the handoff must list the artifact ${key}`);
    if (!existsSync(present[key])) sendBack(`the artifact ${key} is not on disk: ${present[key]}`);
    const reviewerArgs = reviewStages.includes(pending.stage)
      ? ["--reviewer", pending.terminal, ...(pending.model ? ["--model", pending.model] : [])] : [];
    // An author can fix an artifact the controller refuses; a review that cannot be recorded (its inputs
    // changed) is not the reviewer's to fix, so that stops.
    try { controller("record", "--artifact", key, "--file", present[key], ...reviewerArgs); }
    catch (error) {
      if (reviewerArgs.length) {
        // The reviewed input is no longer the recorded version: this verdict is about something else.
        fail(`${pending.stage} could not be recorded: ${(error as Error).message.slice(0, 400)}. Find out what changed; to go on, ` +
          `run resume --back-to STAGE --reason "why" (the author's stage to record the current version, then it is reviewed again); reviewed versions are kept in ${resolve(runDir, "accepted")}`);
      }
      if (!["spec", "plan", "implement", "docs_update", "change_proposal"].includes(pending.stage)) throw error;
      sendBack(`the artifact ${key} was not accepted: ${(error as Error).message.slice(0, 500)}`);
    }
  }
  if (pending.stage === "create_pr" && handoff.outcome === "done") {
    const current = loadState();
    const original = artifactJson(current.artifacts.issue);
    if (original?.url) {
      // The Spec as delivered: the accepted one, or with the docs stage's status section appended.
      const final = finalSpecForIssue(current);
      const pr = JSON.parse(readFileSync(present.pr, "utf8"));
      const refreshed = ensureLinkedIssue({ runId: current.run_id, request: current.request, specPath: final.path,
        specSha: final.sha256, acceptedSpecSha: current.artifacts.spec.sha256, relatedPr: pr.url,
        expectedUrl: original.url, existingUrl: config.issue_url, worktree: config.worktree,
        artifactPath: resolve(runDir, "delivery", "issue-final.json") });
      console.log(JSON.stringify({ event: "issue_finalized", url: refreshed.url, pr: pr.url }));
    }
  }
  if (pending.stage === "plan_review" && handoff.outcome === "pass") {
    const current = loadState();
    try { parseWorkPackages(readFileSync(current.artifacts.plan.path, "utf8"), config.worktree); }
    catch (error) { fail(`${(error as Error).message}; the Plan passed review but its work packages cannot be used: run resume --back-to plan --reason "fix the work-package block: …"`); }
  }
  const moreReviewers = reviewStages.includes(pending.stage) && handoff.outcome === "pass"
    ? reviewSettings(config, loadState(), pending.stage, (outputs[pending.stage] ?? [])[0] ?? pending.stage) : undefined;
  if (moreReviewers && moreReviewers.completed < moreReviewers.minimum) {
    const archived = resolve(runDir, "handoffs", `accepted-${Date.now()}-${pending.stage}.json`);
    writeJson(archived, { ...handoff, accepted_at: new Date().toISOString(), dispatch_receipt: pending.dispatch_receipt });
  noteAcceptedTask(pending.task);
    writeJson(pendingFile, { accepted: true, archived });
    retainWorker(config, pending);
    clearSendBacks(pending.stage);
    console.log(JSON.stringify({ event: "review_more", stage: pending.stage, completed: moreReviewers.completed, required: moreReviewers.minimum }));
    return true;
  }
  let questionFile: string | undefined;
  if (["spec", "plan"].includes(pending.stage) && handoff.outcome === "needs_user") {
    // The question's shape is not a rule: plain-text options become labels, an impact is optional. Only a
    // question the user cannot answer (none, or fewer than two choices) goes back.
    const raw = typeof handoff.question === "string" ? { question: handoff.question, options: handoff.options } : handoff.question ?? {};
    const options = (Array.isArray(raw.options) ? raw.options : []).map((option: any) => typeof option === "string" ? { label: option.trim() }
      : typeof option?.label === "string" ? { label: option.label.trim(), ...(typeof option.impact === "string" && option.impact.trim() ? { impact: option.impact.trim() } : {}) } : undefined)
      .filter((option: any) => option?.label);
    if (typeof raw.question !== "string" || !raw.question.trim() || options.length < 2) {
      sendBack(`a ${pending.stage} needs_user hand-in needs "question": {"question": "...", "options": [...]} with a question and at least two options`);
    }
    questionFile = resolve(runDir, "clarifications", `${pending.stage}-${pending.task}.json`);
    if (!existsSync(questionFile)) writeJson(questionFile, { question: raw.question.trim(), options });
  }
  // Resolve delegated impact judgments before committing a phase transition, so a clarification can resume this same handoff.
  // A report correction does not add a new repair. Keep the existing scope and its still-pending checks/review;
  // only actual input changes (or a legacy Task without a provable start) need another cumulative reach reading.
  // Implementation/integration and review repairs retain their original scope accounting.
  if (pending.stage === "test_fix" && (!pending.started_tree || !sameCode(config.worktree, pending.started_tree, currentTree(config) ?? "")) ||
      ["review_fix", "implement"].includes(pending.stage) && loadScope()) {
    recordFixScope(config, loadState());
    // If a later gate rejects the report, this scope reading already accounts for the current repair inputs.
    if (pending.stage === "test_fix") pending.started_tree = currentTree(config);
  }
  // A stage gate that refuses what an author handed in goes back to that author, as a refused record does; a
  // reviewer's or the runner's own stage still stops.
  try {
    if (pending.stage === "unit_verify") {
      if (handoff.outcome !== "pass") sendBack("the old unit Task did not pass; its author must complete the test/fix loop and submit actual evidence");
      controller("continue-legacy-unit");
    } else controller("transition", "--outcome", handoff.outcome, ...(questionFile ? ["--question-file", questionFile] : []));
  }
  catch (error) {
    if (!["spec", "plan", "implement", "review_fix", "e2e_verify", "test_fix", "tr_recovery", "docs_update", "create_pr", "change_proposal"].includes(pending.stage)) throw error;
    sendBack(`the hand-in did not pass the ${pending.stage} gate: ${(error as Error).message.slice(0, 400)}`);
  }
  clearSendBacks(pending.stage);
  if (pending.stage === "test_acceptance" && handoff.outcome === "pass" && state.artifacts.tr_recovery_results) {
    const entry = state.artifacts.tr_recovery_results;
    const report = JSON.parse(readFileSync(entry.path, "utf8"));
    const verified = loadVerified(), verdict = readTRReport({ path: present.test_acceptance, sha256: sha(readFileSync(present.test_acceptance)) });
    if (verdict.reviewed_tree === report.tree_sha256) {
      verified.tr_recovery = { tree: report.tree_sha256,
        recovery_path: entry.path, recovery_sha256: entry.sha256,
        tr_path: present.test_acceptance, tr_sha256: sha(readFileSync(present.test_acceptance)),
        at: new Date().toISOString() };
    } else delete verified.tr_recovery;
    writeJson(verifiedFile, verified);
  }
  if (pending.stage === "code_review" && handoff.outcome === "pass") rmSync(carriedReviewsFile, { force: true });
  if (pending.stage === "code_review" && handoff.outcome === "pass" && crFixed?.paths.length && Array.isArray(handoff.real_env_recheck) && handoff.real_env_recheck.length)
    askAboutCrFixes(crFixed, handoff.real_env_recheck.map(String));
  // A fix that changed code reads the round's reach again (a review fix inside a scoped round adds to it).
  if (pending.stage === "create_pr") { rmSync(scopeFile, { force: true }); rmSync(wholeRoundFile, { force: true }); }
  // The documents as they passed review: a later round's docs review covers only what changed in them since.
  if (pending.stage === "docs_review" && handoff.outcome === "pass" && loadState().stage !== "docs_review") writeJson(verifiedFile, { ...loadVerified(), docs_tree: currentTree(config), docs_at: new Date().toISOString() });
  // A real-environment check run on the whole round (no narrowed reach) brings every result up to this code.
  if (pending.stage === "e2e_verify" && ["pass", "fail"].includes(handoff.outcome) && wholeAtStart && !loadScope()) rmSync(wholeRoundFile, { force: true });
  const archived = resolve(runDir, "handoffs", `accepted-${Date.now()}-${pending.stage}.json`);
  writeJson(archived, { ...handoff, accepted_at: new Date().toISOString(), dispatch_receipt: pending.dispatch_receipt });
  noteAcceptedTask(pending.task);
  writeJson(pendingFile, { accepted: true, archived });
  // Late answers were applied by this accepted redo; later dispatches of the stage do not redo it again.
  if (loadLateAnswers().some(item => item.stage === pending.stage)) writeJson(lateAnswersFile, loadLateAnswers().filter(item => item.stage !== pending.stage));
  retainWorker(config, pending);
  for (const role of rolesReleasedAfter(runWorkflow(loadState()), pending.stage, handoff.outcome)) releaseAuthor(config, role);
  // A blocked Run is a pause: its workers stay for when it goes on. Only an ended Run lets them go.
  if (["complete", "cancelled"].includes(loadState().stage)) for (const retained of Object.keys(loadAuthors())) releaseAuthor(config, retained);
  console.log(JSON.stringify({ event: "accepted", stage: pending.stage, outcome: handoff.outcome, next: loadState().stage }));
  if (pending.stage === "create_pr" && handoff.outcome === "done") acceptReportWithPr(config, present.delivery);
  if (!(pending as any).carried_from) noteCarriedHandIn(config, pending);
  return true;
}
// A skipped or carried step the delivery report does not name with its exact audit values, if any.
const skipOmittedFromReport = (report: string) => { const body = readFileSync(report, "utf8"); return listSkipResults(runDir).find(item =>
  ![item.stage, item.status, skipAuthorizationSource(item.authorization).source_id, item.gap, ...(item.prior_evidence ? [item.prior_evidence.sha256] : [])].every(value => body.includes(value))); };
// The delivery report handed in together with the PR settles the report step without another dispatch. Anything
// short of that leaves the step to be dispatched on its own, as it always was: no report; one that leaves out a
// skipped step, or a file of a change let through without the full checks (checking the PR may let one through after
// the report was written; whenever it was recorded, the report the user decides on must name it); or the coordinator
// asked to stop before the report or planned to skip it, which the runner acts on when it finds the Run at that step.
function acceptReportWithPr(config: Config, report: unknown) {
  const state = loadState(), workflow = runWorkflow(state);
  if (state.stage !== "report" || !reportComesWithPr(workflow) || typeof report !== "string" || !existsSync(report)) return;
  const body = readFileSync(report, "utf8");
  let held = false;
  try { const scheduled = JSON.parse(readFileSync(coordinatorStageHoldFile, "utf8")); held = scheduled.status === "pending" && scheduled.target_stage === "report"; } catch { /* none scheduled */ }
  const why = held ? "the coordinator asked to stop before the report"
    : (state as any).skip_intents?.some((item: any) => item.remaining?.includes("report")) ? "a skip is planned for the report"
    : !acceptedChanges().every(change => change.paths.every(path => body.includes(path))) ? "it does not name every file of the changes let through without the full checks"
    : skipOmittedFromReport(report) ? "it leaves out a skipped or carried step" : "";
  if (!why) {
    try {
      controller("record", "--artifact", "delivery", "--file", report);
      controller("transition", "--outcome", "done");
    } catch (error) { console.log(JSON.stringify({ event: "report_with_pr_not_used", why: (error as Error).message.slice(0, 300) })); return; }
    {
      writeJson(resolve(runDir, "handoffs", `accepted-${Date.now()}-report.json`), { stage: "report", outcome: "done", artifacts: { delivery: report }, with: "create_pr", accepted_at: new Date().toISOString() });
      for (const role of rolesReleasedAfter(workflow, "report", "done")) releaseAuthor(config, role);
      console.log(JSON.stringify({ event: "accepted", stage: "report", outcome: "done", next: loadState().stage, with: "create_pr" }));
      return;
    }
  }
  console.log(JSON.stringify({ event: "report_with_pr_not_used", why }));
}

// Where a judging agent reads: in the worktree, with the Run's own files (Spec, Plan, hand-ins, logs) readable too.
const readerAt = (config: Config, timeoutMs?: number) => ({ cwd: config.worktree, dirs: [runDir], ...(timeoutMs ? { timeoutMs } : {}) });
// Findings of the latest code review that do not block: about documents (for the docs stage) and medium or low ones
// in code (for whoever changes the code next to fix when worth it, and for the delivery report).
const docFindingsFile = resolve(runDir, "reviews", "doc-findings.json");
const openFindingsFile = resolve(runDir, "reviews", "open-findings.json");
const findingsNote = (file: string) => { try { const items = JSON.parse(readFileSync(file, "utf8")); return Array.isArray(items) && items.length ? file : ""; } catch { return ""; } };
// The scope of a round after a bug fix or a requirement change: which acceptance criteria and modules it can
// touch and whether the project documents need to change, read by an outside agent from exact facts. The stages
// after it check that part afresh and carry the rest; no scope (no reading, or nothing narrower) means all of it.
const scopeFile = resolve(runDir, "scope.json");
// files: the impact surface the code review covers (the changed files and the code they touch or that relies on
// them); base: the last code that passed a full review, which that review compares with.
type Scope = { reason: string; acs: string[]; modules: string[]; docs: boolean; why: string; paths: string[]; files: string[]; base?: string; previous: Record<string, string>; key: string; at: string };
// Once the round is no longer narrowed, it stays whole until a full real-environment check has run on the code:
// a later fix or change may not narrow it again on results older than that.
const wholeRoundFile = resolve(runDir, "whole-round-pending.json");
function wholeRound(reason: string, why: string) {
  rmSync(scopeFile, { force: true });
  writeJson(wholeRoundFile, { reason, why, at: new Date().toISOString() });
  console.log(JSON.stringify({ event: "scope_whole_round", reason, why }));
}
const loadScope = (): Scope | undefined => { try { return existsSync(scopeFile) ? JSON.parse(readFileSync(scopeFile, "utf8")) : undefined; } catch { return undefined; } };
const specAcs = (state: State) => { try { return [...new Set(readFileSync(state.artifacts.spec.path, "utf8").match(/\bAC-\d+\b/g) ?? [])]; } catch { return []; } };
type Reach = { all?: boolean; acs?: unknown; modules?: unknown; files?: unknown; docs?: unknown; reason?: unknown; read?: unknown };
// What the reader is asked about a change's reach, and the shape of its answer.
const reachQuestion = (known: string[], codeChanged: boolean) => `Say which of the Spec's acceptance criteria (${known.join(", ")}) and which modules it can affect, and whether the project's functional spec or design doc ` +
  "must change. Include every AC it could plausibly affect; when unsure, include it. The stages after this check those afresh and carry the rest from the previous round. " +
  "List too the impact surface the code review is to cover, as file paths in the repository (read the code to find them): relevant changed files and every file whose behaviour " +
  "they can change, such as code that calls them, that they call, or that shares state, data, configuration or a contract with them. Explain why any excluded changed file does not affect this verification" +
  (codeChanged ? "" : ", and code written before this change that relies on something the change alters (when a step runs, what must finish first, what counts as done)") + ". ";
const REACH_ANSWER = '{"acs": ["AC-1"], "modules": ["name"], "files": ["path"], "docs": true|false, "reason": "one sentence"}, or {"all": true, "reason": "..."} when it cannot be narrowed';
// given: the reach the reader already answered in the same reading that said the change needs checking again.
function recordScope(config: Config, state: State, reason: string, key: string, what: string, material: Record<string, string>, paths: string[], previous: Record<string, string>, base?: string, given?: Reach) {
  const omitted = activeDevelopmentProfile(runWorkflow(state), state as any).omit_stages;
  if (["code_review", "e2e_verify", "docs_review"].every(stage => omitted.includes(stage))) {
    rmSync(scopeFile, { force: true });
    console.log(JSON.stringify({ event: "scope_not_needed", reason, development_mode: (state as any).development_mode }));
    return;
  }
  const known = specAcs(state);
  // The decision point reach (workflow.yaml): narrowed, or the whole round.
  const point = decisionPoint(runWorkflow(state), undefined, "reach");
  const validateReach = (raw: Reach | undefined, answer: string) => {
    if (point.answers[answer] === "narrow" && (!raw || raw.all === true || !Array.isArray(raw.acs) || typeof raw.docs !== "boolean"))
      throw new AgentDecisionUnavailable("narrowed scope needs its acceptance criteria and document impact; supplement the reading instead of rerunning the whole round", raw);
  };
  const read = given ? { action: point.answers[given.all === true ? "all" : "narrowed"], raw: given, reason: String(given.reason ?? "") }
    : decide<Reach>(point, `${what} ${reachQuestion(known, paths.length > 0)}Answer ${REACH_ANSWER}.`, material, readerAt(config),
      { answerOf: raw => raw.all === true ? "all" : Array.isArray(raw.acs) && typeof raw.docs === "boolean" ? "narrowed" : undefined,
        validate: validateReach, ...(paths.length ? { mustRead: paths } : {}) });
  if (given) validateReach(given, given.all === true ? "all" : "narrowed");
  // Only the agent's explicit whole-round choice selects that route.
  const reading: Reach = read.action === "narrow" && read.raw ? read.raw : { all: true, reason: read.reason };
  const acs = Array.isArray(reading.acs) ? [...new Set(reading.acs.map(String).filter(ac => known.includes(ac)))] : [];
  // Preserve the agent's scope, including a legitimate empty set of affected criteria.
  if (reading.all === true) {
    wholeRound(reason, String(reading.reason ?? ""));
    return;
  }
  // A verdict is carried only when that stage's latest verdict was a pass; a review that found problems is no result.
  const stageOf: Record<string, string> = { code_review: "code_review", docs_review: "docs_review" };
  previous = Object.fromEntries(Object.entries(previous).filter(([key]) => !stageOf[key] || [...state.history].reverse().find(entry => entry.from === stageOf[key])?.outcome === "pass"));
  const earlier = loadScope();
  // A later fix within a round already scoped adds to what is left to check there; what may be carried is always
  // what the current state holds (the latest passing results), never an older round's.
  const merged = earlier && earlier.key !== key ? earlier : undefined;
  // Keep the Agent's chosen impact surface; changed paths are recorded separately as facts.
  // No list named means no narrowed review: the code review covers the whole change.
  // Deleted files remain valid review paths. Validate repository ownership, not current disk existence.
  const listed = Array.isArray(reading.files) && reading.files.length ? reading.files.map(String).map(file => relative(config.worktree, resolve(config.worktree, file))) : [];
  const named = listed.length && listed.every(file => file !== ".." && !file.startsWith("../")) ? listed : undefined;
  // A requirement change in the round keeps it a change round: the review is told the requirement moved.
  const scope: Scope = { reason: merged?.reason === "change" || reason === "change" ? "change" : merged?.reason ?? reason, key, acs: [...new Set([...(merged?.acs ?? []), ...acs])], docs: reading.docs || !!merged?.docs,
    files: named && (!merged || merged.files?.length) ? [...new Set([...(merged?.files ?? []), ...named])] : [], base: merged?.base ?? base,
    modules: [...new Set([...(merged?.modules ?? []), ...(Array.isArray(reading.modules) ? reading.modules.map(String) : [])])],
    why: String(reading.reason ?? ""), paths: [...new Set([...(merged?.paths ?? []), ...paths])], previous, at: new Date().toISOString() };
  writeJson(scopeFile, scope);
  rmSync(wholeRoundFile, { force: true });
  console.log(JSON.stringify({ event: "scope_recorded", reason, acs: scope.acs, modules: scope.modules, files: scope.files.length, docs: scope.docs }));
}
// The documents as they last passed review (docs_tree in verified-trees.json; Runs from before kept it in
// docs-reviewed.json), and which of them changed since (facts: their paths and a Git tree). No record: undefined.
const docsReviewedFile = resolve(runDir, "docs-reviewed.json");
function docsChangedSinceReview(state: State): { base: string; tree: string; files: string[] } | undefined {
  let base: string | undefined = loadVerified().docs_tree;
  if (!base) try { base = JSON.parse(readFileSync(docsReviewedFile, "utf8")).tree; } catch { return undefined; }
  if (!base) return undefined;
  const wt = config_worktree(state);
  try {
    const tree = worktreeTree(wt, runDir);
    // Every document-like file that changed, wherever it is (a README in a package, AGENTS.md): the docs stage may update any.
    const files = changedPaths(wt, base, tree);
    return { base, tree, files };
  } catch { return undefined; }
}
const docsSinceReview = (state: State) => { const changed = docsChangedSinceReview(state); return changed?.files.length ? changed : undefined; };
// What this round works on, from the fix through document update (applied since documents last completed): bugs, and changes
// the user asked to land directly (kind change), each in the words they were given.
function loopItems(state: State) {
  const passed = [...state.history].reverse().find(entry => entry.from === "docs_update" && entry.outcome === "done")?.at ?? "";
  const items = (state.bugs ?? []).filter((bug: any) => bug.applied_at && bug.applied_at >= passed);
  return { bugs: items.filter((item: any) => item.kind !== "change").map(item => item.text), changes: items.filter((item: any) => item.kind === "change").map(item => item.text) };
}
const loopBugs = (state: State) => [...loopItems(state).bugs, ...loopItems(state).changes];
// Every change the user asked to land directly in this Run (the report names them), and those since the documents last
// passed review (the docs stage records them; neither carrying the documents nor skipping their review may pass them by).
const landedChanges = (state: State) => (state.bugs ?? []).filter((bug: any) => bug.kind === "change" && bug.applied_at).map(bug => bug.text);
const landedSinceDocs = (state: State) => { const since = String(loadVerified().docs_at ?? "");
  return (state.bugs ?? []).filter((bug: any) => bug.kind === "change" && bug.applied_at && bug.applied_at > since).map(bug => bug.text); };
const LANDED = "These changes the user asked to land directly, in their own words (not in the accepted Spec or Plan)";
const SUPERSEDES = "The accepted Spec does not list them yet (the docs stage records them after testing). Where one differs from a Spec requirement or acceptance criterion, the user's words win: " +
  "check that criterion as they say, and behaviour that follows them is not a failure, a gap or work beyond the Spec.";
const REPORTED = "These bugs were reported (by the user, in their own words, or by a failed PR check)";
// What the test-fix worker is told about the bugs and changes and the loop it works in.
function testLoopTask(state: State) {
  const { bugs, changes } = loopItems(state);
  return (bugs.length ? `${REPORTED}: ${JSON.stringify(bugs)}. Fix them. ` : "") +
    (changes.length ? `${LANDED}: ${JSON.stringify(changes)}. Implement them as the user described, with tests, on top of the code as it is. ` : "") +
    "This is the test loop: complete affected tests yourself, then verify the failed and affected real-environment scenarios until they pass; the code review comes once after that. " +
    "What the user says during testing (answers to questions, advice on how to fix) is part of this fix, not a requirement change" +
    (changes.length ? "; the changes above are the user's to land here, so build them without asking. Ask the coordinator only about anything beyond them." :
      "; only if the accepted Spec itself must change (a requirement added, removed or meaning something else) ask the coordinator.");
}
// A repeated review may combine a verified accepted baseline with its independently read impact.
// Missing provenance cannot establish an incremental baseline; the Agent owns the impact surface.
function surfaceOf(state: State, expandedFiles: string[] = []): { files: string[]; tree: string; base: string; prior: { path: string; sha256: string; tree: string } } | undefined {
  const scope = loadScope(), current = state.artifacts.code_review;
  const accepted = (state as any).accepted_code_review;
  const pendingPrior = (current as any)?.prior_review;
  const entry = accepted && current && (current.path === accepted.path && current.sha256 === accepted.sha256 ||
    pendingPrior?.path === accepted.path && pendingPrior.sha256 === accepted.sha256 &&
    pendingPrior.tree === accepted.tree && pendingPrior.history_index === accepted.history_index) ? accepted : undefined;
  if (!accepted || !entry || !scope?.base || !acceptedReviewBase(config_worktree(state), accepted.tree, scope.base, reviewCarryFile, mainSyncFile) ||
      (state.history ?? [])[accepted.history_index]?.from !== "code_review" ||
      (state.history ?? [])[accepted.history_index]?.outcome !== "pass") return undefined;
  if (!scope?.base || !scope.files?.length || !entry || scope.previous?.code_review !== entry.path ||
      [...(state.history ?? [])].reverse().find(item => item.from === "code_review")?.outcome !== "pass") return undefined;
  try {
    const prior = readAcceptedReview(entry.path, entry.sha256);
    if (prior.blocking_count !== 0 || reviewCoverageTree(prior) !== accepted.tree || !Array.isArray(prior.reviews) || !prior.reviews.length ||
        prior.reviews.some((item: any) => !item.path || !existsSync(item.path) || sha(readFileSync(item.path)) !== item.sha256)) return undefined;
    const wt = config_worktree(state), tree = worktreeTree(wt, runDir);
    const files = [...new Set([...scope.files, ...expandedFiles])];
    if (files.some(path => !path || isAbsolute(path) || relative(wt, resolve(wt, path)).startsWith(".."))) return undefined;
    return { files, tree, base: scope.base, prior: { path: entry.path, sha256: entry.sha256, tree: accepted.tree } };
  } catch { return undefined; }
}
// The code of the newest full code review that passed (its report keeps it), or nothing.
function lastReviewedTree(): string | undefined {
  const reviews = resolve(runDir, "reviews");
  if (!existsSync(reviews)) return undefined;
  for (const name of readdirSync(reviews).filter(name => /^code-double-\d+\.json$/.test(name)).sort().reverse()) {
    try { const report = JSON.parse(readFileSync(resolve(reviews, name), "utf8")); if (report.blocking_count === 0 && report.review_tree) return reviewCoverageTree(report); } catch { /* next */ }
  }
  return undefined;
}
// After a bug fix (test_fix) that changed code: the fix's diff, the Spec's ACs and the failed check are the facts.
// Only what an earlier round really has: a passed code review (the reviewed tree), and whatever results exist.
// Results from before an approved requirement change still count for the criteria it leaves alone (not its code
// review, which judged the old Spec); this round's own results take their place once there are any.
function earlierResults(state: State, currentQaResults?: string): Record<string, string> {
  const beforeChange = Object.fromEntries(Object.entries((state as any).previous_artifacts ?? {}).filter(([key]) => ["e2e_results", "docs_review"].includes(key))) as Record<string, string>;
  return { ...beforeChange, ...Object.fromEntries(["code_review", "e2e_results", "docs_review"].filter(key => state.artifacts[key]).map(key => [key, state.artifacts[key].path])),
    ...(currentQaResults && existsSync(currentQaResults) ? { e2e_results: currentQaResults } : {}) };
}
// What a reach is read against besides the diff: the reported bugs, the Spec and the latest check's evidence.
const reachContext = (state: State, previous: Record<string, string>): Record<string, string> => ({
  ...(loopBugs(state).length ? { "the bugs and changes the user reported (not a changed file)": JSON.stringify(loopBugs(state)) } : {}),
  ...(state.artifacts.spec && existsSync(state.artifacts.spec.path) ? { "the Spec (not a changed file)": readFileSync(state.artifacts.spec.path, "utf8") } : {}),
  ...(previous.e2e_results && existsSync(previous.e2e_results) ? { "the latest check's evidence (not a changed file)": readFileSync(previous.e2e_results, "utf8") } : {}) });
// A reach already read together with what the change needs: it counts only for exactly that change (same versions, same files).
type ReadReach = { base: string; tree: string; paths: string[]; reach: Reach };
function recordFixScope(config: Config, state: State, currentQaResults?: string, given?: ReadReach) {
  const verified = existsSync(verifiedFile) ? JSON.parse(readFileSync(verifiedFile, "utf8")) : {};
  // The last code that passed a full review: the one recorded, else (the unit tests record only theirs) the
  // newest passing review report's. With neither, the change since cannot be told: the whole round.
  const base: string | undefined = verified.review_tree ?? lastReviewedTree();
  const tree = currentTree(config);
  if (!base || !tree) {
    if (loadScope()) wholeRound("bug_fix", "no reviewed version to compare the change with");
    return;
  }
  const readAt = (path: string) => existsSync(resolve(config.worktree, path)) ? readFileSync(resolve(config.worktree, path)) : undefined;
  const paths = codeChanges(config.worktree, base, tree, readAt);
  if (!paths.length) return;
  const diffs = diffsReadInFull(config.worktree, base, tree, paths, "the fixed version") ?? {
    binary_changes: JSON.stringify({ paths, base_tree: base, delivery_tree: tree,
      instruction: "Some files are binary. Inspect their role and surrounding dependencies before deciding the impact; a binary format alone does not imply a whole round." }),
  };
  const previous = earlierResults(state, currentQaResults);
  const same = given && given.base === base && given.tree === tree && given.paths.length === paths.length && paths.every(path => given.paths.includes(path));
  recordScope(config, state, "bug_fix", `fix-${Date.now()}`, "Code was changed after the last passed code review (a fix of a bug the real-environment check found, or more work in a round already narrowed); the diff is below, with the Spec and the latest check's evidence.",
    { ...diffs, ...reachContext(state, previous) }, paths, previous, base, same ? given.reach : undefined);
}
// After a requirement change was approved: the change's words, the proposal and the Spec as changed are the facts.
function ensureChangeScope(config: Config, state: State) {
  const at = state.history.map(entry => entry.from).lastIndexOf("change_approval");
  if (at < 0 || state.history[at].outcome === "change_rejected" || !state.artifacts.change_proposal) return;
  const key = `change-${at}`;
  if (loadScope()?.key === key || existsSync(resolve(runDir, `${key}.scoped`))) return;
  // Not the code review from before the change: it judged the old Spec.
  const previous = Object.fromEntries(Object.entries((state as any).previous_artifacts ?? {}).filter(([name]) => name !== "code_review")) as Record<string, string>;
  recordScope(config, state, "change", key, "The requirement was changed during the work; the user's words, the approved change proposal and the Spec as changed are below.",
    { change: JSON.stringify(approvedChanges(state).map(change => change.text)), proposal: readFileSync(state.artifacts.change_proposal.path, "utf8"), spec: readFileSync(state.artifacts.spec.path, "utf8") }, [], previous, lastReviewedTree());
  writeFileSync(resolve(runDir, `${key}.scoped`), new Date().toISOString());
}
function scopeTask(state: State, stage: string) {
  // Coverage combines the accepted prior review and fresh impact review; QA/TR carry applicable evidence.
  const scope = loadScope();
  if (!scope) return "";
  const what = scope.reason === "bug_fix" ? "a bug fix" : "a requirement change";
  const focus = `acceptance criteria ${scope.acs.join(", ")}${scope.modules.length ? `, modules ${scope.modules.join(", ")}` : ""}${!scope.paths.length ? "" : scope.paths.length <= 30 ? `, files ${scope.paths.join(", ")}`
    // A long list goes by reference: the task text travels as one command-line argument, which has a size limit.
    : `, ${scope.paths.length} changed files (all of them listed under "paths" in ${scopeFile})`}`;
  const carried = (key: string) => scope.previous[key] ? ` (the previous round's: ${scope.previous[key]})` : "";
  const surface = stage === "code_review" ? surfaceOf(state) : undefined;
  const docsChanged = stage === "docs_review" ? docsSinceReview(state) : undefined;
  return ({
    // Depth goes to the reach only where an earlier round really passed the rest; otherwise the stage does it all.
    // With an impact surface and the code of the last passing review, the review covers that surface only.
    code_review: surface ? `This round follows ${what}; the accepted prior review covers Git tree ${surface.prior.tree}, and the verified main-sync comparison base is Git tree ${surface.base}. ` +
      `Use the accepted review as the baseline and review this round's change and its impact surface: ${listForWorker(surface.files, "impact-surface")}. ` +
      (scope.reason === "change" ? `The requirement changed${state.artifacts.change_proposal ? ` (the approved change proposal: ${state.artifacts.change_proposal.path})` : ""}: review the surface against the current Spec, including the code written before the change that relies on what it altered. ` : "") +
      `In the files changed since then (git diff ${scope.base} ${surface.tree} -- <file> shows how, new untracked files included), review the change; in the others, review how they work with it. Have both the Codex and the Claude review ` +
      `cover the same base and surface (give each the file list, diffs and prior evidence). Expand the surface for any additional affected caller, shared state or contract you discover; if its impact cannot be bounded, run a full review. Record review_scope in the top report and each completed provider as {mode:"incremental",base_tree:"${surface.base}",files:["every reviewed impact path"],prior:{path:"${surface.prior.path}",sha256:"${surface.prior.sha256}",tree:"${surface.prior.tree}"}}; a full fallback uses {mode:"full"}. An outside reading puts the round's reach at ${focus} (${scope.why}).` : "",
    // Results are carried only from a previous round that has them; with none, every criterion is checked.
    e2e_verify: `This round follows ${what}; an outside reading puts its reach at ${focus} (${scope.why}). Run the checks that failed and those for these acceptance criteria afresh. ` +
      (scope.previous.e2e_results ? `For the other criteria, carry the results that passed in the previous run${carried("e2e_results")} and mark each as carried, with the run it came from; check afresh any that did not pass there, ` +
        "or that this round's change could touch after all." : "There are no earlier results to carry: check every criterion."),
    test_acceptance: `This round follows ${what}; an outside reading puts its reach at ${focus} (${scope.why}). Compare these acceptance criteria with fresh evidence. ` +
      (scope.previous.test_acceptance ? `The others passed the previous acceptance${carried("test_acceptance")}: carry those verdicts, saying so, unless the new evidence shows this round touched them.`
        : "No acceptance has passed before this round: compare every criterion with its evidence."),
    docs_update: scope.previous.docs_review ? `This round follows ${what}; an outside reading puts its reach at ${focus}. Update only the parts of the documents these touch; leave the rest as reviewed.` : "",
    // With the documents as they last passed review recorded, the review covers only what changed in them since.
    docs_review: docsChanged ? `This round follows ${what}; the documents passed review before (as in Git tree ${docsChanged.base}). ` +
      `Review only what changed in them since: ${listForWorker(docsChanged.files, "changed-documents")} (git diff ${docsChanged.base} ${docsChanged.tree} -- <file> shows it); the rest passed review and is not reviewed again. ` +
      `This round reaches ${focus}: if a document these touch was not changed and should have been, that is a finding.` : "",
  } as Record<string, string>)[stage] ?? "";
}
// A requirement change in the user's own words that is small (no REQ or AC added or removed, read as a detail by an
// outside agent) needs no confirmation of its write-up: the user's words are the approval.
function trySmallChange(config: Config, state: State) {
  const request = state.change_request;
  if (!request || !state.artifacts.change_proposal) return false;
  const marker = resolve(runDir, `small-change-${request.round}.json`);
  if (existsSync(marker)) return false;
  const changes = (state.changes ?? []).filter(change => change.round === request.round);
  const fromUser = changes.length > 0 && changes.every(change => ["conversation", "email", "initiator"].includes((change as any).channel));
  let small = false, why = "";
  if (!fromUser) why = "not in the user's or the initiator's own words";
  else {
    const diff = (from: string, to: string) => Bun.spawnSync(["git", "diff", "--no-index", "--no-color", from, to], { stdout: "pipe" }).stdout.toString();
    // The decision point small_change (workflow.yaml).
    const read = decide<{ small?: boolean; reason?: string }>(decisionPoint(runWorkflow(state), "change_approval", "small_change"), "The user asked for a change after implementation had started; their words, the written change proposal and the change to the Spec are below. " +
      "Say whether it is small: a detail of what is already asked for (wording, a value, a message, an edge case), touching few acceptance criteria and no new behaviour the user has not seen described, " +
      "and every change to the Spec and the Plan below follows from the user's words (nothing else loosened, dropped or added, such as a test or an acceptance check). " +
      'A small change goes ahead on the user\'s own words without asking them to confirm the write-up. Answer {"small": true|false, "reason": "one sentence"}.',
      { request: JSON.stringify(changes.map(change => change.text)), proposal: readFileSync(state.artifacts.change_proposal.path, "utf8"),
        // Against the accepted text: a status section the docs stage appended is not part of the change.
        spec_diff: diff(specWithStatus(runDir, state.artifacts.spec) ? resolve(runDir, "accepted", `spec-${state.artifacts.spec.sha256.slice(0, 16)}${extname(state.artifacts.spec.path)}`) : state.artifacts.spec.path, request.spec), plan_diff: diff(state.artifacts.plan.path, request.plan) }, readerAt(config),
      { answerOf: raw => raw.small === true ? "small" : raw.small === false ? "not_small" : undefined });
    small = read.action === "develop_without_asking"; why = read.reason;
  }
  writeJson(marker, { small, why, at: new Date().toISOString() });
  console.log(JSON.stringify({ event: "small_change_read", round: request.round, small, reason: why }));
  if (!small) return false;
  try { controller("approve-small-change", "--reason", why || "read as small"); }
  catch (error) { console.log(JSON.stringify({ event: "small_change_not_approved", reason: (error as Error).message.slice(0, 300) })); return false; }
  return true;
}

// Hand-ins the runner sent back for the same worker (or a new reviewer) to redo, with the reason. A stage
// sent back this many times in a row stops for the coordinator; a redo the coordinator asks for does not count.
const MAX_SEND_BACKS = 2;
const sendBacksFile = resolve(runDir, "send-backs.json");
// The hand-in the runner stopped on after sending the stage back too often: the only one redo may replace in a review stage.
const sendBackStopFile = resolve(runDir, "send-back-stop.json");
// A stop on a hand-in that holds no verdict worth keeping: redo may replace it with a fresh one.
function markRedoable(pending: Pending, kind: string, extra: Record<string, unknown> = {}) {
  writeJson(sendBackStopFile, { stage: pending.stage, task: pending.task, kind, ...extra, at: new Date().toISOString() });
}
const loadSendBacks = (): Array<{ stage: string; task?: string; reason: string; by: "runner" | "coordinator" | "quota"; entered?: number; at: string; decision_id?: string; started_tree?: string }> =>
  existsSync(sendBacksFile) ? JSON.parse(readFileSync(sendBacksFile, "utf8")) : [];
// Send-backs since this stage was entered and since the coordinator last redid it.
function runnerSendBacks(stage: string) {
  const entered = loadState().history?.length ?? 0;
  const list = loadSendBacks().filter(item => item.stage === stage && item.entered === entered);
  const lastRedo = list.map(item => item.by).lastIndexOf("coordinator");
  return list.slice(lastRedo + 1).filter(item => item.by === "runner").length;
}
function returnToWorker(config: Config, pending: Pending, reason: string, by: "runner" | "coordinator", decisionId?: string) {
  const earlier = runnerSendBacks(pending.stage);
  // A new reviewer takes over a review: it gets the earlier reviewer's report, so findings are not lost.
  if ((reviewStages.includes(pending.stage) || pending.stage === "code_review") && existsSync(pending.handoff)) {
    try {
      const artifacts = Object.values(JSON.parse(readFileSync(pending.handoff, "utf8")).artifacts ?? {}).filter(path => typeof path === "string" && existsSync(path));
      if (artifacts.length) reason += `. The earlier reviewer's report, whose findings you must check again rather than drop: ${JSON.stringify(artifacts)}`;
    } catch { /* unreadable hand-in: nothing to pass on */ }
  }
  if (by === "runner" && earlier >= MAX_SEND_BACKS) {
    markRedoable(pending, "send_back_limit", { reason });
    fail(`${pending.stage} was handed in ${earlier + 1} times without passing the runner's checks; last reason: ${reason}. ` +
      `Look at the hand-in, then run: workflow-runner.ts resume --run-dir ${runDir} --redo-reason "what the worker must change"`);
  }
  if (!decisionId || !loadSendBacks().some(item => item.decision_id === decisionId))
    writeJson(sendBacksFile, [...loadSendBacks(), { stage: pending.stage, task: pending.task, reason, by,
      ...(pending.stage === "test_fix" && pending.started_tree ? { started_tree: pending.started_tree } : {}),
      ...(decisionId ? { decision_id: decisionId } : {}), entered: loadState().history?.length ?? 0, at: new Date().toISOString() }]);
  if (existsSync(pending.handoff)) {
    mkdirSync(resolve(runDir, "handoffs"), { recursive: true });
    renameSync(pending.handoff, resolve(runDir, "handoffs", `sent-back-${Date.now()}-${pending.stage}.json`));
  }
  writeJson(pendingFile, { accepted: true, sent_back: pending.task, reason });
  // An author keeps its terminal and context, so it only fixes what the reason names.
  if (reviewStages.includes(pending.stage)) closeReviewWorker(config, pending);
  else retainWorker(config, pending);
  console.log(JSON.stringify({ event: "handoff_sent_back", stage: pending.stage, task: pending.task, by, attempt: by === "runner" ? earlier + 1 : undefined, reason }));
}
// The coordinator's way past a stop at a hand-in: the stage goes back to its worker (the author keeps its
// terminal) with what to change, instead of anyone editing state files.
function redoStage(config: Config, reason: string, decisionId?: string) {
  if (decisionId && loadSendBacks().some(item => item.decision_id === decisionId)
      && (!existsSync(pendingFile) || JSON.parse(readFileSync(pendingFile, "utf8")).accepted)) return;
  const at = loadState().stage;
  if (at === "blocked") {
    // A blocked Run is a pause: the stage that blocked it runs again, and its worker is told why.
    const blockedStage = [...(loadState().history ?? [])].reverse().find(item => item.to === "blocked")?.from ?? fail("the blocked Run has no record of the stage that blocked it");
    const stage = ["test_acceptance", "tr_recovery"].includes(blockedStage) && !runWorkflow(loadState()).stages?.[blockedStage] ? "e2e_verify" : blockedStage;
    backTo(config, stage, reason, decisionId);
    writeJson(sendBacksFile, [...loadSendBacks(), { stage, reason, by: "coordinator", entered: loadState().history?.length ?? 0, at: new Date().toISOString() }]);
    return;
  }
  // The runner links the Issue itself; resuming simply tries again.
  if (at === "issue") { console.log(JSON.stringify({ event: "issue_retried", reason })); return; }
  const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) as Pending & { accepted?: boolean } : undefined;
  if (!pending || pending.accepted || !pending.task) fail("nothing to redo: no worker hand-in is waiting to be accepted");
  const task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((item: any) => item.id === pending.task);
  if (!task) fail(`task ${pending.task} of ${pending.stage} is not in Orca's task list; inspect it before redoing, so no second worker starts beside it`);
  if (!["completed", "failed", "blocked"].includes(task.status) && !noWorkerOn(pending)) fail(`the ${pending.stage} worker (task ${pending.task}) is still working; let it hand in first (if it never started or stopped answering nudges, look at terminal ${pending.terminal} and close it, then retry)`);
  if (heldQuestions(runDir, pending.task).length) fail(`the ${pending.stage} worker's question is still unanswered; answer it (workflow-questions.ts answer), the runner then has the stage redone with the answer`);
  // A review's verdict is not discarded for another reviewer; only a hand-in the runner keeps sending back is redone.
  const marker = existsSync(sendBackStopFile) ? JSON.parse(readFileSync(sendBackStopFile, "utf8")) : undefined;
  const limitStop = marker?.task === pending.task && marker?.stage === pending.stage ? marker : undefined; // a stop on this very hand-in
  if (loadState().stage !== pending.stage) fail(`the Run has already moved from ${pending.stage} to ${loadState().stage}; run resume without --redo-reason`);
  // Only a writer's work is redone at will; a verdict or test result (reviews, tests) only when the runner
  // stopped on it after sending it back too often, so no one swaps a valid verdict for another.
  // A verdict or test result is replaced only when there is none worth keeping: the runner stopped on the
  // hand-in after sending it back too often, no code review could run, or the task ended without a readable hand-in.
  let readable = false;
  try { readable = !!JSON.parse(readFileSync(pending.handoff, "utf8"))?.outcome; } catch { /* missing or unreadable */ }
  // A worker the nudges reported and whose terminal is closed left no verdict either.
  const noVerdict = task.status === "blocked" || task.status === "failed" && !readable || ["send_back_limit", "no_review", "unreadable_verdict"].includes(limitStop?.kind) || !readable && (reportedAndClosed(pending) || args.includes("--confirm-no-worker"));
  if (!["spec", "plan", "implement", "review_fix", "test_fix", "docs_update", "create_pr", "report", "change_proposal", "merge"].includes(pending.stage) && !noVerdict) {
    fail(`a ${pending.stage} verdict cannot be redone by another worker; to go back through earlier stages use resume --back-to STAGE --reason "why"`);
  }
  returnToWorker(config, pending, reason, "coordinator", decisionId);
}
// One parallel work package goes back to pending with the coordinator's reason; the others are left as they are.
function redoPackage(config: Config, id: string, reason: string) {
  if (loadState().stage !== "implement" || !existsSync(parallelFile)) fail("--redo-package works while parallel work packages are being implemented");
  const progress = JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress;
  const item = progress.packages[id] ?? fail(`no work package ${id}; the packages are ${Object.keys(progress.packages).join(", ")}`);
  if (item.phase === "pending" || item.phase === "completed") fail(`work package ${id} is ${item.phase}; only a stopped package, or one whose worker is gone, is redone`);
  // A dispatch whose turn was never confirmed still names its Task in the receipt.
  if (!item.task && item.dispatch_receipt && existsSync(item.dispatch_receipt)) {
    const receipt = JSON.parse(readFileSync(item.dispatch_receipt, "utf8"));
    if (receipt.run === config.orca_run && receipt.task && receipt.terminal) { item.task = receipt.task; item.terminal = receipt.terminal; }
  }
  if (!item.task) fail(`the dispatch of ${id} has no recorded Task (it may exist in Orca); inspect ${item.task_file} and Orca task-list first`);
  const task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((entry: any) => entry.id === item.task);
  if (!task) fail(`task ${item.task} of ${id} is not in Orca's task list; inspect it first, so no second worker starts beside it`);
  const asPending: Pending = { stage: "implement", handoff: item.handoff, task: item.task, terminal: item.terminal, sent_at: item.sent_at ?? "", phase: item.phase === "dispatching" ? "dispatching" : "dispatched" };
  if (!["completed", "failed", "blocked"].includes(task.status) && !noWorkerOn(asPending)) fail(`the worker of ${id} (task ${item.task}) is still working; let it finish first (if it never started or stopped answering nudges, look at terminal ${item.terminal} and close it, then retry)`);
  // An answer that came after the worker stopped goes to the worker that redoes the package.
  // A question still waiting (even one not yet seen as orphaned) would be answered to nobody after the redo.
  if (openQuestions(runDir, item.task).length) fail(`the worker of ${id} has an unanswered question; answer it first (a late answer goes to the worker that redoes the package)`);
  const held = heldQuestions(runDir, item.task);
  const answers = held.map(question => ({ question: question.text, answer: question.answer! }));
  closeSettledTerminal(config, asPending);
  if (existsSync(item.handoff)) {
    mkdirSync(resolve(runDir, "handoffs"), { recursive: true });
    renameSync(item.handoff, resolve(runDir, "handoffs", `redone-${Date.now()}-${id}.json`));
  }
  const suffix = `${id}-${Date.now()}`;
  progress.packages[id] = { id, phase: "pending", handoff: resolve(runDir, "handoffs", `implement-${suffix}.json`), task_file: resolve(runDir, "tasks", `implement-${suffix}.txt`),
    dispatch_receipt: resolve(runDir, "dispatch-receipts", `implement-${suffix}.json`),
    redo_reason: answers.length ? `${reason} The user answered the earlier worker's questions: ${JSON.stringify(answers)}` : reason };
  writeJson(parallelFile, progress);
  for (const question of held) markAppliedLate(runDir, question.id);
  console.log(JSON.stringify({ event: "package_redo", package: id, prior_task: item.task, reason }));
}
// The coordinator sends the Run back to an earlier stage (the controller allows only backwards moves, so
// every later gate runs again). A hand-in still waiting is set aside, never accepted.
function backTo(config: Config, target: string, reason: string, decisionId?: string) {
  const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) as Pending & { accepted?: boolean } : undefined;
  if (pending && !pending.accepted && !pending.task) fail(`the ${pending.stage} dispatch has no recorded Task (it may exist in Orca); inspect ${(pending as any).task_file ?? pending.handoff} and Orca task-list first`);
  const waiting = pending && !pending.accepted && pending.task ? pending : undefined;
  if (waiting) {
    const task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((item: any) => item.id === waiting.task);
    if (!task) fail(`task ${waiting.task} of ${waiting.stage} is not in Orca's task list; inspect it first, so no worker keeps working beside the new one`);
    if (!["completed", "failed", "blocked"].includes(task.status) && !noWorkerOn(waiting)) fail(`the ${waiting.stage} worker (task ${waiting.task}) is still working; let it hand in first (if it never started or stopped answering nudges, look at terminal ${waiting.terminal} and close it, then retry)`);
    if (heldQuestions(runDir, waiting.task).length) fail(`the ${waiting.stage} worker's question is still unanswered; answer it first`);
  }
  // An earlier code review's findings go with the Run: the next code review checks them again, so a back
  // move cannot swap a verdict asking for changes for a fresh reviewer's pass.
  const reports = [loadState().artifacts.code_review?.path, ...(waiting && existsSync(waiting.handoff)
    ? (() => { try { return Object.values(JSON.parse(readFileSync(waiting.handoff, "utf8")).artifacts ?? {}); } catch { return []; } })() : [])]
    .filter((path): path is string => typeof path === "string" && existsSync(path));
  const effectId = decisionId ?? randomUUID();
  writeJson(backIntentPath(effectId), { decision_id: effectId, waiting, reports, reason, target, completed: false });
  // Move first: if the controller refuses, nothing has been set aside.
  controller("back", "--to", target, "--reason", reason, "--decision-id", effectId);
  finishBackIntent(config, effectId);
  console.log(JSON.stringify({ event: "sent_back", to: target, reason, set_aside: waiting?.task }));
}
const backIntentPath = (id: string) => resolve(runDir, "back-intents", `${sha(id)}.json`);
function finishBackIntent(config: Config, id: string) {
  const path = backIntentPath(id);
  if (!existsSync(path)) return;
  const intent = JSON.parse(readFileSync(path, "utf8"));
  if (intent.completed) return;
  if (intent.reports?.length) writeJson(carriedReviewsFile,
    [...new Set([...(existsSync(carriedReviewsFile) ? JSON.parse(readFileSync(carriedReviewsFile, "utf8")) : []), ...intent.reports])]);
  if (intent.waiting) setAsideHandIn(config, intent.waiting, intent.reason);
  rmSync(sendBackStopFile, { force: true });
  writeJson(path, { ...intent, completed: true, completed_at: new Date().toISOString() });
}
// A hand-in the Run moves past without accepting it; its author keeps the terminal for the stage done again.
function setAsideHandIn(config: Config, waiting: Pending, reason: string) {
  if (existsSync(waiting.handoff)) {
    mkdirSync(resolve(runDir, "handoffs"), { recursive: true });
    renameSync(waiting.handoff, resolve(runDir, "handoffs", `set-aside-${Date.now()}-${waiting.stage}.json`));
  }
  writeJson(pendingFile, { accepted: true, set_aside: waiting.task, reason });
  // An author keeps its terminal for when its stage comes again, so it must be recorded as the author: one neither
  // closed nor recorded is never used or closed again.
  if (reviewStages.includes(waiting.stage)) closeReviewWorker(config, waiting);
  else retainWorker(config, waiting);
  clearSendBacks(waiting.stage);
}
// Code review reports from before a back move, for the next code review to check again.
const carriedReviewsFile = resolve(runDir, "carried-reviews.json");
// Trees of the worktree when the unit tests passed and when the code review passed.
// What each check last passed (workflow.yaml's checks): unit_tree, review_tree, docs_tree, plus the changes let
// through without the full round (accepted_changes). Each check, entered again, covers only what changed since.
const verifiedFile = resolve(runDir, "verified-trees.json");
const loadVerified = (): Record<string, any> => {
  try { if (existsSync(verifiedFile)) return JSON.parse(readFileSync(verifiedFile, "utf8")); } catch { /* unreadable: nothing verified */ }
  return {};
};
function deliveryCoverageTree(state: State) {
  if (activeDevelopmentProfile(runWorkflow(state), state as any).omit_stages.includes("code_review")) return loadVerified().unit_tree;
  return skippedReviewTree() ?? loadVerified().review_tree;
}
const skippedReviewTree = (): string | undefined => {
  const latest = [...(loadState().history ?? [])].reverse().find(item => item.from === "code_review");
  return latest?.outcome === "skipped" && typeof latest.details?.skip_tree === "string" ? latest.details.skip_tree : undefined;
};
// Not a Git worktree (only in hand-built tests): nothing to compare, the check is skipped.
function currentTree(config: Config) {
  // A worktree's own root holds .git; any other directory is asked of git.
  if (!existsSync(resolve(config.worktree, ".git")) && Bun.spawnSync(["git", "-C", config.worktree, "rev-parse", "--is-inside-work-tree"]).exitCode !== 0) return undefined;
  return worktreeTree(config.worktree, runDir);
}
// What ships is what was tested and reviewed. Returns the code paths whose content the PR changed since the
// review (the caller sends the Run back through the tests); a reviewed file the commit left out goes back to
// create_pr. Whether a difference is a formatter's work (a commit hook) or build output is read by an outside
// agent: git cannot tell, since even whitespace changes a Python block, a line continuation or a string.
// Files this work's branch changes (from where it meets main, so main merged in does not count) that also hold changes
// outside this work: uncommitted in this worktree when the Run began, uncommitted in other worktrees of the
// repository, or changed by the runner's own environment setup during the Run. Facts only: the PR worker is told them up front, and the delivery report names them for the user.
function filesChangedOutside(wt: string, to: string) {
  const { tree: start, head } = startInfo();
  const base = (() => { try { return run(["git", "-C", wt, "remote", "get-url", "origin"]) ? reviewBase(wt) : head; } catch { return head; } })();
  if (!base) return [];
  const atStart = new Set(start && head ? changedPaths(wt, head, start) : []);
  const elsewhere = new Set([...worktreesBeside(wt).flatMap(other => [...other.dirty]), ...Object.keys(runnerChanges())]);
  return changedPaths(wt, base, to).filter(path => atStart.has(path) || elsewhere.has(path));
}
function acceptedChanges(): Array<{ stage: string; paths: string[]; decision: string; reason: string }> {
  try { return existsSync(verifiedFile) ? JSON.parse(readFileSync(verifiedFile, "utf8")).accepted_changes ?? [] : []; } catch { return []; }
}
// Code paths in the worktree that differ from what passed the code review (none before a review tree is recorded).
const startTreeFile = resolve(runDir, "start-tree.json");
// Files the runner's own environment setup changed in the worktree during the Run, with what it wrote: a fact the
// readers of later differences get, since this happens after the Run's start was recorded.
const runnerChangesFile = resolve(runDir, "runner-changes.json");
const runnerChanges = (): Record<string, string | null> => { try { return existsSync(runnerChangesFile) ? JSON.parse(readFileSync(runnerChangesFile, "utf8")) : {}; } catch { return {}; } };
function runnerSetup(wt: string, step: () => void) {
  const before = dirtyFingerprints(wt);
  try { step(); } finally {
    const after = dirtyFingerprints(wt);
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(path => before[path] !== after[path]);
    if (changed.length) writeJson(runnerChangesFile, { ...runnerChanges(), ...Object.fromEntries(changed.map(path => [path, worktreeOid(wt, path) ?? null])) });
  }
}
const literal = (path: string) => `:(literal)${path}`;
// Facts git shows about one changed path, written out for a reader: which versions hold it, what the worktree holds,
// whether it has uncommitted edits, and where the change comes from (already there when the Run began; the same
// uncommitted change in other worktrees of the repository, as a tool of the environment makes). Rules never turn
// these into a verdict on their own; the reader does, and the safe default uses them only when it gives none.
const startInfo = (): { tree?: string; head?: string } => { try { return existsSync(startTreeFile) ? JSON.parse(readFileSync(startTreeFile, "utf8")) : {}; } catch { return {}; } };
// A file's diff between two versions reduced to its hunks, so the same change compares equal across bases.
const fileDiff = (dir: string, versions: string[], path: string) => run(["git", "-C", dir, "diff", "--no-color", "--no-ext-diff", "--no-textconv", ...versions, "--", literal(path)]);
function hunks(dir: string, args: string[], path: string) {
  const lines = fileDiff(dir, args, path).split("\n");
  const first = lines.findIndex(line => line.startsWith("@@") || line.startsWith("Binary files "));
  return (first < 0 ? [] : lines.slice(first)).map(line => line.startsWith("@@") ? "@@" : line).join("\n");
}
// Other worktrees of the repository with the paths each has uncommitted (modified or new), read once per minute.
let otherWorktrees: { at: number; wt: string; list: Array<{ dir: string; dirty: Set<string> }> } | undefined;
function worktreesBeside(wt: string) {
  if (otherWorktrees && otherWorktrees.wt === wt && Date.now() - otherWorktrees.at < 60_000) return otherWorktrees.list;
  const list: Array<{ dir: string; dirty: Set<string> }> = [];
  for (const line of run(["git", "-C", wt, "worktree", "list", "--porcelain"]).split("\n")) {
    const dir = line.startsWith("worktree ") ? line.slice(9) : "";
    if (!dir || resolve(dir) === resolve(wt) || !existsSync(dir)) continue;
    try {
      const names = [...run(["git", "-C", dir, "diff", "HEAD", "--name-only", "-z"]).split("\0"), ...run(["git", "-C", dir, "ls-files", "--others", "--exclude-standard", "-z"]).split("\0")];
      list.push({ dir, dirty: new Set(names.filter(Boolean)) });
    } catch { /* a worktree git cannot read */ }
  }
  otherWorktrees = { at: Date.now(), wt, list };
  return list;
}
// The version before this work: the commit the worktree had when the Run began, else the review base.
// Asked once for each changed file of one check: the answer is kept only while that check reads its files.
const beforeThisWork = (wt: string) => duringCheck(wt, "before this work", () =>
  startInfo().head ?? (() => { try { return run(["git", "-C", wt, "remote", "get-url", "origin"]) ? reviewBase(wt) : undefined; } catch { return undefined; } })());
// A file's content in a version named by its object id never changes: read once per process (small files only).
const blobTexts = new Map<string, Buffer>();
const blobText = (wt: string, tree: string, path: string) => {
  const key = `${wt}\0${tree}\0${path}`;
  if (blobTexts.has(key)) return blobTexts.get(key);
  const r = Bun.spawnSync(["git", "-C", wt, "show", `${tree}:${path}`], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) return undefined;
  const text = Buffer.from(r.stdout);
  if (fixedVersion(tree) && text.length <= 1024 * 1024) { if (blobTexts.size >= 200) blobTexts.clear(); blobTexts.set(key, text); }
  return text;
};
// Whether git's three-way merge of ours and theirs over base gives exactly the expected text, with no conflict.
function mergeGives(ours: Buffer, base: Buffer, theirs: Buffer, expected: Buffer) {
  const tmp = mkdtempSync(resolve(tmpdir(), "workflow-merge-"));
  try {
    writeFileSync(resolve(tmp, "ours"), ours); writeFileSync(resolve(tmp, "base"), base); writeFileSync(resolve(tmp, "theirs"), theirs);
    const merged = Bun.spawnSync(["git", "merge-file", "-p", "--quiet", resolve(tmp, "ours"), resolve(tmp, "base"), resolve(tmp, "theirs")], { stdout: "pipe", stderr: "pipe" });
    return merged.exitCode === 0 && Buffer.from(merged.stdout).equals(expected);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
// Whether the reviewed version of a file is the other version plus exactly the uncommitted change the worktree held
// to it when the Run began (so what the other version leaves out is that change and nothing of this work).
function leavesOutStartChange(wt: string, path: string, other: string, reviewed: string) {
  const { tree: start, head } = startInfo();
  if (!start || !head) return false;
  const s = treeEntry(wt, start, path), h = treeEntry(wt, head, path), o = treeEntry(wt, other, path), r = treeEntry(wt, reviewed, path);
  if (s?.oid === h?.oid && s?.mode === h?.mode) return false;
  if (o?.mode !== h?.mode || r?.mode !== s?.mode) return false;
  if (!s || !h || !o || !r || [s, h, o, r].some(entry => entry.type === "commit")) return o?.oid === h?.oid && r?.oid === s?.oid;
  const [st, ht, ot, rt] = [blobText(wt, start, path)!, blobText(wt, head, path)!, blobText(wt, other, path)!, blobText(wt, reviewed, path)!];
  if ([st, ht, ot, rt].some(buf => buf.includes(0))) return o.oid === h.oid && r.oid === s.oid;
  return mergeGives(ot, ht, st, rt);
}
// Where a version's change to a file (from the version before this work) comes from, as facts: whether exactly that
// content was already in the worktree, uncommitted, when the Run began; and how many other worktrees carry the same
// uncommitted change (the same content over the same committed version, or for text the same hunks).
function pathOrigin(wt: string, path: string, version: string) {
  const { tree: start, head } = startInfo();
  const entry = treeEntry(wt, version, path);
  let preexisting: boolean | null = null;
  if (start && head && entry?.type !== "commit") {
    const atStart = treeEntry(wt, start, path), committed = treeEntry(wt, head, path);
    preexisting = (atStart?.oid !== committed?.oid || atStart?.mode !== committed?.mode) && entry?.oid === atStart?.oid && entry?.mode === atStart?.mode;
  }
  const before = beforeThisWork(wt);
  const was = before ? treeEntry(wt, before, path)?.oid : undefined;
  let elsewhere = 0;
  if (before && entry?.oid !== was) for (const other of worktreesBeside(wt)) {
    if (!other.dirty.has(path)) continue;
    try {
      const sameBase = treeEntry(other.dir, "HEAD", path)?.oid === was;
      if (sameBase ? worktreeOid(other.dir, path) === entry?.oid : hunks(other.dir, ["HEAD"], path) === hunks(wt, [before, version], path) && !/^Binary files /m.test(hunks(wt, [before, version], path))) elsewhere++;
    } catch { /* a worktree git cannot read */ }
  }
  const written = runnerChanges();
  const byRunner = path in written && (entry?.oid ?? null) === written[path];
  return { preexisting, elsewhere, byRunner };
}
function pathFacts(wt: string, reviewed: string, other: string, otherName: string, path: string, reviewedName = "the reviewed version") {
  const was = treeEntry(wt, reviewed, path), now = treeEntry(wt, other, path), disk = worktreeOid(wt, path);
  const tracked = trackedByGit(wt, path);
  const uncommitted = tracked && uncommittedEdits(wt, path);
  const equals = (entry?: { oid: string }) => disk === null ? "unknown" : String(disk === undefined ? !entry : disk === entry?.oid);
  const originOf = (tree: string, name: string) => { const origin = pathOrigin(wt, path, tree);
    return `${name}'s change to this file (from the version before this work): exactly what the worktree held, uncommitted, when this Run began: ${origin.preexisting ?? "unknown"}; ` +
      `the same uncommitted change in other worktrees of this repository: ${origin.elsewhere}; ` +
      `exactly what the runner's own environment setup wrote into the worktree during this Run: ${origin.byRunner}`; };
  return [`kind: ${was?.type ?? now?.type ?? "file"}`, `in ${reviewedName}: ${was ? "yes" : "no"}`, `in ${otherName}: ${now ? "yes" : "no"}`,
    `in the worktree now: ${disk === undefined ? "no" : "yes"}; worktree equals ${reviewedName}: ${equals(was)}; worktree equals ${otherName}: ${equals(now)}`,
    `tracked by git: ${tracked}; uncommitted edits to it in the worktree: ${uncommitted}`,
    originOf(reviewed, reviewedName), originOf(other, otherName),
    `${reviewedName} is ${otherName} plus exactly the uncommitted change the worktree held to this file when this Run began: ${leavesOutStartChange(wt, path, other, reviewed)}`].join("\n");
}
// The reader names every file it read in full; a reading that leaves a changed file out counts as no reading.
// A long list goes into a file the worker reads: a task's text travels as one command-line argument, which has a size limit.
function listForWorker(items: string[], name: string, separator = ", ") {
  if (items.length <= 30) return items.join(separator);
  const file = resolve(runDir, "lists", `${name}-${Date.now()}.txt`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, items.join("\n") + "\n");
  return `${items.length} items, listed in full in ${file}`;
}
// Every changed file with its facts and its whole diff, for the reader to read in full however many there are.
// Only a binary file has no text to read: then there is no reading and the code takes the safe way.
function diffsReadInFull(wt: string, from: string, to: string, paths: string[], toName = "the current version", fromName = "the reviewed version"): Record<string, string> | undefined {
  const diffs = Object.fromEntries(paths.map(path => [path, fileDiff(wt, [from, to], path)]));
  if (Object.values(diffs).some(diff => /^Binary files .* differ$/m.test(diff))) return undefined;
  readTreeEntries(wt, [from, to, startInfo().tree, startInfo().head, beforeThisWork(wt)], paths);
  return withWorktreeFacts(wt, paths, () => Object.fromEntries(paths.map(path => [path, `${pathFacts(wt, from, to, toName, path, fromName)}\ndiff from ${fromName} ("-" lines) to ${toName} ("+" lines):\n${diffs[path]}`])));
}
// Blocking findings of the review of only a change: the larger of the stated number and the count of its list.
function clearSendBacks(stage: string) {
  if (loadSendBacks().some(item => item.stage === stage)) writeJson(sendBacksFile, loadSendBacks().filter(item => item.stage !== stage));
}

// A worker that finished while its own question was still unanswered: its work is not accepted.
// The runner waits for the answer, then the same author redoes the stage with it.
const lateAnswersFile = resolve(runDir, "late-answers.json");
const loadLateAnswers = (): Array<{ stage: string; package?: string; question: string; answer: string }> => existsSync(lateAnswersFile) ? JSON.parse(readFileSync(lateAnswersFile, "utf8")) : [];
function carryUserAnswers(pending: Pending, packageId?: string) {
  const identity = pending.task ? currentWorker(runDir,pending.task) : undefined;
  if (!identity) return;
  const answers = lateUserAnswers(runDir,identity.task,identity.dispatch,{settled:true});
  if (!answers.length) return;
  const all = [...loadLateAnswers(), ...answers.map(q => ({stage:packageId ? "implement" : pending.stage,
    ...(packageId ? {package:packageId} : {}),question:`coordinator-user:${q.id}: ${q.question}`,answer:q.answer}))];
  writeJson(lateAnswersFile,[...new Map(all.map(item=>[`${item.stage}/${item.package??""}/${item.question}`,item])).values()]);
}
function answerHold(config: Config, pending: Pending, settled = false): "none" | "wait" | "rework" {
  const held = heldQuestions(runDir, pending.task!);
  const identity = currentWorker(runDir,pending.task!);
  const userLate = identity ? lateUserAnswers(runDir,pending.task!,identity.dispatch,{path:pending.handoff,settled}) : [];
  if (!held.length && !userLate.length) return "none";
  const waiting = held.filter(question => question.status === "orphaned");
  if (waiting.length) {
    console.log(JSON.stringify({ event: "handoff_waits_for_answer", stage: pending.stage, task: pending.task,
      questions: waiting.map(question => ({ id: question.id, text: question.text, options: question.options, status: question.route === "user" ? "asked_user" : "not_routed" })) }));
    return "wait";
  }
  const answers=[...loadLateAnswers(), ...held.map(question => ({ stage: pending.stage, question: question.text, answer: question.answer! })),
    ...userLate.map(question => ({stage:pending.stage,question:`coordinator-user:${question.id}: ${question.question}`,answer:question.answer}))];
  writeJson(lateAnswersFile,[...new Map(answers.map(item=>[`${item.stage}/${item.package??""}/${item.question}`,item])).values()]);
  for (const question of held) markAppliedLate(runDir, question.id);
  if (existsSync(pending.handoff)) {
    mkdirSync(resolve(runDir, "handoffs"), { recursive: true });
    renameSync(pending.handoff, resolve(runDir, "handoffs", `discarded-${Date.now()}-${pending.stage}.json`));
  }
  writeJson(pendingFile, { accepted: true, discarded_for_late_answer: pending.task });
  if (reviewStages.includes(pending.stage)) closeReviewWorker(config, pending);
  else retainWorker(config, pending);
  for (const question of userLate) markLateUserAnswer(runDir,question.id,pending.task!,identity!.dispatch);
  console.log(JSON.stringify({ event: "redo_with_late_answer", stage: pending.stage, task: pending.task }));
  return "rework";
}

// Role names, reusable sessions, and release points come from workflow.yaml.
const workerTitle = (state: State, kind: string) => `${kind} · ${requestSummary(state)}`;
const authorsFile = resolve(runDir, "authors.json");
type Author = { terminal: string; task: string; agent?: Agent; model?: string; dispatch_receipt?: string; handoff?: string };
const authorTransfers = resolve(runDir, "author-transfers");
const loadAuthors = (): Record<string, Author> => {
  if (!existsSync(authorsFile)) return {};
  const authors = JSON.parse(readFileSync(authorsFile, "utf8"));
  // Runs started before roles were configured kept sessions under their old stage keys.
  // The old document author was the Maintainer, so it can still build the PR and report.
  const legacy: Record<string, string> = { spec: "PM", implement: "RD", e2e_verify: "QA", docs_update: "Maintainer" };
  let changed = false;
  for (const [old, role] of Object.entries(legacy)) if (authors[old] && !authors[role]) {
    authors[role] = authors[old]; delete authors[old]; changed = true;
  }
  if (changed) writeJson(authorsFile, authors);
  return authors;
};
function releaseAuthor(config: Config, key: string) {
  const authors = loadAuthors(), author = authors[key];
  if (!author) return;
  if (!liveAuthor(key, config)) return;
  closeSettledTerminal(config, { stage: key, handoff: "", sent_at: "", task: author.task, terminal: author.terminal, dispatch_receipt: author.dispatch_receipt });
  delete authors[key];
  writeJson(authorsFile, authors);
}
function liveAuthor(key: string | undefined, config: Config) {
  const author = key ? loadAuthors()[key] : undefined;
  if (!author) return undefined;
  try {
    if (!author.dispatch_receipt) throw new Error("legacy author has no exec launch receipt");
    const launch = readWorkerLaunch(author.dispatch_receipt, { run: config.orca_run, worktree: `path:${config.worktree}`, terminal: author.terminal, agent: author.agent });
    checkWorkerSession(launch, orca("terminal", "show", "--terminal", author.terminal).terminal);
    return author.terminal;
  } catch (error) {
    // Persist the transfer before removing the index. Pending dispatch reservations
    // still govern recovery; this record never creates a Task by itself.
    const record = resolve(authorTransfers, `${key}-${author.task}.json`);
    const context = originalAuthorContext(config, author);
    if (!existsSync(record)) writeJson(record, { role: key, original: context, reason: String(error), recorded_at: new Date().toISOString(), cleanup: "needs_identity_check" });
    const authors = loadAuthors();
    if (authors[key!]?.terminal === author.terminal && authors[key!]?.task === author.task) { delete authors[key!]; writeJson(authorsFile, authors); }
    cleanupAuthorTransfers(config);
    console.log(JSON.stringify({ event: "author_transfer_required", role: key, task: author.task, record }));
    return undefined;
  }
}
function cleanupAuthorTransfers(config: Config) {
  if (!existsSync(authorTransfers)) return;
  for (const name of readdirSync(authorTransfers).filter(name => name.endsWith(".json"))) {
    const path = resolve(authorTransfers, name), record = JSON.parse(readFileSync(path, "utf8")), author = record.original;
    if (record.cleanup === "closed" || author?.terminal === config.coordinator) continue;
    try {
      const tasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks ?? [];
      const task = tasks.find((item: any) => item.id === author.task);
      let result: any; try { result = typeof task?.result === "string" ? JSON.parse(task.result) : task?.result; } catch { /* unknown is not settled */ }
      if (task?.run_id !== config.orca_run || !["completed", "failed"].includes(task.status) || result?.reportedBy !== author.terminal || result?.outcome !== (task.status === "completed" ? "succeeded" : "failed"))
        throw new Error("original Task settlement is not confirmed");
      if (Object.values(loadAuthors()).some(current => current.terminal === author.terminal)) throw new Error("terminal is still referenced by a retained author");
      const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
      if (pending?.terminal === author.terminal && pending.task !== author.task && !pending.accepted) throw new Error("terminal is referenced by another pending Task");
      for (const active of tasks.filter((item: any) => item.id !== author.task && !["completed", "failed", "cancelled"].includes(item.status))) {
        const assignee = active.assignee_handle ?? orca("orchestration", "dispatch-show", "--task", active.id).dispatch?.assignee_handle;
        if (!assignee || assignee === author.terminal) throw new Error("terminal may be used by another active Task");
      }
      const dispatch = orca("orchestration", "dispatch-show", "--task", author.task).dispatch;
      if (dispatch?.run_id !== config.orca_run || dispatch.task_id !== author.task || !coordinatorOwnsTask(task, dispatch, config.coordinator) ||
          dispatch.assignee_handle !== author.terminal || typeof dispatch.process_incarnation !== "string")
        throw new Error("original Dispatch instance is not confirmed");
      const terminal = orca("terminal", "show", "--terminal", author.terminal).terminal;
      if (terminal?.handle !== author.terminal || terminal.worktreePath !== config.worktree ||
          `${terminal.ptyId}:${terminal.incarnationId}` !== dispatch.process_incarnation)
        throw new Error("old terminal instance changed or is unknown");
      if (orca("terminal", "close", "--terminal", author.terminal).close?.ptyKilled !== true)
        throw new Error("old terminal close did not confirm PTY termination");
      writeJson(path, { ...record, cleanup: "closed", closed_at: new Date().toISOString(), process_incarnation: dispatch.process_incarnation });
    } catch (error) { writeJson(path, { ...record, cleanup: "needs_identity_check", cleanup_error: String(error) }); }
  }
}
function originalAuthorContext(config: Config, author: Author): Author {
  if (author.handoff) return author;
  const dir = resolve(runDir, "handoffs");
  if (!existsSync(dir)) return author;
  for (const name of readdirSync(dir).filter(name => name.startsWith("accepted-") && name.endsWith(".json")).reverse()) {
    try {
      const handoff = resolve(dir, name), accepted = JSON.parse(readFileSync(handoff, "utf8"));
      if (!accepted.dispatch_receipt) continue;
      const receipt = JSON.parse(readFileSync(accepted.dispatch_receipt, "utf8"));
      if (receipt.run === config.orca_run && receipt.worktree === `path:${config.worktree}` && receipt.task === author.task && receipt.terminal === author.terminal)
        return { ...author, handoff, dispatch_receipt: accepted.dispatch_receipt };
    } catch { /* Missing historical files are reported as missing context, never inferred. */ }
  }
  return author;
}
function appendAuthorTransfer(key: string, taskFile: string) {
  if (!existsSync(authorTransfers)) return;
  const records = readdirSync(authorTransfers).filter(name => name.startsWith(`${key}-`) && name.endsWith(".json"));
  if (!records.length) return;
  const context = records.map(name => JSON.parse(readFileSync(resolve(authorTransfers, name), "utf8"))).map(record => ({ task: record.original.task, context_path: record.original.handoff, accepted_handoff: record.original.handoff && /^accepted-/.test(record.original.handoff.split("/").at(-1)) ? record.original.handoff : undefined, original_receipt: record.original.dispatch_receipt, missing_accepted_handoff: !record.original.handoff }));
  writeFileSync(taskFile, readFileSync(taskFile, "utf8") + `\n这是新的受保护会话，接续原作者的任务历史与交接材料。交接材料的验收状态以正式已验收档案为准。交接索引：${JSON.stringify(context)}。读取可用交接及本任务列出的当前产物；当前需求和本任务优先。缺失材料须报告，不猜测历史结论。\n`);
}

function retainWorker(config: Config, pending: Pending) {
  const key = reusableRole(runWorkflow(loadState()), pending.stage);
  if (!key || !pending.terminal || pending.terminal === config.coordinator) { closeSettledTerminal(config, pending); return; }
  const previous = loadAuthors()[key];
  if (previous && previous.terminal !== pending.terminal) liveAuthor(key, config);
  const current = loadAuthors()[key];
  // An in-flight QA Task from an older Run may finish after RD/CR/QA began sharing RD.
  // Keep the original developer session; settle and close the old QA terminal separately.
  if (key === "RD" && ["e2e_verify", "test_fix"].includes(pending.stage) && current && current.terminal !== pending.terminal) {
    closeSettledTerminal(config, pending);
    const authors = loadAuthors();
    if (authors.QA?.terminal === pending.terminal) { delete authors.QA; writeJson(authorsFile, authors); }
    return;
  }
  // A second reviewer in one stage counts independently; the role's first reviewer remains the reusable one.
  if (reviewStages.includes(pending.stage) && current && current.terminal !== pending.terminal && liveAuthor(key, config)) { closeSettledTerminal(config, pending); return; }
  if (current && current.terminal !== pending.terminal) releaseAuthor(config, key);
  const authors = loadAuthors();
  // A legacy Run can hand in an in-flight stage after its terminal was migrated to another role.
  for (const [role, author] of Object.entries(authors)) if (role !== key && author.terminal === pending.terminal) delete authors[role];
  authors[key] = { terminal: pending.terminal, task: pending.task!, ...(pending.dispatch_receipt ? { dispatch_receipt: pending.dispatch_receipt } : {}), ...(existsSync(pendingFile) && JSON.parse(readFileSync(pendingFile, "utf8")).archived ? { handoff: JSON.parse(readFileSync(pendingFile, "utf8")).archived } : {}), ...(pending.agent ? { agent: pending.agent } : {}), ...(pending.model ? { model: pending.model } : {}) };
  writeJson(authorsFile, authors);
}

function closeReviewWorker(config: Config, pending: Pending) {
  const key = reusableRole(runWorkflow(loadState()), pending.stage);
  if (key && loadAuthors()[key]?.terminal === pending.terminal) releaseAuthor(config, key);
  else closeSettledTerminal(config, pending);
}

function closeSettledTerminal(config: Config, pending: Pending) {
  if (!pending.terminal || pending.terminal === config.coordinator) return;
  try {
    let protectedLaunch;
    if (pending.dispatch_receipt && existsSync(pending.dispatch_receipt) && JSON.parse(readFileSync(pending.dispatch_receipt, "utf8")).worker_launch) {
      protectedLaunch = readWorkerLaunch(pending.dispatch_receipt, { run: config.orca_run, worktree: `path:${config.worktree}`, terminal: pending.terminal, agent: pending.agent });
      checkWorkerSession(protectedLaunch, orca("terminal", "show", "--terminal", pending.terminal).terminal);
    }
    const call = spawnSync(ade, ["terminal", "close", "--terminal", pending.terminal, ...(protectedLaunch ? [] : ["--tab"]), "--json"], { timeout: 15_000, encoding: "utf8" });
    if (call.status !== 0) fail(`Orca terminal close failed or timed out: ${call.error?.message ?? call.stderr?.slice(0, 300)}`);
    const parsed = JSON.parse(call.stdout);
    if (!parsed.ok) fail(`Orca terminal close rejected: ${JSON.stringify(parsed.error)}`);
    const result = parsed.result;
    if (protectedLaunch && result.close?.ptyKilled !== true) fail("protected author close did not confirm PTY termination");
    const path = resolve(runDir, "terminal-cleanup", `${pending.task}.json`);
    writeJson(path, { task: pending.task, terminal: pending.terminal, closed_at: new Date().toISOString(), result });
    console.log(JSON.stringify({ event: "terminal_closed", task: pending.task, terminal: pending.terminal }));
  } catch (error) {
    const path = resolve(runDir, "terminal-cleanup", `${pending.task}-failed.json`);
    writeJson(path, { task: pending.task, terminal: pending.terminal, attempted_at: new Date().toISOString(), error: String(error) });
    console.error(JSON.stringify({ event: "terminal_cleanup_failed", task: pending.task, terminal: pending.terminal, error: String(error) }));
  }
}

function reconcilePending(config: Config) {
  if (!existsSync(pendingFile)) return;
  const pending = JSON.parse(readFileSync(pendingFile, "utf8")) as Pending & { accepted?: boolean };
  const state = loadState();
  const last = state.history?.at(-1);
  if (last?.outcome === "sent_back" && last.details?.decision_id && existsSync(backIntentPath(last.details.decision_id))) {
    finishBackIntent(config, last.details.decision_id);
    return;
  }
  if (pending.accepted || state.stage === pending.stage) return;
  const committed = JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8"));
  const advanced = committed.history?.some((item: any) => item.from === pending.stage && item.to === state.stage && item.at >= pending.sent_at);
  if (!advanced) fail(`pending ${pending.stage} differs from current ${state.stage}; inspect ${pending.dispatch_receipt}`);
  writeJson(pendingFile, { accepted: true, reconciled_at: new Date().toISOString(), prior_stage: pending.stage, next_stage: state.stage });
  console.log(JSON.stringify({ event: "reconciled", from: pending.stage, stage: state.stage }));
}

const coordinatorHoldFile = resolve(runDir, "coordinator-hold.json");
// The code review's own fixes never went through the real-environment check. Most change nothing it verifies and the
// Run goes on. Only when CR says a fix does (real_env_recheck) is it put to the coordinator, who sends QA back to check
// those scenarios, or goes on.
const CR_FIXES_ON_REAL_ENVIRONMENT = "The real-environment check ran on the code before your fixes. Most fixes change nothing it verifies (internal logic, error handling, " +
  "tests, structure): for those say nothing. Only when a fix changes what it verifies (what the user sees or hears, a flow on the device or a service, a call to an outside service), " +
  'name the scenarios to check again in the hand-in as "real_env_recheck": ["scenario", ...]; the coordinator decides whether QA checks them again.';
function askAboutCrFixes(fixed: { from: string; to: string; paths: string[] }, scenarios: string[]) {
  const state = loadState();
  if (activeDevelopmentProfile(runWorkflow(state), state as any).omit_stages.includes("e2e_verify") || existsSync(coordinatorHoldFile)) return;
  const reason = `The code review says its fixes change what the real-environment check verifies, which ran on the version before: ${scenarios.join("; ")}. ` +
    `It changed ${listForWorker(fixed.paths, "cr-fixed")} (git diff ${fixed.from} ${fixed.to}). Judge whether these scenarios need checking again. ` +
    "If they do, record a back decision to e2e_verify naming them, then release this hold; if not, just release it.";
  writeJson(coordinatorHoldFile, { decision_id: `cr-fixed-${Date.now()}`, reason, at: new Date().toISOString() });
  console.log(JSON.stringify({ event: "cr_fixed_real_behavior", stage: state.stage, scenarios, paths: fixed.paths, from: fixed.from, to: fixed.to }));
}
const coordinatorStageHoldFile = resolve(runDir, "coordinator-stage-hold.json");
function stopWorkersForSkip(config: Config, decision: CoordinatorDecision) {
  const path = resolve(runDir, "skip-stops", `${sha(decision.decision_id)}.json`);
  const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
  const parallel = existsSync(parallelFile) ? JSON.parse(readFileSync(parallelFile, "utf8")) : undefined;
  const existing = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  if (existing?.completed) return;
  const workers = existing?.workers ?? [
    ...(pending && !pending.accepted ? [pending] : []),
    ...(loadState().stage === "implement" ? Object.values(parallel?.packages ?? {}).filter((item: any) => ["dispatching", "dispatched"].includes(item.phase)) : []),
  ];
  const tasks = orca("orchestration", "task-list", "--run", config.orca_run, "--from", config.coordinator).tasks ?? [];
  // Validate every identity before stopping any worker. A missing receipt is an
  // inspection case, not permission to terminate an arbitrary terminal.
  for (const worker of workers as any[]) {
    if (worker.stopped) continue;
    if (!worker.task || !worker.terminal || !worker.dispatch_receipt || !existsSync(worker.dispatch_receipt))
      fail("skip cannot identify its active worker; inspect its dispatch receipt");
    const receipt = JSON.parse(readFileSync(worker.dispatch_receipt, "utf8"));
    const task = tasks.find((item: any) => item.id === worker.task);
    const dispatch = orca("orchestration", "dispatch-show", "--task", worker.task, "--from", config.coordinator).dispatch;
    if (!task || task.run_id !== config.orca_run || receipt.run !== config.orca_run || receipt.task !== worker.task ||
        receipt.terminal !== worker.terminal || receipt.dispatch !== dispatch?.id || dispatch.task_id !== worker.task ||
        dispatch.run_id !== config.orca_run || !coordinatorOwnsDispatch(dispatch, config.coordinator) ||
        dispatch.assignee_handle !== worker.terminal || worker.terminal === config.coordinator)
      fail("skip worker identity differs from this Run's dispatch");
    worker.dispatch = dispatch.id;
    let report: any;
    try { report = typeof task.result === "string" ? JSON.parse(task.result) : task.result; } catch { /* no worker report */ }
    // A fence changes the Task status without ending the fallback process.
    // Preserve the original obligation across recovery and require a genuine
    // worker report before treating a previously unrecorded Task as finished.
    worker.needs_stop ??= !(["completed", "failed"].includes(task.status) && report?.reportedBy === worker.terminal &&
      report?.outcome === (task.status === "completed" ? "succeeded" : "failed"));
    worker.settled = !worker.needs_stop;
    worker.incarnation = dispatch.process_incarnation;
    if (!worker.settled) {
      let terminal: any;
      try { terminal = orca("terminal", "show", "--terminal", worker.terminal).terminal; }
      catch (error) {
        if ((error as any).orca_code !== "terminal_gone") throw error;
        terminal = { connected: false };
      }
      if (!terminal || terminal.connected !== false && (resolve(terminal.worktreePath) !== resolve(config.worktree) ||
          `${terminal.ptyId}:${terminal.incarnationId}` !== worker.incarnation))
        fail("skip worker process changed; inspect its current terminal before stopping it");
    }
  }
  const intent = existing ?? { decision_id: decision.decision_id, stage: loadState().stage, skip_proposal: decision.skip_proposal, started_at: new Date().toISOString(), workers, completed: false };
  writeJson(path, intent);
  for (const worker of workers as any[]) {
    if (worker.stopped) continue;
    if (!worker.settled) {
      // Native supervised workers are stopped by this API. Fallback dispatches
      // are fenced only, so their exact proven terminal must also be closed.
      orca("orchestration", "worker-stop", "--dispatch", worker.dispatch);
      let terminal: any;
      try { terminal = orca("terminal", "show", "--terminal", worker.terminal).terminal; }
      catch (error) {
        if ((error as any).orca_code !== "terminal_gone") throw error;
        terminal = { connected: false };
      }
      if (terminal?.connected !== false) {
        if (!terminal || `${terminal.ptyId}:${terminal.incarnationId}` !== worker.incarnation)
          fail("skip cannot confirm the stopped worker's current process");
        if (orca("terminal", "close", "--terminal", worker.terminal).close?.ptyKilled !== true)
          fail("skip could not confirm worker termination; inspect its terminal before continuing");
      }
    }
    worker.stopped = true;
    writeJson(path, intent);
  }
  for (const worker of workers as any[]) {
    if (worker.handoff && existsSync(worker.handoff)) {
      const archived = resolve(runDir, "handoffs", `skipped-${sha(decision.decision_id)}-${worker.task}.json`);
      mkdirSync(dirname(archived), { recursive: true });
      if (!existsSync(archived)) renameSync(worker.handoff, archived);
    }
  }
  if (pending && !pending.accepted) writeJson(pendingFile, { accepted: true, skipped: pending.task, decision_id: decision.decision_id, reason: decision.reason });
  if (parallel && loadState().stage === "implement") {
    writeJson(resolve(runDir, "skip-stops", `${sha(decision.decision_id)}-parallel.json`), parallel);
    rmSync(parallelFile, { force: true });
  }
  const authors = loadAuthors();
  for (const [key, author] of Object.entries(authors)) if (workers.some((worker: any) => !worker.settled && worker.terminal === author.terminal)) delete authors[key];
  writeJson(authorsFile, authors);
  writeJson(path, { ...intent, completed: true, completed_at: new Date().toISOString() });
}
// A stopped process cannot be rolled back. Keep its durable obligation until a
// public skip commits, or a later public back/rework explicitly supersedes it.
function skipCommitIncomplete(state: State, config: Config): boolean {
  const directory = resolve(runDir, "skip-stops");
  if (!existsSync(directory)) return false;
  const decisions = new Map(allCoordinatorDecisions(runDir).map(item => [item.decision_id, item]));
  const results = listSkipResults(runDir);
  const identity = config.orca_run ?? state.run_id;
  for (const name of readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    const path = resolve(directory, name);
    let stop: any;
    try { stop = JSON.parse(readFileSync(path, "utf8")); }
    catch { return true; }
    if (stop.resolution) continue;
    const decision = decisions.get(stop.decision_id);
    if (!decision || decision.action !== "skip" || !Array.isArray(stop.workers)) return true;
    const stage = stop.stage ?? stop.workers.find((worker: any) => worker.stage)?.stage ??
      (decision.skip_stages?.includes("implement") ? "implement" : undefined);
    const proposal = stop.skip_proposal ?? decision.skip_proposal;
    const after = stop.started_at ?? decision.created_at;
    if (!stage || !proposal || !after) return true;
    const committed = (state.history ?? []).find(item => item.from === stage && item.outcome === "skipped" &&
      item.at >= after && results.some(result => result.stage === stage && result.run_id === identity &&
        result.authorization.run_id === identity && result.authorization.proposal_id === item.details?.skip_proposal &&
        (result.authorization.stages ?? [result.authorization.stage]).includes(stage) && result.recorded_at >= after));
    const superseded = (state.history ?? []).find(item => item.outcome === "sent_back" && item.details?.decision_id && item.at >= after);
    if (committed || superseded) {
      writeJson(path, { ...stop, resolution: committed ? "committed" : "superseded_by_coordinator",
        resolved_at: new Date().toISOString(), history_event: committed ?? superseded });
      continue;
    }
    return true;
  }
  return false;
}

function decisionRequestId(id: string) {
  const hex = sha(`workflow-decision:${id}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const supplementLaunchPath = (id: string) => resolve(runDir, "coordinator-launches", `${sha(id)}.json`);
function applySupplementLaunch(config: Config, decision: CoordinatorDecision, text: string, observeOnly = false): "applied" | "deferred" {
  const noticeKey = `supplement-start:${decision.decision_id}:${decisionRequestId(decision.decision_id)}`;
  const retireNotice = () => {
    const notice = listNotifications(runDir).find(item => item.run_id === config.orca_run && item.key === noticeKey);
    if (notice) retireStoredNotification(runDir, notice.id, "supplement startup has a definitive outcome");
  };
  if (listSupplements(runDir).some(item => item.decision_id === decision.decision_id && item.run_id === config.orca_run)) { retireNotice(); return "applied"; }
  const path = supplementLaunchPath(decision.decision_id);
  let launch: any = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  const pending = (reason: string) => {
    launch.last_error = reason; writeJson(path, launch);
    const notice = ensureNotification(runDir, { run: config.orca_run, coordinator: config.coordinator, key: noticeKey, kind: "supplement_start",
      body: `Supplement startup is not confirmed. Decision ${decision.decision_id}; original request ${launch.request_id}. First diagnostic: ${reason}. Read current last_error and full evidence in ${path}. Do not start or retry another worker for this uncertain request.`,
      source: { decision_id: decision.decision_id, request_id: launch.request_id, launch_path: path } });
    notifyCoordinatorNotification(config, notice.id);
    console.log(JSON.stringify({ event: "coordinator_dispatch_pending", id: decision.decision_id, request_id: launch.request_id, reason }));
    return "deferred" as const;
  };
  const failed = (reason: string, diagnostic: unknown): never => {
    launch.status = "rejected"; launch.diagnostic = diagnostic; launch.last_error = reason; writeJson(path, launch);
    retireNotice();
    throw new Error(reason);
  };
  let receipt: any;
  if (!launch) {
    if (observeOnly) return "deferred"; // An ended Run may observe reserved requests, never launch one.
    const state = loadState(), purpose = decision.purpose ?? "investigate";
    launch = { schema: 1, decision_id: decision.decision_id, run_id: config.orca_run, coordinator: config.coordinator,
      request_id: decisionRequestId(decision.decision_id), status: "unknown", source_state: { stage: state.stage, change_request: state.change_request },
      caller_timeout_ms: 90_000, worker_timeout_ms: 60_000, at: new Date().toISOString() };
    writeJson(path, launch); // Reserve before any external effect, including a killed caller.
    const boundary = purpose === "prepare" ? "Environment preparation only; do not implement requirements or edit product code." : "Read-only investigation; do not change product files.";
    try {
      receipt = orcaWithTimeout(launch.caller_timeout_ms, "orchestration", "worker-start", "--spec",
        `${text}\n${boundary} This supplemental work returns to ${decision.return_stage ?? state.stage}; scope: ${decision.scope ?? decision.verification_scope.join("; ")}. Do not implement pending or approved requirements through a supplement, approve anything, or advance a workflow stage. Report findings and durable result paths as worker_done (or orchestration ask if blocked). The original gate must explicitly receive and verify the results.`,
        "--worktree", "new-child", "--name", `investigate-${sha(decision.decision_id).slice(0, 8)}`, "--agent", "codex",
        "--timeout-ms", String(launch.worker_timeout_ms), "--run", config.orca_run, "--from", config.coordinator, "--retry-request", launch.request_id);
    } catch (error) {
      const detail = (error as any).orca_diagnostic;
      if (!detail) throw error;
      launch.diagnostic = detail;
      // A validation/pre-execution failure proves rejection; uncertain effects require a read, never another start.
      if (["invalid_argument", "native_not_found", "ENOENT"].includes(detail.code) && !detail.result &&
          !detail.error?.details && !detail.error?.receipt && !detail.error?.failedStage && !detail.error?.effects?.length && !detail.error?.residualResources?.length)
        return failed((error as Error).message, detail);
      return pending((error as Error).message);
    }
    launch.receipt = receipt; writeJson(path, launch);
    if (receipt?.runId && receipt.runId !== config.orca_run || receipt?.state && receipt.state !== "ready")
      return pending("worker-start has no matching ready receipt");
  } else {
    if (launch.run_id !== config.orca_run || launch.coordinator !== config.coordinator || launch.decision_id !== decision.decision_id || launch.request_id !== decisionRequestId(decision.decision_id))
      return pending("original supplemental request identity differs from the current binding");
    if (launch.status === "rejected") return failed(launch.last_error, launch.diagnostic);
    let observation: any;
    try { observation = orca("orchestration", "request-show", "--request", launch.request_id); }
    catch (error) {
      if (!(error as any).orca_diagnostic) throw error;
      launch.observation_error = (error as any).orca_diagnostic; return pending((error as Error).message);
    }
    launch.observation = observation; writeJson(path, launch);
    if (observation.requestId !== launch.request_id || observation.method !== "orchestration.workerStart") return pending("original request lookup identity or method differs");
    receipt = observation.receipt;
    if (receipt?.runId && receipt.runId !== config.orca_run) return pending("original worker-start receipt Run differs");
    if (observation.state === "completed" && receipt?.state === "failed")
      return failed(`Orca original worker-start failed at ${receipt.failedStage ?? "unknown stage"}: ${JSON.stringify(receipt.lastError ?? "no error details").slice(0, 280)}`, observation);
    if (observation.state !== "completed" || receipt?.state !== "ready") return pending("original worker-start has no definitive ready receipt yet");
    if (receipt.runId !== config.orca_run || !receipt.taskId || !receipt.dispatchId) return pending("original worker-start receipt Run/Task/Dispatch differs or is missing");
  }
  // Initial ready receipts and recovered receipts use the same identity and terminal-shape checks.
  {
    if (typeof receipt?.taskId !== "string" || !receipt.taskId || typeof receipt?.dispatchId !== "string" || !receipt.dispatchId)
      return pending("worker-start receipt is missing Task/Dispatch identity");
    let task: any, dispatch: any;
    try {
      task = orca("orchestration", "task-list", "--run", config.orca_run).tasks?.find((item: any) => item.id === receipt.taskId);
      dispatch = orca("orchestration", "dispatch-show", "--task", receipt.taskId).dispatch;
    } catch (error) {
      if (!(error as any).orca_diagnostic) throw error;
      launch.observation_error = (error as any).orca_diagnostic; return pending((error as Error).message);
    }
    const terminal = receipt.terminalHandle ?? receipt.terminal ?? receipt.assignee_handle ?? receipt.effects?.find((item: any) => item.kind === "terminal" && item.role === "agent")?.id;
    if (task?.run_id !== config.orca_run || task.dispatch_id && task.dispatch_id !== receipt.dispatchId || dispatch?.id !== receipt.dispatchId ||
        !coordinatorOwnsTask(task, dispatch, config.coordinator) || !terminal || dispatch.assignee_handle !== terminal)
      return pending("original worker-start Task/Dispatch/coordinator/worker identity differs");
    receipt = { ...receipt, terminalHandle: terminal };
  }
  registerSupplement(runDir, config.orca_run, launch.source_state, decision, receipt);
  launch.status = "registered"; launch.receipt = receipt; writeJson(path, launch);
  retireNotice();
  return "applied";
}
function reconcileEndedSupplementLaunches(config: Config): boolean {
  let unknown = false;
  for (const decision of pendingCoordinatorDecisions(runDir)) {
    if (!["investigate", "dispatch"].includes(decision.action) || !existsSync(supplementLaunchPath(decision.decision_id))) continue;
    try {
      if (applySupplementLaunch(config, decision, "", true) === "deferred") { unknown = true; continue; }
      settleCoordinatorDecision(runDir, decision.decision_id, "applied");
    } catch (error) {
      // Only a proven original-request failure settles rejection; all unexpected errors still surface.
      if (JSON.parse(readFileSync(supplementLaunchPath(decision.decision_id), "utf8")).status !== "rejected") throw error;
      settleCoordinatorDecision(runDir, decision.decision_id, "rejected", String(error).slice(0, 500));
    }
  }
  return unknown;
}
function decisionEffectObserved(decision: CoordinatorDecision): boolean {
  const state = loadState();
  if (decision.action === "hold_before") return existsSync(coordinatorStageHoldFile) &&
    JSON.parse(readFileSync(coordinatorStageHoldFile, "utf8")).decision_id === decision.decision_id;
  if (decision.action === "skip") return Boolean((state as any).skip_intents?.some((item: any) =>
    item.decision_id === decision.decision_id || item.decision_ids?.includes(decision.decision_id)));
  if (decision.action === "back" || decision.action === "rework")
    return Boolean(state.history?.some(item => item.outcome === "sent_back" && item.details?.decision_id === decision.decision_id));
  if (decision.action === "bug" || decision.action === "change") {
    const messageId = decision.user_source?.source_id ?? `coordinator-decision:${decision.decision_id}`;
    return Boolean((decision.action === "bug" ? state.bugs : state.changes)?.some(item => item.message_id === messageId));
  }
  return false;
}
function retryBootstrap(config: Config, decision: CoordinatorDecision): void {
  const path = resolve(runDir, "bootstrap-retries", `${sha(decision.decision_id)}.json`);
  const targetReceipt = resolve(decision.dispatch_receipt!);
  const parallel = decision.package_id && existsSync(parallelFile) ? JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress : undefined;
  const pending = decision.package_id ? parallel?.packages[decision.package_id] : existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
  const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  if (!previous) {
    if (loadState().stage !== decision.target_stage || decision.package_id && decision.target_stage !== "implement" ||
        !pending || pending.phase !== "dispatching" || resolve(pending.dispatch_receipt ?? "") !== targetReceipt ||
        !existsSync(targetReceipt) || sha(readFileSync(targetReceipt)) !== decision.receipt_sha256)
      fail("bootstrap retry no longer matches the stage and reserved receipt");
    const receipt = JSON.parse(readFileSync(targetReceipt, "utf8"));
    if (!bootstrapReadinessFailed(config, pending, receipt)) fail("bootstrap retry requires proven pre-Task readiness failure");
    const terminal = orca("terminal", "show", "--terminal", receipt.terminal).terminal;
    if (terminal?.handle !== receipt.terminal || terminal.worktreePath !== config.worktree ||
        `${terminal.ptyId}:${terminal.incarnationId}` !== (receipt.bootstrap_instance ?? receipt.created_instance))
      fail("bootstrap retry terminal identity changed or cannot be confirmed");
    const tasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks;
    if (!Array.isArray(tasks)) fail("bootstrap retry could not confirm native Tasks");
    for (const task of tasks) {
      if (task.run_id !== config.orca_run || typeof task.id !== "string" || !task.id) fail("bootstrap retry cannot confirm native Task identity");
      let report: any;
      try { report = typeof task.result === "string" ? JSON.parse(task.result) : task.result; } catch { /* not evidence of completion */ }
      if (["completed", "failed"].includes(task.status) && report?.provenance === "worker_report" &&
          typeof report.reportedBy === "string" && report.reportedBy &&
          report.outcome === (task.status === "completed" ? "succeeded" : "failed")) continue;
      // A draft with this exact brief is also uncertain; a failed task-create may have lost its response.
      if (pending.task_file && existsSync(pending.task_file) && task.spec === readFileSync(pending.task_file, "utf8").trim())
        fail("bootstrap retry found an existing Task for the reserved brief");
      const dispatch = orca("orchestration", "dispatch-show", "--task", task.id).dispatch;
      if (!dispatch || dispatch.run_id !== config.orca_run || dispatch.task_id !== task.id || typeof dispatch.assignee_handle !== "string")
        fail("bootstrap retry cannot confirm active Task identity");
      if (dispatch.assignee_handle === receipt.terminal) fail("bootstrap terminal already has an active or unconfirmed Task");
    }
    writeJson(path, { decision_id: decision.decision_id, receipt: targetReceipt, receipt_sha256: decision.receipt_sha256,
      reservation: pending, package_id: decision.package_id, stage: decision.target_stage, at: new Date().toISOString() });
  }
  // The authorization is durable before clearing the reservation. Recovery only clears THIS receipt.
  // Once a new attempt reserves a different receipt, replay cannot clear it or launch another worker.
  if (pending?.dispatch_receipt && resolve(pending.dispatch_receipt) === targetReceipt) {
    if (decision.package_id) {
      const item = parallel!.packages[decision.package_id];
      item.phase = "pending"; delete item.sent_at;
      item.dispatch_receipt = resolve(runDir, "dispatch-receipts", `bootstrap-retry-${sha(decision.decision_id)}.json`);
      writeJson(parallelFile, parallel);
    } else {
      const archive = resolve(runDir, "bootstrap-retries", `${sha(decision.decision_id)}-reservation.json`);
      renameSync(pendingFile, archive);
    }
  }
}
function applyCoordinatorDecision(config: Config, decision: CoordinatorDecision, inFlight: boolean): "applied" | "deferred" {
  if (["back", "bug", "change"].includes(decision.action) && inFlight) return "deferred";
  if (decision.action === "rework" && inFlight) {
    const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
    if (pending?.task && (decision.affected_tasks.length !== 1 || decision.affected_tasks[0] !== pending.task))
      fail(`rework must target only the pending Task ${pending.task}`);
    const packages = existsSync(parallelFile) ? Object.values(JSON.parse(readFileSync(parallelFile, "utf8")).packages ?? {}) as any[] : [];
    if (packages.some(item => item.phase === "dispatching" || item.phase === "dispatched") ||
        !pending?.task || !workerTaskSettled(runDir, pending.task)) return "deferred";
  }
  const text = decision.instruction ?? decision.user_source?.text ?? decision.source_ids.map(id =>
    String(listInbox(runDir).find(item => item.id === id)?.raw.body ?? "")).filter(Boolean).join("\n");
  switch (decision.action) {
    case "override": validateDecisionOverride(runDir, decision); return "applied";
    case "retry_bootstrap": retryBootstrap(config, decision); return "applied";
    case "skip": {
      const stages = decision.skip_stages!, scope = currentSkipScope(runDir, config.worktree);
      const authorization = stages.length === 1 ? requireSkipAuthorization(runDir, stages[0], scope, decision.skip_proposal)
        : requireSkipGroupAuthorization(runDir, stages, scope, decision.skip_proposal);
      if (authorization.proposal_id !== decision.skip_proposal) fail("skip authorization changed; inspect the recorded proposal");
      // Validate the same controller plan before stopping a worker or archiving its hand-in.
      controller(stages.length === 1 ? "skip-stage" : "skip-stages", ...stages.flatMap(stage => ["--stage", stage]),
        "--reason", decision.reason, "--decision-id", decision.decision_id, "--check-only");
      if (stages.includes(loadState().stage)) stopWorkersForSkip(config, decision);
      controller(stages.length === 1 ? "skip-stage" : "skip-stages", ...stages.flatMap(stage => ["--stage", stage]),
        "--reason", decision.reason, "--decision-id", decision.decision_id);
      return "applied";
    }
    case "archive": case "continue_original": return "applied";
    case "hold":
      writeJson(coordinatorHoldFile, { decision_id: decision.decision_id, reason: decision.reason, at: new Date().toISOString() });
      return "applied";
    case "hold_before": {
      const stage = decision.target_stage!;
      const current = loadState();
      if (!Object.hasOwn(runWorkflow(current).stages ?? {}, stage)) fail(`unknown hold target stage ${stage}`);
      if (stage === current.stage && inFlight) fail(`Task already exists in ${stage}; hold_before must be set before dispatch`);
      const scheduled = existsSync(coordinatorStageHoldFile) ? JSON.parse(readFileSync(coordinatorStageHoldFile, "utf8")) : undefined;
      if (scheduled?.status === "pending" && scheduled.decision_id !== decision.decision_id)
        fail(`stage hold ${scheduled.decision_id} is already pending`);
      writeJson(coordinatorStageHoldFile, { decision_id: decision.decision_id, target_stage: stage,
        reason: decision.reason, status: "pending", at: new Date().toISOString() });
      return "applied";
    }
    case "release":
      if (!existsSync(coordinatorHoldFile)) {
        if (existsSync(resolve(runDir, "coordinator-releases", `${sha(decision.decision_id)}.json`))) return "applied";
        fail("this Run is not held by a coordinator decision");
      }
      writeJson(resolve(runDir, "coordinator-releases", `${sha(decision.decision_id)}.json`),
        { decision_id: decision.decision_id, at: new Date().toISOString() });
      if (existsSync(coordinatorStageHoldFile)) {
        const scheduled = JSON.parse(readFileSync(coordinatorStageHoldFile, "utf8"));
        const held = JSON.parse(readFileSync(coordinatorHoldFile, "utf8"));
        if (scheduled.status === "pending" && scheduled.decision_id === held.decision_id)
          writeJson(coordinatorStageHoldFile, { ...scheduled, status: "activated", activated_at: new Date().toISOString() });
      }
      rmSync(coordinatorHoldFile);
      return "applied";
    case "answer":
      if (decision.source_ids.length !== 1) fail("answer needs exactly one Orca question message");
      replyToQuestion(runDir, decision.source_ids[0], text, "coordinator", undefined, undefined, ade);
      return "applied";
    case "direct": case "request_evidence": {
      if (decision.affected_tasks.length !== 1) fail(`${decision.action} needs one active Task`);
      const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
      const packages = existsSync(parallelFile) ? Object.values(JSON.parse(readFileSync(parallelFile, "utf8")).packages ?? {}) as any[] : [];
      const target = [pending, ...packages].find(item => item?.task === decision.affected_tasks[0] && item.phase === "dispatched");
      if (!target?.dispatch_receipt || !existsSync(target.dispatch_receipt)) fail(`Task ${decision.affected_tasks[0]} is not an active dispatch`);
      const receipt = JSON.parse(readFileSync(target.dispatch_receipt, "utf8"));
      if (receipt.task !== decision.affected_tasks[0] || receipt.run !== config.orca_run || !receipt.dispatch) fail("active Task receipt identity differs");
      orca("orchestration", "send", "--from", config.coordinator, "--to", `dispatch:${receipt.dispatch}`, "--run", config.orca_run,
        "--type", "status", "--subject", `Coordinator decision ${decision.decision_id}`, "--body", text,
        "--retry-request", decisionRequestId(decision.decision_id));
      return "applied";
    }
    case "receive_supplement": {
      const item = listSupplements(runDir).find(item => item.decision_id === decision.supplement);
      const tasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks;
      if (!Array.isArray(tasks)) fail("cannot verify native supplemental Task settlement");
      if (item) {
        const dispatch = orca("orchestration", "dispatch-show", "--task", item.task).dispatch;
        if (!dispatch || dispatch.id !== item.dispatch || dispatch.task_id !== item.task || dispatch.run_id !== config.orca_run || dispatch.assignee_handle !== item.terminal)
          fail("supplement native Dispatch identity differs");
      }
      receiveSupplement(runDir, config.orca_run, decision, tasks, readSupplementDispatch);
      return "applied";
    }
    case "investigate": case "dispatch": {
      if (existsSync(supplementLaunchPath(decision.decision_id))) return applySupplementLaunch(config, decision, text);
      if (!text.trim()) fail(`${decision.action} needs an investigation brief`);
      const purpose = decision.purpose ?? "investigate";
      if (!["investigate", "prepare"].includes(purpose)) fail("supplements cannot implement; use the main workflow back/rework/bug/change/direct paths");
      const state = loadState();
      if (decision.return_stage && !Object.hasOwn(runWorkflow(state).stages, decision.return_stage)) fail("unknown supplement return stage");
      return applySupplementLaunch(config, decision, text);
    }
    case "rework": redoStage(config, decision.reason, decision.decision_id); return "applied";
    case "back": backTo(config, decision.target_stage ?? fail("back needs a target stage"),
      `${decision.reason}\nVerify these scenarios: ${decision.verification_scope.join("; ")}`, decision.decision_id); return "applied";
    case "bug": case "change": {
      if (!text.trim()) fail(`${decision.action} needs the report text`);
      const fromUser = decision.user_source && ["conversation", "email"].includes(decision.user_source.channel);
      const messageId = fromUser ? decision.user_source!.source_id : `coordinator-decision:${decision.decision_id}`;
      const state = loadState();
      if ((decision.action === "bug" ? state.bugs : state.changes)?.some(item => item.message_id === messageId)) return "applied";
      controller(decision.action, "--text", text, "--actor", fromUser ? "user" : "coordinator",
        "--channel", fromUser ? decision.user_source!.channel : "coordinator",
        "--message-id", messageId);
      return "applied";
    }
  }
}

async function loopThroughOutages(config: Config) {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try { return await loop(config); }
    catch (error) {
      const message = (error as Error).message;
      if (error instanceof AgentDecisionUnavailable) {
        const state = loadState();
        writeJson(coordinatorHoldFile, { decision_id: `judgment:${state.stage}`, reason: message, at: new Date().toISOString() });
        tellCoordinator(config, state, `judgment:${state.stage}:${sha(message)}`, `[workflow runner] Agent judgment could not be executed at ${state.stage}: ${message}. The original phase and handoff are unchanged. Read decision-inputs, ask the agent to clarify or record an override, then release the hold. Do not substitute a default rerun.`);
        console.log(JSON.stringify({ event: "agent_judgment_pending", stage: state.stage, reason: message }));
        if (!config.question_router_enabled || config.resident === false) return;
        continue;
      }
      if (Date.now() - started > 600_000) attempt = 0;
      if ((error as any)?.notification_busy) {
        recordNotificationFault("notification-lock", error);
        if (!config.question_router_enabled || config.resident === false) return;
        await Bun.sleep(pollMs(config)); continue;
      }
      const unavailable = typeof (error as any).orca_unavailable === "boolean"
        ? (error as any).orca_unavailable : orcaOutage(message);
      if (!unavailable || attempt >= OUTAGE_WAITS_MS.length) throw error;
      console.log(JSON.stringify({ event: "orca_outage_retry", reason: message.slice(0, 300), wait_seconds: OUTAGE_WAITS_MS[attempt] / 1000 }));
      await Bun.sleep(OUTAGE_WAITS_MS[attempt]);
    }
  }
}

async function loop(config: Config) {
  // The bound project directory may disappear while this receiver is running.
  // Keep subprocesses anchored to persistent Run state until the park check settles.
  process.chdir(runDir);
  const resident = config.question_router_enabled === true && config.resident !== false;
  let lastWait = "";
  let missingChecks = 0;
  let worktreeUnknown = false;
  let lastWorktreeCheckAt = -Infinity;
  const worktreeCheckMs = Number(process.env.ORCA_WORKFLOW_WORKTREE_CHECK_SECONDS ?? "30") * 1000;
  if (!Number.isFinite(worktreeCheckMs) || worktreeCheckMs < 1000 || worktreeCheckMs > 3600_000)
    fail("ORCA_WORKFLOW_WORKTREE_CHECK_SECONDS must be 1..3600");
  const park = (reason: string, trigger: "manual" | "worktree_missing") => {
    writeJson(parkFile, { status: "parked", reason, trigger, worktree: config.worktree, at: new Date().toISOString() });
    writeJson(resolve(runDir, "runner-mode.json"), { mode: "parked", stage: loadState().stage, reason, since: new Date().toISOString() });
    console.log(JSON.stringify({ event: "runner_parked", reason, trigger, run: config.orca_run }));
  };
  // While the Run waits on a person (the coordinator or the user) every round still asks Orca for messages, tasks and
  // terminals, each call starting Orca's command line. Once such a wait has lasted a while the rounds come far less
  // often; a decision, an answer or anything else written into the Run directory ends the rest at once. Waits on
  // Orca itself (a worker's turn to start, a package at work) keep the Run's own pace.
  const ON_ORCA = ["dispatch_bootstrap_unready", "dispatch_turn_unconfirmed", "quota_switch_unconfirmed", "package_wait", "answer_hold"];
  // Recover the last wait before observing this process's first round. A restart alone
  // cannot retire its receipt; only an actual non-wait round or a terminal Run can.
  const waitNoticePath = resolve(runDir, "runner-wait-notice.json");
  const restoredWait = readNotice(waitNoticePath), restoredMode = readRunnerMode(resolve(runDir, "runner-mode.json"));
  const waitRecords = listNotifications(runDir).filter(item => item.kind === "wait" && ["pending", "received"].includes(item.status));
  const validWaitKey = (value: unknown) => typeof value === "string" && /^[^:]+:[^:]+$/.test(value) ? value : undefined;
  const modeWaitKey = restoredMode?.mode === "awaiting_decision" ? `${restoredMode.stage}:${restoredMode.reason}` : undefined;
  const recordFor = (identity?: string) => identity ? waitRecords.find(item =>
    `${(item.source as any)?.stage}:${(item.source as any)?.reason}` === identity && item.key.startsWith(`wait:${identity}:`)) : undefined;
  const currentStage = loadState().stage;
  const activeWait = recordFor(validWaitKey(restoredWait.key)) ?? recordFor(validWaitKey(modeWaitKey)) ??
    waitRecords.find(item => (item.source as any)?.stage === currentStage);
  const staleIdentity = validWaitKey(restoredWait.key) ?? validWaitKey(modeWaitKey);
  const retiredWait = staleIdentity && listNotifications(runDir).some(item => item.kind === "wait" && item.status === "obsolete" &&
    `${(item.source as any)?.stage}:${(item.source as any)?.reason}` === staleIdentity && item.key.startsWith(`wait:${staleIdentity}:`));
  let waitKey = activeWait ? `${(activeWait.source as any).stage}:${(activeWait.source as any).reason}`
    : retiredWait ? "" : validWaitKey(restoredWait.key) ?? validWaitKey(modeWaitKey) ?? "";
  let waitSince = activeWait?.created_at_ms ?? (Number(restoredWait.at_ms) || Date.parse(restoredMode?.since ?? "") || Date.now());
  let waitedThisRound = !!waitKey;
  lastWait = waitKey;
  // The Run directory and the directories one and two levels under it (skip authorizations lie two levels down):
  // whatever is written there by rename, as the workflow's own files are, changes its directory's time.
  const under = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => resolve(dir, entry.name)); } catch { return []; } };
  const changedLocally = () => { const first = under(runDir); return [runDir, ...first, ...first.flatMap(under)]
    .map(dir => { try { return `${dir}:${statSync(dir).mtimeMs}`; } catch { return dir; } }).join(","); };
  // Asking Orca "any message yet?" every round starts its command line each time. One command-line process told to
  // wait for the next message to the coordinator stands in for those: while it waits there is nothing new, and it
  // ends the moment something arrives. It only looks (nothing is marked read); the round that follows receives.
  // Where it returns at once (messages left unread, an Orca without the wait), the rounds keep their own pace.
  // Only what workers send wakes the wait. The coordinator's own notes on its decisions (type "status", sent to the
  // Run for the record) are read by no one and stay unread for good: a wait for any unread message would return at once.
  const WAIT_FOR_TYPES = "worker_done,heartbeat,question,escalation";
  let listener: { ended: boolean; process: ReturnType<typeof Bun.spawn> } | undefined, listenerUseless = 0;
  process.on("exit", () => { try { listener?.process.kill(); } catch { /* already gone */ } rmSync(resolve(tmpdir(), `orca-wait-${process.pid}.json`), { force: true }); });
  const orcaListens = () => {
    if (process.env.ORCA_WORKFLOW_ORCA_WAIT === "0" || WAIT_REST_MS <= pollMs(config) || listenerUseless >= 3) return undefined;
    if (listener && !listener.ended) return listener;
    try {
      // What the wait answered is kept outside the Run directory (a write there would end the rest it serves).
      const answer = resolve(tmpdir(), `orca-wait-${process.pid}.json`);
      const started = Date.now(), waiting = { ended: false, process: Bun.spawn([ade, "orchestration", "check", "--terminal", config.coordinator, "--run", config.orca_run,
        "--peek", "--wait", "--timeout-ms", "240000", "--types", WAIT_FOR_TYPES, "--json"], { stdin: "ignore", stdout: Bun.file(answer), stderr: "ignore" }) };
      waiting.process.unref();   // the runner ends when its own work does, not when this wait does
      waiting.process.exited.then(code => { waiting.ended = true; listenerUseless = Date.now() - started < 2000 ? listenerUseless + 1 : 0;
        // A wait that returns at once is of no use; what it returned says why (messages left unread, of which kinds, or an error).
        if (listenerUseless) {
          let said: any = {};
          try { said = JSON.parse(readFileSync(answer, "utf8")); } catch { /* nothing readable */ }
          const messages: any[] = said?.result?.messages ?? [];
          console.log(JSON.stringify({ event: "orca_wait_returned_at_once", exit_code: code, messages: messages.length,
            types: [...new Set(messages.map(message => message?.type))], oldest: messages[0]?.created_at, error: said?.error?.code }));
        }
        if (listenerUseless === 3) console.log(JSON.stringify({ event: "orca_wait_not_used", reason: "Orca's wait for a message returned at once three times" })); });
      return listener = waiting;
    } catch { listenerUseless = 3; return undefined; }
  };
  // A park request written while a round was under way came after that round looked for one and before its rest
  // began watching the Run directory: the rest is skipped, so the next round takes it at once.
  const parkAsIs = () => { try { return existsSync(parkFile) ? readFileSync(parkFile, "utf8") : ""; } catch { return ""; } };
  let parkAtRoundStart = parkAsIs();
  // A rest of up to the long wait, ended by a message from Orca or by anything written into the Run directory.
  const restUntilNews = async () => {
    if (parkAsIs() !== parkAtRoundStart) { await Bun.sleep(pollMs(config)); return true; }
    const waiting = orcaListens();
    if (!waiting) return false;
    const before = changedLocally(), started = Date.now(), until = started + WAIT_REST_MS;
    while (!waiting.ended && Date.now() < until && changedLocally() === before) await Bun.sleep(Math.min(pollMs(config), 1000));
    // Never shorter than the Run's own pace: a worker saving files into the Run directory does not bring rounds closer together.
    const short = pollMs(config) - (Date.now() - started);
    if (short > 0) await Bun.sleep(short);
    return true;
  };
  const restWhileWaiting = async (reason: string) => {
    if (ON_ORCA.includes(reason) || WAIT_REST_MS <= pollMs(config) || Date.now() - waitSince < WAIT_SLOW_AFTER_MS) return Bun.sleep(pollMs(config));
    if (await restUntilNews()) return;
    if (parkAsIs() !== parkAtRoundStart) return Bun.sleep(pollMs(config));
    const before = changedLocally(), until = Date.now() + WAIT_REST_MS;
    while (Date.now() < until && changedLocally() === before) await Bun.sleep(Math.min(pollMs(config), 1000));
  };
  const retireWaitEpisode = (identity: string) => {
    const [stage, reason] = identity.split(":");
    for (const item of listNotifications(runDir).filter(item => item.kind === "wait" && ["pending", "received"].includes(item.status) &&
      (item.source as any)?.stage === stage && (item.source as any)?.reason === reason && item.key.startsWith(`wait:${identity}:`)))
      retireNotification(runDir, item.id, "the recorded wait condition ended");
  };
  const waitForDecision = async (stage: string, reason: string, detail?: string) => {
    if (!resident) return false;
    const key = `${stage}:${reason}`;
    if (lastWait && lastWait !== key) retireWaitEpisode(lastWait);
    // One wait lasts for as long as every round ends in it, whatever else a round resets on its way here.
    const begins = waitKey !== key;
    if (begins) { waitKey = key; waitSince = Date.now(); }
    waitedThisRound = true;
    // A retained notice is not proof that mode survived park/resume or a crash.
    const modePath = resolve(runDir, "runner-mode.json");
    const mode = readRunnerMode(modePath);
    const waitPrefix = `wait:${key}:`;
    const existingWait = listNotifications(runDir).find(item => item.kind === "wait" && ["pending", "received"].includes(item.status) &&
      (item.source as any)?.stage === stage && (item.source as any)?.reason === reason && item.key.startsWith(waitPrefix));
    const existingEpisode = existingWait?.key.slice(waitPrefix.length);
    if (mode?.mode === "awaiting_decision" && mode.stage === stage && mode.reason === "coordinator_hold" && reason !== "coordinator_hold" && !existsSync(coordinatorHoldFile))
      retireWaitEpisode(`${stage}:coordinator_hold`);
    const modeEpisode = mode?.wait_id ?? existingEpisode ?? mode?.since ?? "legacy";
    // A crash may leave the old mode after its matter was retired. Never revive that episode.
    const modeRetired = listNotifications(runDir).some(item => item.kind === "wait" && item.status === "obsolete" && item.key === `${waitPrefix}${modeEpisode}`);
    const modeMatches = mode?.mode === "awaiting_decision" && mode.stage === stage && mode.reason === reason && !modeRetired;
    if (lastWait !== key || !modeMatches || !mode?.wait_id && !!existingWait) {
      writeJson(modePath, { mode: "awaiting_decision", stage, reason, ...(detail ? { detail } : {}),
        since: modeMatches ? mode.since ?? new Date(existingWait?.created_at_ms ?? Date.now()).toISOString() : new Date(existingWait?.created_at_ms ?? Date.now()).toISOString(),
        wait_id: modeMatches ? mode.wait_id ?? existingEpisode ?? randomUUID() : existingEpisode ?? randomUUID() });
      lastWait = key;
    }
    const currentMode = readRunnerMode(modePath) ?? {};
    const waitEpisode = currentMode.mode === "awaiting_decision" && currentMode.stage === stage && currentMode.reason === reason
      ? currentMode.wait_id ?? existingEpisode ?? currentMode.since ?? "legacy" : existingEpisode ?? "legacy";
    const noticePath = resolve(runDir, "runner-wait-notice.json");
    const legacyWaitNotice = readNotice(noticePath);
    let notification: any;
    if (reason === "user_reply") {
      for (const item of listNotifications(runDir).filter(item => item.kind === "wait" && item.status === "pending" &&
        (item.source as any)?.stage === stage && ["worker_question", "answer_hold"].includes((item.source as any)?.reason)))
        retireNotification(runDir, item.id, "question was routed to the user");
      retireWaitEpisode(key);
      if (!legacyWaitNotice.corrupt) rmSync(noticePath, { force: true });
    } else {
      notification = deliverCoordinatorNotification(config, `wait:${key}:${waitEpisode}`, "wait",
        `Run ${config.orca_run} is waiting at ${stage} (${reason}). Review the persisted Run state and record the needed coordinator response.`,
        { stage, reason, detail });
      if (notification && !legacyWaitNotice.corrupt) writeJson(noticePath, { key, notification_id: notification.id, instance_id: notification.instance_id,
        status: notification.status, transport_started: notification.attempts?.at(-1)?.state === "turn_started", request_id: notification.attempts?.at(-1)?.request_id,
        attempting: notification.attempts?.at(-1)?.state === "attempting", at_ms: Date.now() });
    }
    // Message archive is not a continuation of a blocked gate. Observe facts only;
    // no heartbeats/chat inspection, new dispatch, acceptance or user approval here.
    try {
      checkContinuation(runDir, { run: config.orca_run, stage, reason,
        notification: notification ?? (existsSync(noticePath) ? JSON.parse(readFileSync(noticePath, "utf8")) : undefined) }, {
        now: Date.now, graceMs: Number(process.env.ORCA_WORKFLOW_CONTINUATION_GRACE_SECONDS ?? "300") * 1000,
        retryMs: Number(process.env.ORCA_WORKFLOW_NOTIFICATION_RETRY_MS ?? 300_000),
        tasks: () => readContinuationTasks(runDir, config.orca_run, ade),
        notify: (text, requestId) => {
          const args = coordinatorSendArgs(config, text, requestId);
          return coordinatorSendReceipt(config.coordinator, orca(...args), args[args.indexOf("--retry-request") + 1]);
        },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: "continuation_observation_failed", stage, reason, error: String(error).slice(0, 300) }));
    }
    await restWhileWaiting(reason);
    return true;
  };
  const githubWaitFile = resolve(runDir, "runner-github-read-wait.json");
  const githubRetryMs = secondsFrom("ORCA_WORKFLOW_GITHUB_RETRY_SECONDS", 30);
  if (!Number.isFinite(githubRetryMs) || githubRetryMs < 1000) fail("ORCA_WORKFLOW_GITHUB_RETRY_SECONDS must be at least 1");
  const githubIdentity = () => {
    const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : {};
    return JSON.stringify([loadState().stage, pending.task, pending.dispatch_receipt, pending.handoff]);
  };
  const githubReadDeferred = () => {
    if (!resident || !existsSync(githubWaitFile)) return false;
    const waiting = JSON.parse(readFileSync(githubWaitFile, "utf8"));
    return waiting.identity === githubIdentity() && Date.now() < waiting.next_attempt_at_ms;
  };
  const waitForGitHub = async (error: unknown, stage: string) => {
    if (!(error instanceof GitHubReadUnavailable)) return false;
    if (!resident) return false;
    writeJson(githubWaitFile, { identity: githubIdentity(), stage, reason: error.message,
      next_attempt_at_ms: Date.now() + githubRetryMs, at: new Date().toISOString() });
    console.log(JSON.stringify({ event: "github_read_unavailable", stage, reason: error.message }));
    await waitForDecision(stage, "github_read_unavailable");
    return true;
  };
  while (true) {
    // Bookkeeping can continue before the wait is checked (for example after an
    // archive decision). Only a real working round below retires the old wait;
    // another wait's key and terminal Run states handle their own retirement.
    waitedThisRound = false;
    parkAtRoundStart = parkAsIs();
    const initialState = loadState();
    if (["complete", "cancelled"].includes(initialState.stage)) {
      const unknownLaunches = reconcileEndedSupplementLaunches(config);
      sweepCoordinatorNotifications(config, initialState.stage);
      if (initialState.stage === "complete" && !notifyMergeCompletion(config, initialState, resident)) {
        await Bun.sleep(completionPollMs(config));
        continue;
      }
      rmSync(waitNoticePath, { force: true });
      for (const retained of Object.keys(loadAuthors())) releaseAuthor(config, retained);
      writeJson(resolve(runDir, "runner-mode.json"), { mode: unknownLaunches ? "awaiting_decision" : "finished", stage: initialState.stage,
        ...(unknownLaunches ? { reason: "supplement_start_unknown" } : {}), since: new Date().toISOString() });
      console.log(JSON.stringify({ event: "paused", stage: initialState.stage, run_id: initialState.run_id }));
      return;
    }
    // Keep receiving and honor an explicit park while filesystem recovery blocks stage work.
    reconcileAppliedCoordinatorDecisions(runDir);
    const questions = config.question_router_enabled ? scanOrcaQuestions(runDir, ade) : [];
    if (config.question_router_enabled) {
      pauseWorkerNudges(questions.filter(q => q.status !== "unattributed").map(q => q.task_id));
      drainOrcaMailbox(runDir, ade);
      reconcileWorkerRecovery(config);
      confirmBackgroundReceiver(config);
    } else confirmBackgroundReceiver(config);
    if (config.question_router_enabled || listInbox(runDir, "received").some(x => x.type === "coordinator_decision_rejected"))
      notifyCoordinatorInbox(config);
    observeStateConflicts(config, loadState(), undefined, githubReadDeferred());
    const parkRequest = readPark();
    if (parkRequest?.status === "requested" && !hasUnsettledWorkers()) { park(parkRequest.reason, "manual"); return; }
    if (worktreeUnknown || Date.now() - lastWorktreeCheckAt >= worktreeCheckMs) {
      lastWorktreeCheckAt = Date.now();
      const present = projectDirectoryState(config.worktree, config.worktree_identity);
      if (present === "unavailable" || present === "replaced") {
        worktreeUnknown = true;
        if (!resident) fail(`Run worktree is ${present}: ${config.worktree}; no stage will advance`);
        await waitForDecision(initialState.stage, present === "replaced" ? "worktree_replaced" : "worktree_unavailable");
        continue;
      }
      worktreeUnknown = false;
      if (present === "missing") {
        if (++missingChecks >= 2) { park("worktree_missing", "worktree_missing"); return; }
      } else {
        missingChecks = 0;
      }
    }
    if (missingChecks) {
      await Bun.sleep(pollMs(config));
      continue;
    }
    if (readPark()?.status === "parked") return;
    reconcilePending(config);
    const state = loadState();
    if (["complete", "cancelled"].includes(state.stage)) {
      const unknownLaunches = reconcileEndedSupplementLaunches(config);
      sweepCoordinatorNotifications(config, state.stage);
      if (state.stage === "complete" && !notifyMergeCompletion(config, state, resident)) {
        await Bun.sleep(completionPollMs(config));
        continue;
      }
      rmSync(waitNoticePath, { force: true });
      for (const retained of Object.keys(loadAuthors())) releaseAuthor(config, retained);
      writeJson(resolve(runDir, "runner-mode.json"), { mode: unknownLaunches ? "awaiting_decision" : "finished", stage: state.stage,
        ...(unknownLaunches ? { reason: "supplement_start_unknown" } : {}), since: new Date().toISOString() });
      console.log(JSON.stringify({ event: "paused", stage: state.stage, run_id: state.run_id }));
      return;
    }
    // Stage mutations wait for a verified worktree; message receipt above stays live.
    // Fix stages update the implementation notes as they change the code; record the current version
    // so later stages that read the notes do not stop on a stale digest.
    const notes = state.artifacts?.implementation;
    if (notes && existsSync(notes.path) && sha(readFileSync(notes.path)) !== notes.sha256 &&
        ["unit_verify", "code_review", "review_fix", "e2e_verify", "test_fix", "test_acceptance", "docs_update", "docs_review", "create_pr", "report", "merge_approval"].includes(state.stage)) {
      controller("record", "--artifact", "implementation", "--file", notes.path);
      console.log(JSON.stringify({ event: "implementation_notes_updated", stage: state.stage, path: notes.path }));
      continue;
    }
    // A requirement change waits for the worker in flight to hand in, then sends the Run back to the Spec.
    const inFlight = existsSync(pendingFile) && !JSON.parse(readFileSync(pendingFile, "utf8")).accepted ||
      // Only packages at work hold a change back; a stopped or not yet started one does not.
      existsSync(parallelFile) && Object.values((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).packages).some(item => item.phase === "dispatching" || item.phase === "dispatched");
    let decided = false, rejected = false;
    for (const decision of pendingCoordinatorDecisions(runDir)) {
      if (workflowStateVersion(runDir) !== decision.expected_state_version &&
          !(["investigate", "dispatch"].includes(decision.action) && existsSync(supplementLaunchPath(decision.decision_id)))) {
        if (decisionEffectObserved(decision)) {
          if (["back", "rework"].includes(decision.action)) finishBackIntent(config, decision.decision_id);
          settleCoordinatorDecision(runDir, decision.decision_id, "applied");
          console.log(JSON.stringify({ event: "coordinator_decision_recovered", id: decision.decision_id }));
          continue;
        }
        settleCoordinatorDecision(runDir, decision.decision_id, "rejected", "Run state changed before the decision could be applied");
        rejected = true;
        console.log(JSON.stringify({ event: "coordinator_decision_rejected", id: decision.decision_id, reason: "stale_state" }));
        continue;
      }
      try {
        const pending = existsSync(pendingFile) ? JSON.parse(readFileSync(pendingFile, "utf8")) : undefined;
        const activePackages = existsSync(parallelFile) && Object.values((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).packages)
          .some(item => item.phase === "dispatching" || item.phase === "dispatched");
        const settledHandIn = ["back", "bug", "change"].includes(decision.action) && pending?.task && !pending.accepted &&
          !activePackages && workerTaskSettled(runDir, pending.task);
        if (applyCoordinatorDecision(config, decision, Boolean(inFlight && !settledHandIn)) === "deferred") continue;
        settleCoordinatorDecision(runDir, decision.decision_id, "applied");
        console.log(JSON.stringify({ event: "coordinator_decision_applied", id: decision.decision_id, action: decision.action }));
        decided = true;
        break;
      } catch (error) {
        // A reserved request may have external effects even if local bookkeeping failed.
        if (["investigate", "dispatch"].includes(decision.action) && existsSync(supplementLaunchPath(decision.decision_id)) &&
            JSON.parse(readFileSync(supplementLaunchPath(decision.decision_id), "utf8")).status !== "rejected") throw error;
        if (decisionEffectObserved(decision)) throw error;
        settleCoordinatorDecision(runDir, decision.decision_id, "rejected", String(error).slice(0, 500));
        rejected = true;
        console.log(JSON.stringify({ event: "coordinator_decision_rejected", id: decision.decision_id, reason: String(error).slice(0, 500) }));
      }
    }
    if (rejected) notifyCoordinatorInbox(config); // One batch, including before a one-shot runner exits.
    if (decided) continue;
    if (existsSync(coordinatorStageHoldFile)) {
      const scheduled = JSON.parse(readFileSync(coordinatorStageHoldFile, "utf8"));
      if (scheduled.status === "pending" && scheduled.target_stage === state.stage && !existsSync(coordinatorHoldFile)) {
        writeJson(coordinatorHoldFile, { decision_id: scheduled.decision_id, reason: scheduled.reason,
          target_stage: state.stage, at: new Date().toISOString() });
        writeJson(coordinatorStageHoldFile, { ...scheduled, status: "activated", activated_at: new Date().toISOString() });
        console.log(JSON.stringify({ event: "coordinator_stage_hold_activated", stage: state.stage, id: scheduled.decision_id }));
        continue;
      }
    }
    if (skipCommitIncomplete(state, config)) {
      if (!resident) {
        writeJson(resolve(runDir, "runner-mode.json"), { mode: "awaiting_decision", stage: state.stage, reason: "skip_commit_incomplete", since: new Date().toISOString() });
        console.log(JSON.stringify({ event: "skip_commit_incomplete", stage: state.stage }));
      }
      if (await waitForDecision(state.stage, "skip_commit_incomplete")) continue;
      return;
    }
    if (existsSync(coordinatorHoldFile)) {
      if (!resident) writeJson(resolve(runDir, "runner-mode.json"), { mode: "awaiting_decision", stage: state.stage,
        reason: "coordinator_hold", since: new Date().toISOString() });
      if (await waitForDecision(state.stage, "coordinator_hold")) continue;
      return;
    }
    if (existsSync(githubWaitFile)) {
      // Old versions wrote resident backoff files even for one-shot runners. A one-shot
      // resume must recheck the read and either advance or fail visibly, never exit idle.
      if (githubReadDeferred()) {
        if (await waitForDecision(state.stage, "github_read_unavailable")) continue;
        return;
      }
      rmSync(githubWaitFile, { force: true });
    }
    if ((state as any).skip_intents?.some((item: any) => item.remaining.includes(state.stage))) {
      try { controller("apply-planned-skip"); }
      catch (error) {
        console.log(JSON.stringify({ event: "planned_skip_unavailable", stage: state.stage, reason: String(error) }));
        if (await waitForDecision(state.stage, "planned_skip_unavailable")) continue;
        return;
      }
      continue;
    }
    if (state.changes?.some(change => !change.applied_at) && !inFlight && !["complete", "blocked", "cancelled"].includes(state.stage)) {
      controller("apply-change");
      continue;
    }
    // A bug the user reported goes back into the test loop once the worker in flight has handed in.
    // Where it may be applied is workflow.yaml's (events.bug_reported / change_landed accepted_at).
    const openBugs = (state.bugs ?? []).filter(bug => !bug.applied_at);
    if (openBugs.length && !inFlight && acceptedAt(runWorkflow(state), state as any, openBugs[0].kind === "change" ? "change_landed" : "bug_reported")) {
      controller("apply-bug");
      continue;
    }
    if (["blocked", "clarify"].includes(state.stage)) {
      if (!resident || lastWait !== `${state.stage}:stage_pause`) {
        console.log(JSON.stringify({ event: state.stage === "clarify" ? "question_pending" : "paused", stage: state.stage,
          run_id: state.run_id, ...(["clarify", "blocked"].includes(state.stage) ? notifyHint() : {}), ...(state.pending_question ? { question_file: state.pending_question.path,
            question: JSON.parse(readFileSync(state.pending_question.path, "utf8")) } : {}) }));
      }
      if (await waitForDecision(state.stage, "stage_pause")) continue;
      return;
    }
    if (state.stage === "implementation_approval" && state.change_preapproved) { controller("approve-change"); continue; }
    if (state.stage === "change_approval" && trySmallChange(config, state)) continue;
    sweepCoordinatorNotifications(config, state.stage);
    if (checksFailedBeforeApproval(config, state)) continue;
    // A mode the user chose that starts work without waiting for their approval: their choice of it is the authorization.
    if (state.stage === "implementation_approval" && !config.authorization_text && !state.change_preapproved && modeSetting(state, "approval") === "auto") {
      controller("approve-mode");
      console.log(JSON.stringify({ event: "development_mode_approved", mode: (state as any).development_mode, next: loadState().stage }));
      continue;
    }
    if (["merge_approval", "change_approval"].includes(state.stage) || state.stage === "implementation_approval" && !config.authorization_text) {
      approvalSummary(state);
      const request = agentMailPath(state, "approval").path;
      const reply = existsSync(request) ? JSON.parse(readFileSync(request, "utf8")).reply : undefined;
      if (reply) {
        // The coordinator reads the email as it reads a reply in conversation, then records the decision.
        console.log(JSON.stringify({ event: "email_reply_pending", stage: state.stage, run_id: state.run_id, request,
          from: reply.from, received_at: reply.received_at, body: reply.body, decisions: DECISIONS[state.stage] }));
        if (await waitForDecision(state.stage, "email_reply")) continue;
        return;
      }
      console.log(JSON.stringify({ event: "approval_pending", stage: state.stage, run_id: state.run_id, ...notifyHint() }));
      if (await waitForDecision(state.stage, "approval")) continue;
      return;
    }
    // A merge worker sent back (by the runner's checks or the coordinator's redo), or stopped for quota, gets the merge again, with the reason.
    if (state.stage === "merge" && existsSync(pendingFile) && (({ sent_back, quota_switch }) => sent_back || quota_switch)(JSON.parse(readFileSync(pendingFile, "utf8")))) {
      if (parkRequest?.status === "requested") { await Bun.sleep(pollMs(config)); continue; }
      dispatchStage(config, state); continue;
    }
    if (state.stage === "merge" && !(existsSync(pendingFile) && !JSON.parse(readFileSync(pendingFile, "utf8")).accepted)) {
      if (!state.artifacts.merge_approval && !state.artifacts.merge_action_authorization &&
          [...(state.history ?? [])].reverse().find(item => item.from === "merge_approval")?.outcome === "skipped") {
        console.log(JSON.stringify({ event: "merge_action_authorization_pending", stage: state.stage,
          next: "record the user's explicit authorization for the final PR/head with workflowctl authorize-merge, or request an authorized skip of merge" }));
        if (await waitForDecision(state.stage, "merge_action_authorization")) continue;
        return;
      }
      const result = mergeApprovedPr(config, state);
      // Normal merge/CI polling has resumed; it is no longer the old decision wait.
      if (lastWait) retireWaitEpisode(lastWait);
      writeJson(resolve(runDir, "runner-mode.json"), { mode: "running", stage: state.stage, since: new Date().toISOString() });
      lastWait = "";
      waitKey = "";
      rmSync(waitNoticePath, { force: true });
      if (result === "waiting") await Bun.sleep(Math.max(pollMs(config), MERGE_POLL_MS));
      continue;
    }
    if (state.stage === "implementation_approval") {
      if (!config.authorization_text) fail("development auto approval requires --authorization-text from the user delegation");
      process.env.ORCA_WORKFLOW_DEV_AUTO_APPROVAL = "1";
      controller("approve-dev", "--authorization-text", config.authorization_text);
      continue;
    }
    if (state.stage === "issue") {
      const spec = state.artifacts.spec ?? fail("linked Issue requires accepted Spec");
      if (sha(readFileSync(spec.path)) !== spec.sha256) fail(`accepted Spec changed before Issue creation; put the reviewed version back (kept in ${resolve(runDir, "accepted")}) and resume, or run resume --back-to spec --reason "why"`);
      const path = resolve(runDir, "delivery", "issue.json");
      let issue: ReturnType<typeof ensureLinkedIssue>;
      try {
        issue = ensureLinkedIssue({ runId: state.run_id, request: state.request, specPath: spec.path,
          specSha: spec.sha256, worktree: config.worktree, artifactPath: path, existingUrl: config.issue_url });
      } catch (error) {
        if (await waitForGitHub(error, state.stage)) continue;
        throw error;
      }
      if (issue.issues_disabled) {
        try { controller("skip-stage", "--reason", `${issue.repository} has GitHub Issues disabled; no linked Issue was created`); }
        catch (error) {
          console.log(JSON.stringify({ event: "issue_skip_requires_user", stage: state.stage, reason: String(error).slice(0, 300) }));
          if (await waitForDecision(state.stage, "issue_skip")) continue;
          return;
        }
        continue;
      }
      controller("record", "--artifact", "issue", "--file", path);
      controller("transition", "--outcome", "done");
      console.log(JSON.stringify({ event: "issue_linked", url: issue.url, number: issue.number }));
      if (issue.closed) {
        // Commented anyway; whether the user meant to cancel is the coordinator's question, not a rule's.
        console.log(JSON.stringify({ event: "issue_closed", url: issue.url, run_id: state.run_id, stage: loadState().stage,
          next: "The Issue this Run was started from is closed. Ask the user whether to cancel; to go on, resume." }));
        if (await waitForDecision(state.stage, "closed_issue")) continue;
        return;
      }
      continue;
    }
    let pending: Pending | undefined;
    if (existsSync(pendingFile)) {
      const loaded = JSON.parse(readFileSync(pendingFile, "utf8"));
      if (!loaded.accepted) pending = loaded as Pending;
    }
    // Parallel packages may be the only active workers. Check their questions
    // before progressImplementationPackages loops back to poll them again.
    if (config.question_router_enabled) {
      if (questions.length) {
        console.log(JSON.stringify({ event: "orca_questions_pending", run_id: config.orca_run,
          questions: questions.map(q => ({ id: q.id, status: q.status, text: q.text, options: q.options, task: q.task_id })) }));
        const packages = state.stage === "implement" && existsSync(parallelFile)
          ? Object.values(JSON.parse(readFileSync(parallelFile, "utf8")).packages ?? {}) as any[] : [];
        const packageAttempts = packages.map(item => {
          const receipt = item.dispatch_receipt && existsSync(item.dispatch_receipt) ? JSON.parse(readFileSync(item.dispatch_receipt, "utf8")) : null;
          return { task: item.task ?? receipt?.task, dispatch: receipt?.dispatch,
            matches: !!receipt && (!item.task || item.task === receipt.task) && (!receipt.run || receipt.run === config.orca_run) };
        });
        const tasks = [pending?.task, ...packageAttempts.map(item => item.task)].filter((task): task is string => !!task);
        const otherWork = packages.some((item, i) => item.phase === "failed" || item.phase === "dispatching" &&
          !questions.some(q => packageAttempts[i].matches && q.task_id === packageAttempts[i].task && q.dispatch_id === packageAttempts[i].dispatch)) ||
          tasks.some(task => heldQuestions(runDir, task).some(q => q.status === "orphaned" && q.route !== "user"));
        const waitingOnUser = !otherWork && questions.every(q => q.status === "awaiting_user" && q.route === "user");
        if (await waitForDecision(state.stage, waitingOnUser ? "user_reply" : "worker_question")) continue;
        return;
      }
    }
    // Once integration is dispatched, its worker owns the complete change.
    // Package ownership applies only before that dispatch, not to integration edits.
  if (state.stage === "implement" && !pending) {
      const packages = plannedPackages(config, state);
      const progressed = packages && progressImplementationPackages(config, state, packages, parkRequest?.status !== "requested");
      if (parkRequest?.status === "requested") {
        if (!hasUnsettledWorkers()) { park(parkRequest.reason, "manual"); return; }
        await Bun.sleep(pollMs(config));
        continue;
      }
      if (progressed === "bootstrap_wait") { if (await waitForDecision(state.stage, "dispatch_bootstrap_unready")) continue; return; }
      if (progressed === "turn_wait") { if (await waitForDecision(state.stage, "dispatch_turn_unconfirmed")) continue; return; }
      if (["implement:dispatch_turn_unconfirmed", "implement:dispatch_bootstrap_unready"].includes(lastWait)) {
        retireWaitEpisode(lastWait);
        writeJson(resolve(runDir, "runner-mode.json"), { mode: "running", stage: state.stage, since: new Date().toISOString() });
        lastWait = "";
      }
      if (progressed === "wait") { if (await waitForDecision(state.stage, "package_wait")) continue; return; }
      if (progressed === "user_wait") { if (await waitForDecision(state.stage, "user_reply")) continue; return; }
      if (packages && !progressed) {
        // Packages are working again, so a later hold is a new wait.
        if (lastWait) retireWaitEpisode(lastWait);
        writeJson(resolve(runDir, "runner-mode.json"), { mode: "running", stage: state.stage, since: new Date().toISOString() });
        lastWait = "";
        waitKey = "";
        rmSync(waitNoticePath, { force: true });
        await Bun.sleep(pollMs(config));
        continue;
      }
    }
    if (!pending && [...waivableReviews, ...haltingReviews].includes(state.stage)) {
      const limit = reviewLimit(runWorkflow(state), config, state.stage), rounds = reviewRounds(state.history, state.stage);
      if (limit && rounds >= limit) {
        console.log(JSON.stringify({ event: "review_limit_reached", stage: state.stage, rounds, limit, run_id: state.run_id,
          next: "The coordinator may request another review or propose a user-authorized skip." }));
        if (await waitForDecision(state.stage, "review_limit")) continue;
        return;
      }
    }
    if (!pending && ["implement", "test_fix"].includes(state.stage)) {
      // Synchronize before the responsible worker validates its delivered code.
      const last = existsSync(mainSyncFile) ? JSON.parse(readFileSync(mainSyncFile, "utf8")) : {};
      const sync = last.history_length === (state.history?.length ?? 0) && !["protected", "applying"].includes(last.result) ? last.result : syncMain(config, state);
      if (sync === "protected" || sync === "incomplete") {
        const detail = JSON.parse(readFileSync(mainSyncFile, "utf8"));
        const reason = sync === "protected" ? `${detail.reason} Protected paths: ${JSON.stringify(detail.files)}` :
          `Previous main sync did not finish. Preserve the original change ${detail.change} and inspect ${mainSyncFile}; do not recapture or reapply its materialized files. The coordinator must safely finish or reconcile that sync before continuing.`;
        const waitReason = sync === "protected" ? "main_sync_protected" : "main_sync_incomplete";
        if (await waitForDecision(state.stage, waitReason, reason)) continue;
        writeJson(resolve(runDir, "runner-mode.json"), { mode: "awaiting_decision", stage: state.stage, reason: waitReason, detail: reason, since: new Date().toISOString() });
        return;
      }
      if (sync === "conflict") {
        console.log(JSON.stringify({ event: "main_conflict_for_author", stage: state.stage, files: mainConflict()?.files ?? [] }));
      }
      if (sync === "skipped") {
        try {
          const scope = currentSkipScope(runDir, config.worktree);
          requireSkipAuthorization(runDir, "sync_main", scope);
          recordSkipResult(runDir, "sync_main", "skipped", scope, { gap: `Remote main was not synchronized: ${last.reason ?? "fetch unavailable"}` });
        } catch (error) {
          console.log(JSON.stringify({ event: "main_sync_requires_user", reason: String(error).slice(0, 300) }));
          if (await waitForDecision(state.stage, "sync_main_skip")) continue;
          return;
        }
      }
    }
    // Old stages retain their original evidence and Task identity; never execute the historical command.
    if (!pending && state.stage === "unit_verify") {
      try { controller("continue-legacy-unit"); continue; }
      catch { /* missing or stale evidence: remain resident for a public decision */ }
      console.log(JSON.stringify({ event: "legacy_unit_requires_worker_evidence", stage: state.stage,
        next: "The coordinator must use back --to implement (or test_fix in a test loop) to have R&D supply test evidence; the runner never runs the command." }));
      if (await waitForDecision(state.stage, "legacy_unit_verification")) continue;
      return;
    }
    if (!pending && ["test_acceptance", "tr_recovery"].includes(state.stage) && !runWorkflow(state).stages?.[state.stage]) {
      controller("continue-retired-test");
      continue;
    }
    if (!pending && state.stage === "code_review" && carryUnchangedReview(config, state)) continue;
    // Read once the change is settled: after a fresh review of it, the Spec that review passed.
    if (!pending && state.stage === "implement") ensureChangeScope(config, state);
    // Documents the code review found problems in are updated whatever the reach says.
    // Nor when a document changed since it passed review (the Spec's status section among them): that change is reviewed.
    if (!pending && acceptCarriedHandIn(config, state)) continue;
    if (!pending) {
      try { dispatchStage(config, state); }
      catch (error) {
        if (!(error instanceof BootstrapReadinessPending) || !await waitForDecision(state.stage, "dispatch_bootstrap_unready")) throw error;
      }
      continue;
    }
    // Recover the original dispatch without replacing its worker merely because startup confirmation is late.
    if (pending.phase === "dispatching" || (!pending.task && pending.dispatch_receipt && existsSync(pending.dispatch_receipt))) {
      try {
        if (!reconcileStageDispatch(config, pending)) await Bun.sleep(pollMs(config));
      } catch (error) {
        if (error instanceof BootstrapReadinessPending) {
          if (!await waitForDecision(state.stage, "dispatch_bootstrap_unready")) throw error;
          continue;
        }
        if (!(error instanceof TurnConfirmationPending)) throw error;
        if (lastWait !== `${state.stage}:dispatch_turn_unconfirmed`) console.log(JSON.stringify({ event: "dispatch_turn_unconfirmed", stage: pending.stage, task: pending.task, reason: error.message }));
        if (!await waitForDecision(state.stage, "dispatch_turn_unconfirmed")) throw error;
      }
      continue;
    }
    if (!pending.task) fail(`dispatch outcome unknown for ${pending.stage}; inspect ${pending.handoff} and Orca task-list before resuming`);
    const quotaIntent = quotaSwitchIntent(pending.task);
    if (quotaIntent && quotaIntent.stage === pending.stage && quotaIntent.terminal === pending.terminal) {
      try { switchAgentForQuota(config, pending, quotaIntent.agent, { until: new Date(quotaIntent.until), line: quotaIntent.line }); }
      catch (error) {
        console.log(JSON.stringify({ event: "quota_switch_unconfirmed", stage: pending.stage, task: pending.task, error: String(error) }));
        if (await waitForDecision(state.stage, "quota_switch_unconfirmed")) continue;
        return;
      }
      continue;
    }
    const hold = answerHold(config, pending);
    if (hold === "wait") {
      const waitingOnUser = heldQuestions(runDir, pending.task).filter(q => q.status === "orphaned").every(q => q.route === "user");
      if (await waitForDecision(state.stage, waitingOnUser ? "user_reply" : "answer_hold")) continue;
      return;
    }
    if (hold === "rework") continue;
    const waitingWorker = currentWorker(runDir, pending.task);
    if (waitingWorker && workerUserWaitState(runDir, pending.task, waitingWorker.dispatch).waiting) {
      pauseWorkerNudges([pending.task]);
      if (await waitForDecision(state.stage, "user_reply")) continue;
      return;
    }
    if (pending.stage === "e2e_verify" && state.route !== "test_loop" && existsSync(pending.handoff)) {
      let handoff: any;
      let outcome: string | undefined;
      try { handoff = JSON.parse(readFileSync(pending.handoff, "utf8")); outcome = handoff.outcome; } catch { /* handoff gate handles malformed JSON */ }
      if (outcome === "unavailable" && !missingQaEnvironmentEvidence(pending, handoff)) {
        try { requireSkipAuthorization(runDir, "e2e_verify", currentSkipScope(runDir, config.worktree)); }
        catch (error) {
          console.log(JSON.stringify({ event: "e2e_skip_requires_user", reason: String(error).slice(0, 300) }));
          if (await waitForDecision(state.stage, "e2e_skip")) continue;
          return;
        }
      }
    }
    try {
      if (acceptHandoff(config, pending)) continue;
    } catch (error) {
      if (error instanceof FinalSpecInvalid) {
        const modePath = resolve(runDir, "runner-mode.json");
        const mode = existsSync(modePath) ? JSON.parse(readFileSync(modePath, "utf8")) : {};
        if (mode.reason !== "final_spec_invalid") console.log(JSON.stringify({ event: "final_spec_requires_coordinator", stage: state.stage, task: pending.task, reason: error.message }));
        if (await waitForDecision(state.stage, "final_spec_invalid", error.message)) continue;
        writeJson(modePath, { mode: "awaiting_decision", stage: state.stage, reason: "final_spec_invalid", detail: error.message, since: new Date().toISOString() });
        return;
      }
      if (await waitForGitHub(error, state.stage)) continue;
      if (!(error instanceof SentBack)) throw error;
      // A review that asks for changes is not handed to another reviewer over its form: the coordinator looks.
      if (reviewStages.includes(pending.stage) || pending.stage === "code_review") {
        let said: unknown;
        try { said = JSON.parse(readFileSync(pending.handoff, "utf8"))?.outcome; } catch { said = existsSync(pending.handoff) ? "unreadable" : undefined; }
        if (said !== undefined && said !== "pass" && !(pending.stage === "code_review" && pending.cr_self_fix && said === "high_severity")) {
          markRedoable(pending, "unreadable_verdict");
          fail(`${error.message}; the reviewer reported "${said}", so it is not handed to another reviewer. Read its hand-in, then run resume --redo-reason "what the reviewer found and must hand in properly" or --back-to`);
        }
      }
      returnToWorker(config, pending, error.message, "runner");
      continue;
    }
    // Only an actually working round proves the previous wait ended. A hand-in can
    // still be waiting on document validation, an answer or bootstrap above.
    if (lastWait) {
      retireWaitEpisode(lastWait);
      writeJson(resolve(runDir, "runner-mode.json"), { mode: "running", stage: state.stage, since: new Date().toISOString() });
      lastWait = "";
    }
    let quotaFailure: unknown;
    const silent = watchWorker(config, pending.task, pending.terminal, pending.dispatch_receipt, pending.stage, () => {
      const original = originalQuotaWorker(config, pending);
      if (!original) return false;
      const { agent, model } = original;
      const limit = confirmedWorkerQuota(pending.terminal!, agent, model);
      if (!limit) return false;
      try { switchAgentForQuota(config, pending, agent, limit); }
      catch (error) { quotaFailure = error; }
      return true;
    });
    if (quotaFailure) {
      console.log(JSON.stringify({ event: "quota_switch_unconfirmed", stage: pending.stage, task: pending.task, error: String(quotaFailure) }));
      if (await waitForDecision(state.stage, "quota_switch_unconfirmed")) continue;
      return;
    }
    if (silent) fail(silent);
    // This ordinary round has ended: persist retirement before its rest, so a crash
    // here cannot restore a wait already observed to have ended.
    if (!waitedThisRound && waitKey) {
      waitKey = "";
      rmSync(waitNoticePath, { force: true });
    }
    // A worker at work: its hand-in is written into the Run directory and its report comes as a message.
    if (!await restUntilNews()) await Bun.sleep(pollMs(config));
  }
}

// Nudges: a worker can stop without reporting (a background wait that never ends, a turn ended while
// waiting) while a background loop keeps its heartbeat alive. So a task in flight with no result is asked
// for its progress at an interval; only the agent itself can answer a question (a heartbeat marked as a
// nudge reply), or it hands in. After several nudges left unanswered, or once its terminal is gone, the
// worker is reported: a single worker stops the Run for the coordinator, a work package stops on its own.
const nudgeMinutes = process.env.ORCA_WORKFLOW_NUDGE_MINUTES?.trim();
const NUDGE_EVERY_MS = (nudgeMinutes && Number.isFinite(Number(nudgeMinutes)) ? Number(nudgeMinutes) : 20) * 60_000;
const QUEUED_NUDGE_CHECK_MS = Number(process.env.ORCA_WORKFLOW_QUEUED_NUDGE_SECONDS ?? "60") * 1000;
const MAX_NUDGES = 3;
const NUDGE_STOP = "[nudges]"; // marks a package the nudges stopped, so resume can take it up again
const watchFile = resolve(runDir, "worker-watch.json");
// Returns why the worker is to be reported, or undefined while it is fine or just nudged.
const TERMINAL_CHECK_MS = Number(process.env.ORCA_WORKFLOW_TERMINAL_CHECK_SECONDS ?? "60") * 1000;
const goneMinutes = process.env.ORCA_WORKFLOW_GONE_MINUTES?.trim();
const GONE_AFTER_MS = (goneMinutes && Number.isFinite(Number(goneMinutes)) ? Number(goneMinutes) : 10) * 60_000;
function confirmedWorkerQuota(terminal: string, agent: Agent, model?: string, onProbe?: () => void) {
  let hint: ReturnType<typeof quotaLimitIn>;
  try { hint = quotaLimitIn((orca("terminal", "read", "--terminal", terminal, "--screen").terminal?.tail ?? []).join("\n")); }
  catch { return undefined; }
  if (!hint || hint.until.getTime() <= Date.now()) return undefined;
  const bin = agent === "claude" ? process.env.ORCA_WORKFLOW_JUDGE_BIN || "claude" : process.env.ORCA_WORKFLOW_JUDGE_CODEX_BIN || "codex";
  try {
    const result = probeQuotaHint(agent, model ?? "", terminal, () => { onProbe?.(); return probeProviderNow(agent, bin, model); });
    return result?.available ? undefined : result?.limit && result.limit.until.getTime() > Date.now() ? result.limit : undefined;
  } catch (error) {
    console.error(JSON.stringify({ event: "quota_probe_failed", terminal, agent, error: String(error).slice(0, 200) }));
    return undefined;
  }
}

function originalQuotaWorker(config: Config, pending: Pending): { agent: Agent; model?: string } | undefined {
  if (pending.agent && pending.model) return { agent: pending.agent, model: pending.model };
  if (!pending.dispatch_receipt || !existsSync(pending.dispatch_receipt) || !pending.terminal || !pending.task) return undefined;
  try {
    const receipt = JSON.parse(readFileSync(pending.dispatch_receipt, "utf8"));
    const agent = receipt.agent ?? receipt.worker_launch?.agent, model = receipt.model;
    if (receipt.run !== config.orca_run || receipt.worktree !== `path:${config.worktree}` ||
        receipt.task !== pending.task || receipt.terminal !== pending.terminal ||
        !["claude", "codex"].includes(agent) || !Object.hasOwn(receipt, "model") ||
        model !== null && (typeof model !== "string" || !model) ||
        pending.agent && pending.agent !== agent || pending.model && pending.model !== model) return undefined;
    const launch = readWorkerLaunch(pending.dispatch_receipt, { run: config.orca_run,
      worktree: `path:${config.worktree}`, terminal: pending.terminal, agent });
    checkWorkerSession(launch, orca("terminal", "show", "--terminal", pending.terminal).terminal);
    return { agent, model: model ?? undefined };
  } catch { return undefined; }
}

function closeQuotaTerminal(config: Config, pending: Pending) {
  // Stop the exact terminal before freeing the stage; an uncertain stop cannot create a second worker.
  if (pending.dispatch_receipt && existsSync(pending.dispatch_receipt) && JSON.parse(readFileSync(pending.dispatch_receipt, "utf8")).worker_launch) {
    const launch = readWorkerLaunch(pending.dispatch_receipt, { run: config.orca_run, worktree: `path:${config.worktree}`, terminal: pending.terminal!, agent: pending.agent });
    checkWorkerSession(launch, orca("terminal", "show", "--terminal", pending.terminal!).terminal);
  }
  const closed = orca("terminal", "close", "--terminal", pending.terminal!).close;
  if (closed?.ptyKilled !== true) fail(`quota switch could not confirm that ${pending.terminal} stopped`);
  writeJson(resolve(runDir, "terminal-cleanup", `${pending.task}.json`), { task: pending.task, terminal: pending.terminal, closed_at: new Date().toISOString(), result: { close: closed } });
}
const quotaSwitchPath = (task: string) => resolve(runDir, "quota-switches", `${createHash("sha256").update(task).digest("hex")}.json`);
function quotaSwitchIntent(task: string): { task: string; stage: string; terminal: string; agent: Agent; until: string; line: string; run: string; dispatch_receipt?: string } | undefined {
  const path = quotaSwitchPath(task);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
function switchAgentForQuota(config: Config, pending: Pending, agent: Agent, limit: { until: Date; line: string }) {
  const task = pending.task ?? fail("quota switch needs the original Task"), terminal = pending.terminal ?? fail("quota switch needs the original terminal");
  const intent = quotaSwitchIntent(task);
  if (intent && (intent.task !== task || intent.stage !== pending.stage || intent.terminal !== terminal || intent.agent !== agent ||
    intent.run !== config.orca_run || intent.dispatch_receipt !== pending.dispatch_receipt))
    fail("quota switch intent differs from the original worker");
  if (!intent) writeJson(quotaSwitchPath(task), { task, stage: pending.stage, terminal, agent, until: limit.until.toISOString(), line: limit.line,
    dispatch_receipt: pending.dispatch_receipt, run: config.orca_run, at: new Date().toISOString() });
  const cleanupPath = resolve(runDir, "terminal-cleanup", `${task}.json`);
  if (existsSync(cleanupPath)) {
    const cleanup = JSON.parse(readFileSync(cleanupPath, "utf8"));
    if (cleanup.task !== task || cleanup.terminal !== terminal) fail("quota switch cleanup belongs to another worker");
  } else {
    const state = terminalState(terminal);
    if (state === "closed") writeJson(cleanupPath, { task, terminal, closed_at: new Date().toISOString(), recovered_from_quota_intent: true });
    else if (state === "open") closeQuotaTerminal(config, pending);
    else fail(`quota switch cannot confirm whether ${terminal} stopped`);
  }
  carryUserAnswers(pending);
  markOutOfQuota(agent, limit.line, limit.until);
  console.log(JSON.stringify({ event: "agent_out_of_quota", stage: pending.stage, agent, until: limit.until.toISOString(), line: limit.line }));
  const key = reusableRole(runWorkflow(loadState()), pending.stage), authors = loadAuthors();
  if (key && authors[key]?.terminal === pending.terminal) { delete authors[key]; writeJson(authorsFile, authors); }
  const reason = `the previous worker stopped because its agent (${agent}) ran out of quota; go on from the worktree as it is now, without starting over`;
  if (!loadSendBacks().some(item => item.by === "quota" && item.task === task))
    writeJson(sendBacksFile, [...loadSendBacks(), { stage: pending.stage, task, reason, by: "quota", entered: loadState().history?.length ?? 0, at: new Date().toISOString() }]);
  if (existsSync(pending.handoff)) { mkdirSync(resolve(runDir, "handoffs"), { recursive: true }); renameSync(pending.handoff, resolve(runDir, "handoffs", `quota-${task}-${pending.stage}.json`)); }
  writeJson(pendingFile, { accepted: true, quota_switch: pending.task, reason });
  if (outOfQuota(otherAgent(agent))) stageAgentWithRevalidation(runWorkflow(loadState()), config, pending.stage);
}
function pauseWorkerNudges(tasks: string[]) {
  if (!tasks.length) return;
  const all = existsSync(watchFile) ? JSON.parse(readFileSync(watchFile, "utf8")) : {};
  let changed = false;
  for (const task of new Set(tasks)) {
    if (!task || all[task]?.waiting_for_answer) continue;
    all[task] = { ...(all[task] ?? { since: Date.now(), nudges: 0 }), waiting_for_answer: true };
    changed = true;
  }
  if (changed) writeJson(watchFile, all);
}
function watchWorker(config: Config, key: string, terminal: string | undefined, receiptPath: string | undefined, stage: string, onQuota?: () => boolean | "deferred"): string | undefined {
  if (!terminal) return undefined;
  const all = existsSync(watchFile) ? JSON.parse(readFileSync(watchFile, "utf8")) : {};
  const now = Date.now();
  // First seen (or a record an earlier version left): start the clock.
  if (!all[key]?.since) { writeJson(watchFile, { ...all, [key]: { since: now, nudges: 0, ...(all[key]?.reported ? { reported: true } : {}) } }); return undefined; }
  const seen = all[key];
  const report = (why: string) => { seen.reported = true; writeJson(watchFile, { ...all, [key]: seen }); return why; };
  // A gone terminal is a fact found without waiting for a nudge: Orca says it is closed, and has kept
  // saying so for ten minutes (a short Orca disconnect alone is not enough; heartbeats from a background
  // loop do not count against it).
  if (!seen.terminal_checked_at || now - seen.terminal_checked_at >= TERMINAL_CHECK_MS) {
    seen.terminal_checked_at = now;
    const state = terminalState(terminal);
    // Only a terminal Orca keeps saying is closed counts as closed for long; an unknown answer restarts that clock.
    if (state === "closed") seen.closed_since ??= now;
    else delete seen.closed_since;
    if (state === "unknown") seen.unknown_since ??= now;
    else delete seen.unknown_since;
    if (seen.closed_since && now - seen.closed_since >= GONE_AFTER_MS) return report(`the ${stage} worker's terminal ${terminal} has been closed for ${Math.round((now - seen.closed_since) / 60_000)} minutes while the task has no result; redo or send back`);
    // Orca cannot tell about the terminal (a stale handle after a restart) and nudges cannot reach it.
    if (seen.unknown_since && now - seen.unknown_since >= GONE_AFTER_MS && seen.send_failed_since && now - seen.send_failed_since >= GONE_AFTER_MS) {
      return report(`the ${stage} worker cannot be reached for ${Math.round((now - seen.unknown_since) / 60_000)} minutes (Orca does not know terminal ${terminal}, nudges fail); look for it in Orca, and if it is not working run redo or send back with --confirm-no-worker`);
    }
    writeJson(watchFile, { ...all, [key]: seen });
  }
  // A worker whose own question waits for its answer is waiting on us, not the other way round: it is not nudged.
  if (openQuestions(runDir, key).length) { pauseWorkerNudges([key]); return undefined; }
  let dispatch = "";
  try { dispatch = receiptPath ? JSON.parse(readFileSync(receiptPath, "utf8")).dispatch ?? "" : ""; } catch { /* no dispatch id: matched by terminal */ }
  const userWait = workerUserWaitState(runDir, key, dispatch);
  if (userWait.waiting) { pauseWorkerNudges([key]); return undefined; }
  const answeredAt = Math.max(latestQuestionAnswerAt(runDir, key, dispatch, config.orca_run), userWait.answeredAt);
  const newAnswer = answeredAt > (seen.last_answer_at ?? 0) && answeredAt > (seen.nudged_at ?? seen.since);
  if (seen.waiting_for_answer || newAnswer) {
    delete seen.waiting_for_answer;
    delete seen.queued_nudge;
    delete seen.send_retry_at;
    delete seen.send_failed_since;
    Object.assign(seen, { since: now, nudged_at: now, nudges: 0, last_answer_at: Math.max(answeredAt, seen.last_answer_at ?? 0) });
    writeJson(watchFile, { ...all, [key]: seen });
    return undefined;
  }
  try {
    if (recordIdleWorkerNotice(runDir, key, () => orca("orchestration", "task-list", "--run", config.orca_run).tasks ?? [], answeredAt, () => orca("orchestration", "dispatch-show", "--task", key).dispatch))
      notifyCoordinatorInbox(config);
    if (seen.idle_observation_error) { delete seen.idle_observation_error; writeJson(watchFile,{...all,[key]:seen}); }
  } catch (error) {
    const message=String(error).slice(0,300);
    if(seen.idle_observation_error!==message){seen.idle_observation_error=message;writeJson(watchFile,{...all,[key]:seen});
      console.error(JSON.stringify({event:"worker_idle_observation_failed",task:key,error:message}));}
  }
  if (now - (seen.queued_nudge?.checked_at ?? seen.queued_nudge?.at ?? seen.nudged_at ?? seen.since) < (seen.queued_nudge ? QUEUED_NUDGE_CHECK_MS : NUDGE_EVERY_MS)) return undefined;
  // A nudge that could not be sent is tried again only after a pause, not every round.
  if (seen.send_retry_at && now < seen.send_retry_at) return undefined;
  const quota = onQuota?.();
  if (quota === "deferred") return undefined;
  if (quota) { seen.reported = true; writeJson(watchFile, { ...all, [key]: seen }); return undefined; }
  if (seen.queued_nudge && nudgeAnswered(config, terminal, dispatch, seen.queued_nudge.at, key)) {
    delete seen.queued_nudge;
    Object.assign(seen, { nudges: 0, nudged_at: now });
    writeJson(watchFile, { ...all, [key]: seen });
    console.log(JSON.stringify({ event: "worker_nudge_recovered", stage, terminal, task: key }));
    return undefined;
  }
  if (seen.nudged_at && nudgeAnswered(config, terminal, dispatch, seen.nudged_at, key)) seen.nudges = 0;
  if (seen.nudges >= MAX_NUDGES) {
    return report(`the ${stage} worker has not answered ${MAX_NUDGES} nudges for its progress over ${Math.round((now - seen.since) / 60_000)} minutes and has not handed in; look at terminal ${terminal}, and if it is stuck close it, then redo or send back`);
  }
  const reply = `orca orchestration send --from ${terminal} --type heartbeat --subject "nudge reply" --task-id ${key}${dispatch ? ` --dispatch-id ${dispatch}` : ""} --phase 'nudge-reply: {"active_work":[]}'`;
  const nudge = workerNudgeText(stage, Math.round((now - (seen.nudged_at ?? seen.since)) / 60_000), reply);
  // Orca can accept input while the agent is blocked inside a tool call. Retry that same request
  // to check whether a turn actually started; never count accepted input as a delivered nudge.
  const queued = seen.queued_nudge as { request_id: string; text: string; at: number; checked_at?: number; notice?: { request_id?: string; notification_id: string; at: number } } | undefined;
  let prompt: { stages?: string[]; requestId?: string } | undefined;
  try {
    if (queued && !queued.request_id) prompt = { stages: [] }; // Older Orca host: no idempotent retry; wait for a worker reply or coordinator.
    else {
      const args = ["terminal", "send", "--terminal", terminal, "--text", queued?.text ?? nudge, "--enter", "--wait-submit", "5"];
      if (queued) args.push("--retry-request", queued.request_id);
      prompt = orca(...args).send?.prompt;
    }
  }
  catch (error) {
    console.error(JSON.stringify({ event: "nudge_failed", stage, terminal, error: String(error).slice(0, 200) }));
    seen.send_failed_since ??= now;
    seen.send_retry_at = now + TERMINAL_CHECK_MS;
    writeJson(watchFile, { ...all, [key]: seen });
    return undefined;
  }
  delete seen.send_failed_since; delete seen.send_retry_at;
  if (!prompt?.stages?.includes("turn_started")) {
    if (queued) {
      queued.checked_at = now;
      const notice = queued.notice;
      if (!notice || now - notice.at >= 5 * 60_000) {
        const request = queued.request_id || "unknown";
        const notification = deliverCoordinatorNotification(config, `worker-nudge:${key}:${request}`, "worker_escalation",
          `Worker task ${key} at stage ${stage} has not confirmed a progress request. Inspect the Run and worker status; automatic runner progress remains active.`,
          { task: key, request_id: queued.request_id, terminal, stage });
        if (notification) queued.notice = { request_id: queued.request_id, notification_id: notification.id, at: now };
      }
      writeJson(watchFile, { ...all, [key]: seen });
      console.log(JSON.stringify({ event: "worker_nudge_undelivered", stage, terminal, request_id: queued.request_id }));
      return undefined;
    }
    seen.queued_nudge = { request_id: prompt?.requestId ?? "", text: nudge, at: now };
    writeJson(watchFile, { ...all, [key]: seen });
    console.log(JSON.stringify({ event: "worker_nudge_queued", stage, terminal, request_id: prompt.requestId }));
    return undefined;
  }
  for (const item of listNotifications(runDir).filter(item => item.kind === "worker_escalation" && (item.source as any)?.task === key && item.status === "pending"))
    retireNotification(runDir, item.id, "worker turn was confirmed");
  delete seen.queued_nudge;
  Object.assign(seen, { nudges: seen.nudges + 1, nudged_at: now });
  writeJson(watchFile, { ...all, [key]: seen });
  console.log(JSON.stringify({ event: "worker_nudged", stage, terminal, nudge: seen.nudges }));
  return undefined;
}
// An answer is a heartbeat after the nudge whose phase says "nudge-reply", sent by that worker: Orca records
// its terminal as the sender and the Dispatch in the payload. The mailbox drain keeps such answers before it
// acknowledges a batch; unread ones are peeked here.
function reconcileWorkerRecovery(config: Config) {
  if (!existsSync(watchFile)) return;
  const all = JSON.parse(readFileSync(watchFile, "utf8"));
  let tasks: any[] | undefined;
  let changed = false;
  for (const [task, seen] of Object.entries(all) as Array<[string, any]>) {
    if (!seen.queued_nudge) continue;
    if (workerMessageQueued(runDir, task, seen.queued_nudge.request_id, false)) {
      if (!tasks) {
        try { tasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks ?? []; }
        catch { tasks = []; }
      }
      if (!workerTaskSettled(runDir, task, tasks)) continue;
    }
    for (const item of listNotifications(runDir).filter(item => item.kind === "worker_escalation" && (item.source as any)?.task === task && item.status === "pending"))
      retireNotification(runDir, item.id, "worker replied to the nudge");
    delete seen.queued_nudge;
    delete seen.reported;
    delete seen.send_failed_since;
    seen.nudges = 0;
    // The worker has just been heard from: the next nudge is a full interval away. Without this the time of the last
    // nudge stays where it was before the queued one, and a busy worker is nudged again at once, round after round.
    seen.nudged_at = Date.now();
    changed = true;
    console.log(JSON.stringify({ event: "worker_nudge_recovered", task }));
  }
  if (changed) writeJson(watchFile, all);
}

function nudgeAnswered(config: Config, terminal: string, dispatch: string, since: number, task: string) {
  const replies: Array<{ from: string; dispatch?: string; at: string }> = [];
  try {
    const peeked = orca("orchestration", "check", "--terminal", config.coordinator, "--run", config.orca_run, "--peek").messages ?? [];
    replies.push(...peeked.filter(isNudgeReply).map(nudgeReplyOf));
  } catch { /* only what the drain kept */ }
  return workerRecoveryObserved(runDir, terminal, dispatch, since, replies, { task, run: config.orca_run });
}
// When the coordinator resumes, it has looked: the nudge count starts again. A report stays on record, so a
// worker whose terminal the coordinator closed can be redone.
function resetNudges() {
  // A package the nudges stopped whose terminal is still open is waited for again: the coordinator looked.
  if (existsSync(parallelFile)) {
    const progress = JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress;
    let restored = false;
    for (const item of Object.values(progress.packages) as any[]) {
      if (item.phase === "failed" && String(item.failure ?? "").startsWith(NUDGE_STOP) && item.terminal && terminalState(item.terminal) === "open") {
        item.phase = "dispatched"; delete item.failure; restored = true;
        console.log(JSON.stringify({ event: "package_resumed", package: item.id, task: item.task }));
      }
    }
    if (restored) writeJson(parallelFile, progress);
  }
  if (!existsSync(watchFile)) return;
  const all = JSON.parse(readFileSync(watchFile, "utf8"));
  // Only reported workers start over (the coordinator looked at those); the others keep their clocks, so a dead
  // worker is still reported while the coordinator resumes for other reasons (answers, approvals).
  writeJson(watchFile, Object.fromEntries(Object.entries(all).map(([key, seen]: any) => [key, seen?.reported ? { reported: true } : seen])));
}

function cleanupAccepted(config: Config) {
  cleanupAuthorTransfers(config);
  const dir = resolve(runDir, "handoffs");
  if (!existsSync(dir)) return;
  const tasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks ?? [];
  const cleanupDir = resolve(runDir, "terminal-cleanup");
  const closed = new Set<string>();
  if (existsSync(cleanupDir)) for (const name of readdirSync(cleanupDir).filter(x => x.endsWith(".json") && !x.endsWith("-failed.json"))) {
    const record = JSON.parse(readFileSync(resolve(cleanupDir, name), "utf8"));
    if (record.closed_at && record.terminal) closed.add(record.terminal);
  }
  for (const name of readdirSync(dir).filter(x => x.startsWith("accepted-") && x.endsWith(".json"))) {
    const accepted = JSON.parse(readFileSync(resolve(dir, name), "utf8"));
    if (!accepted.dispatch_receipt || !existsSync(accepted.dispatch_receipt)) continue;
    const receipt = JSON.parse(readFileSync(accepted.dispatch_receipt, "utf8"));
    if (!receipt.task || !receipt.terminal || !["completed", "failed"].includes(tasks.find((x: any) => x.id === receipt.task)?.status)) continue;
    if (Object.values(loadAuthors()).some(author => author.terminal === receipt.terminal) || closed.has(receipt.terminal)) continue;
    if (existsSync(authorTransfers) && readdirSync(authorTransfers).some(name => name.endsWith(".json") && JSON.parse(readFileSync(resolve(authorTransfers, name), "utf8")).original?.terminal === receipt.terminal)) continue;
    closeSettledTerminal(config, { stage: accepted.stage, handoff: resolve(dir, name), task: receipt.task, terminal: receipt.terminal, sent_at: accepted.accepted_at, dispatch_receipt: accepted.dispatch_receipt });
    if (existsSync(resolve(cleanupDir, `${receipt.task}.json`))) closed.add(receipt.terminal);
  }
}

function ensureManagedMetadata(config: Config) {
  if (!config.managed_parent || config.managed_metadata_applied) return;
  const state = loadState();
  const labeled = labelManagedWorktree({ worktree: config.worktree, parent: config.managed_parent,
    run: config.orca_run, request: state.request });
  config.managed_metadata_applied = true;
  writeJson(configFile, config);
  console.log(JSON.stringify({ event: "worktree_labeled", ...labeled }));
}

// A PR's checks, read the same way wherever they are looked at. Check runs (GitHub Actions) report status and
// conclusion; commit statuses (Vercel, CircleCI, Netlify …) report only a state.
const isCommitStatus = (check: any) => check?.__typename === "StatusContext" || (check?.status === undefined && check?.state !== undefined);
const checksPending = (checks: unknown) => Array.isArray(checks) && checks.some((check: any) => isCommitStatus(check) ? ["PENDING", "EXPECTED"].includes(check.state) : check.status !== "COMPLETED");
const checksFailing = (checks: unknown): any[] => !Array.isArray(checks) ? [] : checks.filter((check: any) => isCommitStatus(check) ? check.state !== "SUCCESS" : !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion));
const namedChecks = (failing: any[]) => failing.map((check: any) => `${check.name ?? check.context ?? "check"}: ${check.conclusion ?? check.state}${check.detailsUrl || check.targetUrl ? ` (${check.detailsUrl ?? check.targetUrl})` : ""}`);
// While the user decides on the merge, the PR's checks have usually finished. One that failed is fixed now, as it
// would be after the approval, instead of asking the user to approve a PR that cannot be merged and then to approve
// it again. Looked at every half minute; anything that cannot be read is left to the check made at the merge.
let checksLookedAt = 0, checksLeftToUser = "";
function checksFailedBeforeApproval(config: Config, state: State): boolean {
  if (state.stage !== "merge_approval") { checksLeftToUser = ""; return false; }   // said again on the next wait for approval
  if (Date.now() - checksLookedAt < Math.max(MERGE_POLL_MS, 30_000)) return false;
  checksLookedAt = Date.now();
  const leftToUser = (why: string) => { if (checksLeftToUser !== why) console.log(JSON.stringify({ event: "ci_failed_left_to_user", reason: why })); checksLeftToUser = why; return false; };
  try {
    // The user has answered: what they said comes first, whatever the checks show.
    // They may have answered the approval mail itself or a question asked of them meanwhile: every mail of this Run is looked at.
    const since = Date.parse(String([...(state.history ?? [])].reverse().find(entry => entry.to === "merge_approval" && entry.from !== "merge_approval")?.at ?? "")) || 0;
    const mailDir = resolve(runDir, "mail");
    const answered = (existsSync(mailDir) ? readdirSync(mailDir) : []).filter(name => name.endsWith(".json")).some(name => {
      try {
        const mail = JSON.parse(readFileSync(resolve(mailDir, name), "utf8"));
        return [mail.reply, ...(mail.earlier_replies ?? [])].some((reply: any) => reply && (Date.parse(String(reply.received_at ?? "")) || Infinity) >= since);
      } catch { return true; }   // a mail that cannot be read is not assumed to be unanswered
    });
    const userWrote = "the user has written since the Run came to this approval; what they said comes first";
    // Without the user in the loop nothing else stops a check that no repair can fix (a broken main, an expired CI
    // secret, a flaky test) from sending the Run round and round: five times at most, and never twice for one commit.
    // Every repair the checks started counts, at the merge too: with a pre-authorization no approval stands between rounds.
    const before = (state.history ?? []).filter(entry => ["merge_approval", "merge"].includes(entry.from) && entry.outcome === "ci_failed");
    const usedUp = before.length >= CI_REPAIRS_WHILE_WAITING;
    const recorded = state.artifacts.pr;
    if (!recorded || sha(readFileSync(recorded.path)) !== recorded.sha256) return false;
    const pr = JSON.parse(readFileSync(recorded.path, "utf8"));
    const seen = Bun.spawnSync(["gh", "pr", "view", String(pr.url), "--json", "url,headRefOid,state,statusCheckRollup,mergeCommit"], { cwd: config.worktree, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    if (seen.exitCode !== 0) return false;
    const actual = JSON.parse(seen.stdout.toString());
    if (actual.url === pr.url && actual.state === "MERGED") observeStateConflicts(config, state, { ok: true, url: actual.url, state: actual.state, mergeCommit: actual.mergeCommit?.oid });
    // Only the very commit the user is asked about, still open, with every check finished.
    if (actual.url !== pr.url || actual.state !== "OPEN" || String(actual.headRefOid) !== String(pr.head_commit) || checksPending(actual.statusCheckRollup)) return false;
    const failing = checksFailing(actual.statusCheckRollup);
    // No check at all (none configured, or none reported yet) is not "the checks passed".
    if (!failing.length) return Array.isArray(actual.statusCheckRollup) && actual.statusCheckRollup.length > 0 &&
      checksPassedBeforeApproval(config, state, String(actual.headRefOid), answered);
    if (answered) return leftToUser(userWrote);
    if (usedUp) return leftToUser(`the checks already sent this Run back ${CI_REPAIRS_WHILE_WAITING} times while it waited for approval; the user decides now`);
    if (before.some(entry => String(entry.details?.reason ?? "").includes(String(actual.headRefOid)))) return leftToUser("the checks failed on a commit they already sent back for repair");
    const named = namedChecks(failing);
    controller("trigger", "--event", "ci_failed", "--reason", `the PR checks failed on ${actual.headRefOid} while the merge waited for approval: ${named.join("; ")}. Read their logs (gh pr checks, gh run view --log-failed) and fix the cause.`);
    console.log(JSON.stringify({ event: "ci_failed", before: "merge_approval", checks: named, next: loadState().stage }));
    return true;
  } catch { return false; }
}
const CI_REPAIRS_WHILE_WAITING = 5;
// Every check passed on the commit the user is asked about. Pre-authorized ("merge it once the checks pass") and the
// user has not written since: the merge is approved on those words for this commit and goes ahead, and the coordinator
// tells the user. Otherwise the coordinator is told once per commit, so the user hears the PR is ready (and why it
// was not merged on their earlier words) rather than finding out by asking.
// Who the coordinator asks for this Run's decisions: the user, or the session that started it in their place.
const decider = (state: State) => state.initiator?.kind === "session" ? `initiator (session ${state.initiator.name}, ${state.initiator.session})` : "user";
function checksPassedBeforeApproval(config: Config, state: State, head: string, userWrote: boolean): boolean {
  const pr = JSON.parse(readFileSync(state.artifacts.pr!.path, "utf8"));
  let held = "";
  if ((state as any).merge_preauthorization) {
    if (userWrote) held = "the user has written since this approval was asked for: what they said comes first, not their earlier words";
    else try {
      controller("approve", "--decision", "workflow_merge_approved", "--preauthorized");
      console.log(JSON.stringify({ event: "merge_approved_as_preauthorized", head, next: loadState().stage }));
      const words = `the merge was approved on the ${decider(state)}'s earlier words ("${(state as any).merge_preauthorization.source_text}") and is going ahead`;
      tellCoordinator(config, state, `merged-${head}`, `[workflow runner] Run ${config.orca_run}: every check passed on ${pr.url} (commit ${head}); ${words}. Tell the ${decider(state)}; an approval request they may still hold no longer applies.`);
      return true;
    } catch (error) { held = String((error as Error).message ?? error).slice(0, 300); }
  }
  tellCoordinator(config, state, `passed-${head}`, `[workflow runner] Run ${config.orca_run}: every check passed on ${pr.url} (commit ${head}); the merge waits for the ${decider(state)}'s approval${held ? ` (their earlier "merge once the checks pass" was not applied: ${held})` : ""}. Tell the ${decider(state)} now.`);
  return false;
}
// One notice per key: a turn started on it, or the same request is tried again (at any stage: a merge approved on the
// user's words has left the approval). An input Orca may have taken without a receipt is never sent anew; after
// 5 minutes unconfirmed, or at once when its fate is unknown, the user is mailed.
const noticeFile = () => resolve(runDir, "ci-passed-notice.json");
function readRunnerMode(path: string): any {
  if (!existsSync(path)) return undefined;
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    const fault = `${path}.fault.json`;
    if (!existsSync(fault)) writeJson(fault, { path, status: "fault", observed_at: new Date().toISOString(), error: String(error).slice(0, 300) });
    return undefined;
  }
}
function readNotice(path = noticeFile()): any {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    const fault = `${path}.fault.json`;
    if (!existsSync(fault)) writeJson(fault, { path, status: "fault", observed_at: new Date().toISOString(), error: String(error).slice(0, 300) });
    return { corrupt: true };
  }
}
function tellCoordinator(config: Config, state: State, key: string, text: string, path = noticeFile(), timeoutMs?: number) {
  const told = readNotice(path), same = told.key === key;
  if (!same) console.log(JSON.stringify({ event: key.startsWith("complete-") ? "merge_completed_notice" : key.startsWith("merged-") ? "merge_preauthorization_applied_notice" : "ci_passed_awaiting_approval", key }));
  const kind = key.startsWith("complete-") ? "merge_completed" : key.startsWith("merged-") ? "merge_applied" : "ci_passed";
  const notification = deliverCoordinatorNotification(config, key, kind, text, { key }, timeoutMs);
  if (!notification || told.corrupt) return;
  writeJson(path, { key, notification_id: notification.id, instance_id: notification.instance_id,
    status: notification.status, transport_started: notification.attempts?.at(-1)?.state === "turn_started", request_id: notification.attempts?.at(-1)?.request_id,
    first_at_ms: same ? told.first_at_ms ?? Date.now() : Date.now(),
    attempting: notification.attempts?.at(-1)?.state === "attempting", at: new Date().toISOString() });
}

// Completion notification is best effort within a persisted five-minute budget; it cannot keep
// an already completed Run alive forever. An earlier CI/pre-authorization notice is not completion.
function completionPollMs(config: Config): number {
  const first = readNotice(resolve(runDir, "merge-completed-notice.json")).first_at_ms;
  return Number.isFinite(first) ? Math.max(1, Math.min(pollMs(config), first + 5 * 60_000 - Date.now())) : pollMs(config);
}
function notifyMergeCompletion(config: Config, state: State, resident: boolean): boolean {
  const mergePath = resolve(runDir, "delivery", "merge.json");
  if (!existsSync(mergePath)) return true; // A skipped merge must not be reported as a real merge.
  const merge = JSON.parse(readFileSync(mergePath, "utf8")), artifact = state.artifacts.pr;
  if (!artifact || sha(readFileSync(artifact.path)) !== artifact.sha256) fail("completed merge notice requires the recorded PR");
  const pr = JSON.parse(readFileSync(artifact.path, "utf8"));
  if (merge.url !== pr.url || merge.head_commit !== pr.head_commit || !merge.merge_commit || !merge.verified_at) {
    fail("completed merge receipt does not match the recorded PR");
  }
  const path = resolve(runDir, "merge-completed-notice.json"), key = `complete-${merge.merge_commit}`;
  const previous = readNotice(path);
  const same = previous.key === key;
  if (same && previous.timed_out) return true;
  const priorNotification = listNotifications(runDir).find(item => item.key === key);
  const first = same && Number.isFinite(previous.first_at_ms) ? previous.first_at_ms
    : priorNotification?.attempts[0]?.at_ms ?? priorNotification?.created_at_ms ?? Date.now();
  const remaining = () => first + 5 * 60_000 - Date.now();
  const expire = () => {
    if (previous.corrupt) {
      const fault = `${path}.fault.json`;
      if (!existsSync(fault)) writeJson(fault, { path, status: "fault", timed_out: true, observed_at: new Date().toISOString() });
    } else writeJson(path, { ...readNotice(path), timed_out: true, timed_out_at: new Date().toISOString() });
    console.log(JSON.stringify({ event: "merge_completion_notice_timed_out", run: config.orca_run }));
    return true;
  };
  if (remaining() <= 0) return expire();
  if (!priorNotification || previous.key !== key || !resident || Date.now() - Date.parse(previous.at ?? "") >= 30_000) {
    tellCoordinator(config, state, key,
      `[workflow runner] Run ${config.orca_run}: GitHub confirmed ${merge.url} as merged (verified at ${merge.verified_at}); merge commit ${merge.merge_commit}, merged HEAD ${merge.merged_head ?? merge.head_commit}. The workflow is complete. Tell the user now with the PR link and merge commit; read the delivery report for verified, carried, skipped and unverified items, and do not turn those into new test passes.`, path, Math.max(1, Math.min(90_000, remaining())));
  }
  const notice = readNotice(path);
  const notification = notice.notification_id ? listNotifications(runDir).find(item => item.id === notice.notification_id)
    : listNotifications(runDir).find(item => item.key === key);
  if (notification && !notificationPending(runDir, notification.id, notification.instance_id)) return true;
  if (remaining() <= 0) return expire();
  console.log(JSON.stringify({ event: "merge_completion_notice_pending", run: config.orca_run,
    notification_id: notification?.id, status: notification?.status ?? "fault" }));
  // The notification record remains authoritative after the resident completion budget ends.
  return !resident || !notification;
}
// The prior turn-started flag is transport evidence only; the persistent notification ledger controls retries.
function mergeApprovedPr(config: Config, state: State) {
  const approvalArtifact = state.artifacts.merge_approval ?? state.artifacts.merge_action_authorization ?? fail("merge requires recorded approval");
  const prArtifact = state.artifacts.pr ?? fail("merge requires recorded PR");
  if (sha(readFileSync(approvalArtifact.path)) !== approvalArtifact.sha256 || sha(readFileSync(prArtifact.path)) !== prArtifact.sha256) {
    fail("merge approval or PR artifact changed after recording");
  }
  const approval = JSON.parse(readFileSync(approvalArtifact.path, "utf8"));
  const pr = JSON.parse(readFileSync(prArtifact.path, "utf8"));
  // Approved on the user's earlier words: those words must still stand (not revoked, not replaced).
  if (approval.preauthorized_at && (state as any).merge_preauthorization?.recorded_at !== approval.preauthorized_at) fail("the merge pre-authorization this approval rests on was revoked; the merge waits for the user");
  if (approval.run_id !== state.run_id || approval.decision !== "workflow_merge_approved" || approval.subject?.pr !== prArtifact.sha256 ||
      approval.subject?.pr_url !== pr.url || approval.subject?.head_commit !== pr.head_commit) {
    fail("merge approval does not authorize this PR and commit");
  }
  // Re-check the recorded user source so a hand-written approval file cannot merge.
  if (approval.channel === "email") {
    const request = approval.mail_request ?? fail("email merge approval lacks its mail record");
    // The mail record keeps growing as the user writes more in the thread, so it is not compared as a
    // whole: the approving reply must still be in it (as the current or an earlier reply), and the
    // facts around it (sent mail, thread, sender, time, approved versions) are checked again.
    const recorded = JSON.parse(readFileSync(request.path, "utf8"));
    const approving = [recorded.reply, ...(recorded.earlier_replies ?? [])].find((reply: any) => reply?.message_id === approval.message_id);
    if (!approving || approving.body !== approval.source_text) fail("approval email record no longer holds the approving reply");
    const evidence = emailApproval({ ...recorded, reply: approving }, "merge_approval", approval.subject, approval.decision);
    if (evidence.message_id !== approval.message_id || evidence.decision !== "workflow_merge_approved") fail("merge approval does not match the recorded email reply");
  } else if (!["conversation", "initiator"].includes(approval.channel) || !String(approval.source_text ?? "").trim()) fail("merge approval has no user or initiator source");
  else if (approval.channel === "initiator") { try { initiatorOf(state, approval.initiator_session); } catch (error) { fail(`merge approval: ${(error as Error).message}`); } }
  const gh = (...args: string[]) => {
    // Reads are retried over a short network hiccup; the merge itself is not repeated blindly.
    const call = () => Bun.spawnSync(["gh", "pr", ...args], { cwd: config.worktree, stdout: "pipe", stderr: "pipe" });
    const result = args[0] === "view" ? retried(call) : call();
    if (result.exitCode !== 0) fail(`gh pr ${args[0]} failed: ${result.stderr.toString().trim()}`);
    return result.stdout.toString();
  };
  const inspect = () => JSON.parse(gh("view", String(pr.url), "--json", "url,headRefOid,state,mergeStateStatus,statusCheckRollup,mergeCommit"));
  let actual = inspect();
  if (actual.url !== pr.url) fail("GitHub PR differs from the approved URL");
  // The approval covers the approved commit plus merges of main into it (the main sync below).
  const head = String(actual.headRefOid);
  if (head !== pr.head_commit && !onlyMainMergedSince(config, String(pr.head_commit), head)) fail("GitHub PR HEAD has changes beyond the approved commit and merges of main");
  if (actual.state === "OPEN") {
    if (["BEHIND", "DIRTY"].includes(actual.mergeStateStatus)) return syncPrWithMain(config, state, head);
    const checks = actual.statusCheckRollup;
    // A repository without CI has no checks; any check that does exist must have passed. Checks still
    // running (for example after a main sync was pushed) are waited for. Check runs (GitHub Actions) report
    // status and conclusion; commit statuses (Vercel, CircleCI, Netlify …) report only a state.
    const pending = checksPending(checks);
    if (actual.mergeStateStatus === "UNKNOWN" || pending) return waitForMerge(`checks or merge state pending (${actual.mergeStateStatus})`);
    // Failed checks first: a required one that failed makes GitHub report the PR as BLOCKED.
    const failing = checksFailing(checks);
    if (failing.length) {
      // A failed check is fixed like a bug found in testing: the test loop, then the PR is updated and the merge is approved again.
      const named = namedChecks(failing);
      controller("trigger", "--event", "ci_failed", "--reason", `the PR checks failed on ${head}: ${named.join("; ")}. Read their logs (gh pr checks, gh run view --log-failed) and fix the cause.`);
      console.log(JSON.stringify({ event: "ci_failed", checks: named, next: loadState().stage }));
      return "ci_failed";
    }
    // HAS_HOOKS: mergeable, the repository merely has pre-receive hooks.
    if (!["CLEAN", "HAS_HOOKS"].includes(actual.mergeStateStatus)) fail(`PR is not ready to merge: ${actual.mergeStateStatus}`);
    if (!Array.isArray(checks)) fail("GitHub gave no PR check list; look at the PR, then resume");
    gh("merge", String(pr.url), mergeMethod(config, String(pr.url)), "--match-head-commit", head);
    actual = inspect();
  }
  if (actual.state !== "MERGED" || actual.url !== pr.url || actual.headRefOid !== head || !actual.mergeCommit?.oid) {
    fail("GitHub has not confirmed the approved PR as merged");
  }
  const sync = existsSync(mainSyncFile) ? JSON.parse(readFileSync(mainSyncFile, "utf8")) : undefined;
  writeJson(resolve(runDir, "delivery", "merge.json"), { url: pr.url, head_commit: pr.head_commit, merged_head: head,
    ...(head !== pr.head_commit ? { main_synced: { files: sync?.files ?? [], resolved_conflicts: Boolean(sync?.files?.length) } } : {}),
    merge_commit: actual.mergeCommit.oid, approval: approvalArtifact.path, verified_at: new Date().toISOString() });
  controller("transition", "--outcome", "done");
  console.log(JSON.stringify({ event: "merged", url: pr.url, merge_commit: actual.mergeCommit.oid, ...(head !== pr.head_commit ? { approved_head: pr.head_commit, merged_head: head } : {}) }));
  return "merged";
}

// A merge method the repository allows: a merge commit, else squash, else rebase. Not known: a merge commit,
// and GitHub refuses it if the repository does not allow one.
function mergeMethod(config: Config, url: string) {
  const repo = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
  if (!repo) return "--merge";
  const p = retried(() => Bun.spawnSync(["gh", "repo", "view", repo, "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"], { cwd: config.worktree, stdout: "pipe", stderr: "pipe" }));
  let allowed: any = {};
  try { if (p.exitCode === 0) allowed = JSON.parse(p.stdout.toString()); } catch { /* not known */ }
  return allowed.mergeCommitAllowed !== false ? "--merge" : allowed.squashMergeAllowed ? "--squash" : allowed.rebaseMergeAllowed ? "--rebase" : "--merge";
}

const MERGE_WAIT_MS = 60 * 60 * 1000;
function waitForMerge(reason: string) {
  const sync = existsSync(mainSyncFile) ? JSON.parse(readFileSync(mainSyncFile, "utf8")) : {};
  const since = Date.parse(sync.waiting_since ?? "") || Date.now();
  if (!sync.waiting_since) writeJson(mainSyncFile, { ...sync, waiting_since: new Date(since).toISOString() });
  if (Date.now() - since > MERGE_WAIT_MS) {
    // Start a new hour when the coordinator resumes after looking into it.
    const { waiting_since, ...rest } = { ...sync, waiting_since: undefined };
    writeJson(mainSyncFile, rest);
    fail(`PR still not mergeable after an hour: ${reason}`);
  }
  console.log(JSON.stringify({ event: "merge_waiting", reason }));
  return "waiting";
}

// Every commit after the approved one on the branch's first-parent line is a merge of main that adds
// nothing beyond the merge and its conflict resolution.
function onlyMainMergedSince(config: Config, approved: string, head: string) {
  const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", config.worktree, ...argv], { stdout: "pipe", stderr: "pipe" });
  Bun.spawnSync(["git", "-C", config.worktree, "fetch", "--quiet", "origin"], { timeout: 120_000 });
  if (git("merge-base", "--is-ancestor", approved, head).exitCode !== 0) return false;
  const target = remoteDefault(config.worktree);
  const commits = git("rev-list", "--first-parent", `${approved}..${head}`).stdout.toString().trim().split("\n").filter(Boolean);
  return commits.length > 0 && commits.every(commit => {
    const { parents, extra } = changesBeyondMerge(config.worktree, commit);
    return parents.length === 2 && !extra.length && git("merge-base", "--is-ancestor", parents[1], target).exitCode === 0;
  });
}

// The approved PR is behind or conflicts with main: merge main into the branch. A clean merge is pushed
// and merged once CI passes; a conflict goes to the implementation author, then only the unit tests run.
function syncPrWithMain(config: Config, state: State, head: string) {
  const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", config.worktree, ...argv], { stdout: "pipe", stderr: "pipe" });
  const out = (...argv: string[]) => git(...argv).stdout.toString().trim();
  if (out("rev-parse", "HEAD") !== head) fail(`local branch is not at the PR HEAD ${head}; inspect the worktree before syncing main`);
  const target = remoteDefault(config.worktree);
  if (Bun.spawnSync(["git", "-C", config.worktree, "fetch", "--quiet", "origin"], { timeout: 120_000 }).exitCode !== 0) return waitForMerge("fetch failed");
  const main = out("rev-parse", target);
  // Untracked files are left alone (git refuses a merge that would overwrite one), and so are uncommitted edits
  // to files the merge does not change. An edit to a file it changes, or any edit when the merge conflicts
  // (the author resolving it works in the same files), stops: the user's work is never lost or committed.
  // -z: one NUL-separated entry per path ("XY path"), a rename followed by its source as a bare path.
  const dirty = git("status", "--porcelain", "-z", "--untracked-files=no").stdout.toString().split("\0").filter(Boolean).map(entry => /^[ MADRCTU?!]{2} /.test(entry) ? entry.slice(3) : entry);
  if (dirty.length) {
    const merged = git("merge-tree", "--write-tree", "--name-only", head, main);
    const touched = merged.exitCode === 0 ? changedPaths(config.worktree, head, merged.stdout.toString().split("\n")[0]) : undefined;
    const overlap = touched ? dirty.filter(path => touched.includes(path)) : dirty;
    if (overlap.length) fail(`worktree has uncommitted changes in ${overlap.slice(0, 20).join(", ")}${touched ? ", which merging main would change" : " and merging main conflicts"}; ` +
      "ask the user to commit or set them aside before syncing main");
  }
  const merging = git("merge", "--no-edit", target);
  // A merge git refused outright (staged changes, an untracked file in the way) started nothing: say why.
  if (merging.exitCode !== 0 && git("rev-parse", "-q", "--verify", "MERGE_HEAD").exitCode !== 0) fail(`merging main was refused: ${merging.stderr.toString().trim().slice(0, 300)}`);
  if (merging.exitCode === 0) {
    if (git("push").exitCode !== 0) fail("pushing the main sync failed");
    writeJson(mainSyncFile, { at: new Date().toISOString(), history_length: state.history?.length ?? 0, result: "merge_synced", main, base: head, head: out("rev-parse", "HEAD") });
    console.log(JSON.stringify({ event: "main_sync", result: "merge_synced", main }));
    return "waiting";
  }
  const files = out("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
  writeJson(mainSyncFile, { at: new Date().toISOString(), history_length: state.history?.length ?? 0, result: "merge_conflict", main, base: head, files });
  console.log(JSON.stringify({ event: "main_sync", result: "merge_conflict", files }));
  dispatchStage(config, state);
  return "waiting";
}

// The author resolved and tested the merge conflicts: check its commit and evidence, then push.
function acceptMergeSync(config: Config, pending: Pending) {
  const sync = JSON.parse(readFileSync(mainSyncFile, "utf8"));
  const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", config.worktree, ...argv], { stdout: "pipe", stderr: "pipe" });
  const out = (...argv: string[]) => git(...argv).stdout.toString().trim();
  // Untracked files (build output, notes) are not part of the merge.
  if (out("diff", "--name-only", "--diff-filter=U") || out("status", "--porcelain", "--untracked-files=no")) sendBack("main conflicts are not fully resolved and committed");
  const { parents, extra } = changesBeyondMerge(config.worktree, out("rev-parse", "HEAD"));
  if (parents.length !== 2 || parents[0] !== sync.base || parents[1] !== sync.main) sendBack("HEAD is not the merge of main into the approved branch; commit the merge with git commit --no-edit");
  // The resolution may only touch the conflicted files; anything else was not approved.
  if (extra.length) fail(`the main conflict resolution also changed ${extra.join(", ")}, which the initiator did not approve. Ask the initiator (ask-user; the user when they started the Run): ` +
    `to keep them, run resume --back-to implement --reason "…" (tests, review and the PR run again and the merge is approved again, by the initiator or on their recorded pre-authorization); to drop them, run resume --redo-reason "touch only the conflicted files"`);
  const handoff = readHandoff(pending);
  const receipt = handoff.artifacts?.unit_results;
  if (typeof receipt !== "string") sendBack("the merge worker must supply test evidence for its conflict resolution");
  acceptWorkerTests(config, receipt);
  if (git("push").exitCode !== 0) fail("pushing the resolved main sync failed");
  writeJson(mainSyncFile, { ...sync, result: "merge_resolved", head: out("rev-parse", "HEAD"), unit: receipt });
  writeJson(pendingFile, { accepted: true, main_sync_resolved: pending.task });
  retainWorker(config, pending);
  console.log(JSON.stringify({ event: "main_sync", result: "merge_resolved", unit: receipt }));
  return true;
}

// The runner never mails the user itself: when it stops, the coordinator tells the user in conversation
// and runs notify, which queues the matching email (held for the delay, dropped if answered first).
const notifyHint = () => ({ notify: `bun ${resolve(import.meta.dir, "workflow-runner.ts")} notify --run-dir ${runDir}` });
function notifyUser(config: Config, reason?: string) {
  const state = loadState();
  let approvalError: unknown;
  if (!config.mail_to) { console.log(JSON.stringify({ event: "notify_skipped", reason: "no mail recipient; conversation only" })); return; }
  // The delivery report goes out inside the merge decision mail, not as a mail of its own.
  if (["merge_approval", "change_approval"].includes(state.stage) || state.stage === "implementation_approval" && !config.authorization_text && !state.change_preapproved) {
    // A summary that cannot be made (its Spec or Plan changed) must not keep the alert from going out.
    try { queueAgentMail(config, state, "approval", approvalSummary(state)); } catch (error) { approvalError = error; }
  }
  if (state.stage === "clarify") queueClarificationMail(config, state);
  const last = state.history?.at(-1);
  const blocked = state.stage === "blocked" ? (last ? `${STAGE_LABELS[last.from] ?? last.from}阶段的结果是 ${last.outcome}，流程进入阻塞` : "流程进入阻塞") : undefined;
  if (reason || blocked) queueAlert(config, state, reason ?? blocked!);
  if (approvalError) throw approvalError;
}

let releaseRunLock: (() => void) | undefined;
try {
  if (args.includes("--workflow") && command !== "start")
    fail("--workflow is only accepted by start; resume uses the configuration recorded at startup");
  if (args.includes("--background")) {
    if (!["start", "resume"].includes(command)) fail("--background is supported by start and resume only");
    await launchBackgroundRunner();
    process.exit(0);
  }
  if (command === "start" || command === "resume" || command === "answer") {
    releaseRunLock = acquireRunLock(runDir);
    recoverChangeApplication(runDir);
    if (command === "resume") resetNudges();
    // A restart ends the mail watcher; a reply the user already sent must still be read.
    // Only a Run kept under the state root has its mail watched there; a Run elsewhere (a test) leaves it alone.
    if (resolve(runDir, "..") === stateRoot() && hasOutstandingMail()) ensureMailWatch(runDir);
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
      const code = signal === "SIGINT" ? 130 : 143;
      try { backgroundReceipt("exited", { signal, exit_code: code, ended_at: new Date().toISOString() }); }
      finally { try { releaseRunLock?.(); } finally { process.exit(code); } }
    });
  }
  if (command === "help") { console.log("workflow-runner start|resume|park|status|answer|tell|notification-ack|ask-user|notify|alert|handoff|mail-check|mail-watch --run-dir DIR [--background (start/resume only)] [--workflow FILE (start only)] --worktree PATH [--coordinator TERMINAL_OR_SESSION (chat defaults to current session)] [--orca-run ID] [--request TEXT] [--managed-parent PATH] [--issue GITHUB_ISSUE_URL] [--authorization-text TEXT] [--initiator-session SESSION --initiator-name NAME [--initiator-authorization TEXT]] [--spec-review-agents N --spec-review-models MODEL,MODEL] (same for plan-review, test-acceptance and docs-review); resume may use --confirm-worktree-identity --reason TEXT after checking a remounted worktree; park requires --reason TEXT; mail-check|mail-watch use --root DIR [--interval-seconds 30..3600]; answer requires --text TEXT --actor NAME --channel conversation|email (or --channel initiator --initiator-session SESSION); tell requires --text TEXT (sent to every worker at work now); notification-ack requires --id ID --instance ID --coordinator TERMINAL_OR_SESSION; ask-user takes --text QUESTION [--wait-task TASK ...] or --answered ID [--text ANSWER] [--channel initiator --initiator-session SESSION] or --retry-wait ID; notify takes an optional --reason TEXT for a stuck-Run alert; alert requires --reason TEXT"); process.exit(0); }
  if (command === "start") {
    if (existsSync(configFile)) fail(`runner already exists at ${configFile}; use resume`);
    let workflowPath: string | undefined;
    let customWorkflow: ReturnType<typeof readWorkflow> | undefined;
    if (args.includes("--workflow")) {
      const file = required("workflow");
      if (!file.trim() || file.startsWith("--")) fail("--workflow needs a YAML file");
      workflowPath = resolve(file);
      customWorkflow = readWorkflow(workflowPath);
      checkWorkflow(customWorkflow);
    }
    const developmentMode = val("development-mode"), developmentSource = val("development-mode-source");
    if (developmentMode !== undefined) {
      const modes = (customWorkflow ?? readWorkflow(resolve(skillDir, "workflow.yaml"))).development_modes ?? {};
      if (!Object.hasOwn(modes, developmentMode) || !Array.isArray(modes[developmentMode]?.omit_stages) || !developmentSource?.trim())
        fail("select a configured --development-mode and provide the user's --development-mode-source before starting");
    } else if (developmentSource !== undefined) fail("--development-mode-source requires --development-mode");
    const rdAgent = rdAgentOption();
    const worktree = resolve(required("worktree"));
    if (projectDirectoryState(worktree) !== "present") fail(`Run worktree is missing or unavailable: ${worktree}`);
    const worktreeStats = statSync(worktree);
    const coordinator = val("coordinator") ?? currentChatCoordinator(orca);
    verifyCoordinatorWorktree(coordinator, worktree, orca);
    // Who started this Run and decides its gates: the user unless a session they authorized is named.
    const initiatorSession = val("initiator-session")?.trim(), initiatorName = val("initiator-name")?.trim(), initiatorAuthorization = val("initiator-authorization")?.trim();
    if (initiatorSession && !initiatorName) fail("--initiator-session needs --initiator-name");
    if (!initiatorSession && (initiatorName || initiatorAuthorization)) fail("--initiator-name and --initiator-authorization describe --initiator-session");
    if (initiatorSession === coordinator) fail("the coordinator cannot be its own Run's initiator; omit --initiator-session when the user started the Run here");
    const request = required("request");
    const orcaRun = val("orca-run") ?? orca("orchestration", "run-create", "--objective", request, "--from", coordinator).run.id;
    verifyCoordinatorRun(coordinator, orcaRun, orca);
    const authorization = val("authorization-text");
    // What the worktree already held when the Run began: a fact readers use to tell this work from what was there.
    const initialHead = Bun.spawnSync(["git", "-C", worktree, "rev-parse", "--verify", "HEAD"], { stdout: "pipe", stderr: "pipe" });
    if (initialHead.exitCode === 0) writeJson(startTreeFile, { tree: worktreeTree(worktree, runDir),
      head: initialHead.stdout.toString().trim(), at: new Date().toISOString() });
    controller("init", "--request", request, "--repo", worktree,
      ...(workflowPath ? ["--workflow", workflowPath] : []),
      ...(developmentMode ? ["--development-mode", developmentMode, "--development-mode-source", developmentSource!] : []),
      ...(authorization ? ["--mode", "development_test", "--authorization-source", authorization] : []),
      ...(initiatorSession ? ["--initiator-session", initiatorSession, "--initiator-name", initiatorName!,
        ...(initiatorAuthorization ? ["--initiator-authorization", initiatorAuthorization] : [])] : []));
    const review_agents: Record<string, number> = {}, review_models: Record<string, string[]> = {};
    for (const stage of reviewStages) {
      const prefix = stage.replaceAll("_", "-");
      const count = val(`${prefix}-agents`);
      if (count !== undefined) {
        const parsed = Number(count);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) fail(`--${prefix}-agents must be 1..8`);
        review_agents[stage] = parsed;
      }
      const models = val(`${prefix}-models`);
      if (models !== undefined) {
        const parsed = models.split(",").map(x => x.trim());
        if (parsed.some(x => !/^[A-Za-z0-9._-]+$/.test(x))) fail(`--${prefix}-models contains an invalid model name`);
        review_models[stage] = parsed;
      }
    }
    const config: Config = { run_dir: runDir, orca_run: orcaRun, coordinator, worktree,
      worktree_identity: { dev: worktreeStats.dev, ino: worktreeStats.ino },
      authorization_text: authorization, poll_seconds: Number(val("poll-seconds") ?? "5"),
      issue_url: issueOption(),
      mail_to: val("mail-to") || process.env.ORCA_WORKFLOW_MAIL_TO || defaultMailTo(), unit_command: val("unit-command"), review_agents, review_models,
      managed_parent: val("managed-parent") ? resolve(val("managed-parent")!) : undefined,
      question_router_enabled: true, resident: true,
      container_sandbox_fallback: containerNeedsSandboxFallback(), worker_agent: agentOption(), ...rdAgent, mail_delay_seconds: mailDelaySeconds() };
    if (!Number.isFinite(config.poll_seconds) || config.poll_seconds < 1 || config.poll_seconds > 60) fail("--poll-seconds must be 1..60");
    writeJson(configFile, config);
    if (config.question_router_enabled) ensureMailWatch(runDir);
    console.log(JSON.stringify({ event: "started", orca_run: orcaRun, state: loadState().stage, rd_agent: config.rd_agent, rd_agent_source: config.rd_agent_source }));
    ensureManagedMetadata(config);
    await loopThroughOutages(config);
  } else if (command === "resume") {
    const config = loadConfig();
    // A pause asked for while a runner was at work, which that runner never came to honor: resuming would drop it
    // unseen. The one who resumes decides, knowingly, between keeping the pause and going on.
    const asked = readPark();
    if (asked?.status === "requested" && !args.includes("--drop-park-request"))
      fail(`a pause was requested for this Run${(asked as any).at ? ` at ${(asked as any).at}` : ""} (${asked.reason}) and has not taken effect. To keep the Run paused, run park --reason again: with no runner at work it parks at once, unless a worker is still unsettled, in which case inspect that Task first. To go on and drop that request, run resume --drop-park-request`);
    let projectState = projectDirectoryState(config.worktree, config.worktree_identity);
    if (args.includes("--confirm-worktree-identity")) {
      if (projectState !== "replaced" || !config.worktree_identity) fail("worktree identity confirmation needs a changed recorded directory");
      const reason = required("reason").trim();
      if (!reason) fail("worktree identity confirmation needs --reason");
      const coordinator = val("coordinator") ?? config.coordinator;
      verifyCoordinatorWorktree(coordinator, config.worktree, orca);
      verifyCoordinatorRun(coordinator, config.orca_run, orca);
      const stats = statSync(config.worktree), before = config.worktree_identity;
      const after = { dev: stats.dev, ino: stats.ino };
      if (!stats.isDirectory()) fail("the worktree path is no longer a directory");
      const audit = resolve(runDir, "worktree-identity-rebindings.json");
      writeJson(audit, [...(existsSync(audit) ? JSON.parse(readFileSync(audit, "utf8")) : []),
        { at: new Date().toISOString(), coordinator, worktree: config.worktree, before, after, reason }]);
      config.worktree_identity = after;
      writeJson(configFile, config);
      projectState = projectDirectoryState(config.worktree, after);
      console.log(JSON.stringify({ event: "worktree_identity_confirmed", worktree: config.worktree, coordinator }));
    }
    if (!["complete", "cancelled"].includes(loadState().stage) && projectState !== "present") {
      if (projectState === "missing") {
        writeJson(parkFile, { status: "parked", reason: "worktree_missing", trigger: "worktree_missing", worktree: config.worktree, at: new Date().toISOString() });
        writeJson(resolve(runDir, "runner-mode.json"), { mode: "parked", stage: loadState().stage, reason: "worktree_missing", since: new Date().toISOString() });
      }
      fail(`Run worktree is ${projectState}: ${config.worktree}; restore the original directory before resuming, or park the Run and use resume --confirm-worktree-identity after verifying a replacement`);
    }
    if (val("coordinator") && val("coordinator") !== config.coordinator) {
      // After Orca or the container restarts every terminal gets a new handle; the Run is rebound
      // with `orca orchestration run-use` from the new coordinator terminal, then recorded here.
      const coordinator = val("coordinator")!;
      verifyCoordinatorWorktree(coordinator, config.worktree, orca);
      verifyCoordinatorRun(coordinator, config.orca_run, orca);
      console.log(JSON.stringify({ event: "coordinator_changed", from: config.coordinator, to: coordinator }));
      config.coordinator = coordinator;
      writeJson(configFile, config);
    }
    verifyBackgroundCoordinator(config);
    if (config.container_sandbox_fallback === undefined) { config.container_sandbox_fallback = containerNeedsSandboxFallback(); writeJson(configFile, config); }
    if (val("authorization-text")) { config.authorization_text = val("authorization-text"); writeJson(configFile, config); }
    if (val("review-limit")) {
      const [stage, count] = val("review-limit")!.split("=");
      if (![...waivableReviews, ...haltingReviews].includes(stage) || !/^[1-9]\d*$/.test(count ?? "")) fail("--review-limit takes STAGE=ROUNDS, e.g. code_review=30");
      config.review_limits = { ...config.review_limits, [stage]: Number(count) };
      writeJson(configFile, config);
    }
    if (val("unit-command")) { config.unit_command = val("unit-command"); writeJson(configFile, config); }
    if (agentOption()) { config.worker_agent = agentOption(); writeJson(configFile, config); }
    if (val("mail-to")) { config.mail_to = val("mail-to"); writeJson(configFile, config); }
    loadAuthors(); // migrate retained sessions before a resumed Run reaches a stage or pause
    if (args.includes("--redo-report")) redoReport();
    if (val("redo-package") && !val("redo-reason")) fail("--redo-package needs --redo-reason");
    if (val("redo-reason")) val("redo-package") ? redoPackage(config, val("redo-package")!, val("redo-reason")!) : redoStage(config, val("redo-reason")!);
    if (val("back-to")) {
      backTo(config, val("back-to")!, val("reason") ?? fail("--back-to needs --reason"));
      // The coordinator asked for the stages again: nothing is narrowed or carried from before this.
      wholeRound("back_to", val("reason") ?? "sent back by the coordinator");
      writeFileSync(resolve(runDir, "redo-from.txt"), String(Date.now()));
    }
    ensureManagedMetadata(config);
    if (asked?.status === "requested") console.log(JSON.stringify({ event: "park_request_dropped", reason: asked.reason, run: config.orca_run }));
    if (existsSync(parkFile)) rmSync(parkFile);
    if (config.question_router_enabled) ensureMailWatch(runDir);
    await loopThroughOutages(config);
  } else if (command === "park") {
    const config = loadConfig(), state = loadState(), reason = required("reason").trim();
    if (!reason) fail("park needs a reason");
    if (["complete", "cancelled"].includes(state.stage)) fail(`the Run is already ${state.stage}`);
    const prior = readPark();
    if (prior?.status === "parked") console.log(JSON.stringify({ event: "runner_parked", reason: prior.reason, run: config.orca_run }));
    else {
      const owner = readRunLock(runDir), running = owner && ownerIsLive(owner);
      if (!running && hasUnsettledWorkers()) fail("the receiver is absent but a worker is still unsettled; inspect its Task before parking");
      const status = running ? "requested" : "parked";
      writeJson(parkFile, { status, reason, trigger: "manual", worktree: config.worktree, at: new Date().toISOString() });
      if (!running) writeJson(resolve(runDir, "runner-mode.json"), { mode: "parked", stage: state.stage, reason, since: new Date().toISOString() });
      console.log(JSON.stringify({ event: status === "parked" ? "runner_parked" : "runner_park_requested", reason, run: config.orca_run }));
    }
  } else if (command === "status") {
    console.log(JSON.stringify(workflowStatus(runDir)));
  } else if (command === "answer") {
    const config = loadConfig();
    if (required("channel") === "email") {
      const current = loadState();
      if (current.stage !== "clarify" || !current.pending_question || !val("message-id") || !val("thread-id")) fail("email clarification answer requires a pending question, message ID and thread ID");
      const subject = { question_sha256: current.pending_question.sha256, question_path: current.pending_question.path, stage: "clarify" };
      const mail = resolve(runDir, "mail", `clarification-${sha(JSON.stringify(subject)).slice(0, 12)}.json`);
      if (!existsSync(mail)) fail("clarification mail request is missing");
      const request = JSON.parse(readFileSync(mail, "utf8"));
      if (request.status !== "sent" || request.gmail_thread_id !== val("thread-id") ||
          request.gmail_message_id === val("message-id")) fail("email answer does not match a new reply in the sent clarification thread");
    }
    controller("answer", "--text", required("text"), "--channel", required("channel"),
      ...(val("actor") ? ["--actor", val("actor")!] : required("channel") === "initiator" ? [] : ["--actor", required("actor")]),
      ...(["message-id", "initiator-session", "user-authorization-text"].flatMap(name => val(name) ? [`--${name}`, val(name)!] : [])));
    await loopThroughOutages(config);
  } else if (command === "tell") {
    // The coordinator's urgent word to every worker at work now, typed into its terminal with Enter (no Esc: the
    // agent takes it in at its next step instead of losing what it is doing).
    const text = required("text");
    const targets: { stage: string; terminal: string }[] = [];
    if (existsSync(pendingFile)) { const pending = JSON.parse(readFileSync(pendingFile, "utf8")); if (pending.terminal && !pending.accepted && pending.phase === "dispatched" && !reviewStages.includes(pending.stage) && pending.stage !== "code_review") targets.push({ stage: pending.stage, terminal: pending.terminal }); }
    if (existsSync(parallelFile)) for (const [id, item] of Object.entries((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).packages))
      if (item.terminal && item.phase === "dispatched") targets.push({ stage: id, terminal: item.terminal });
    if (!targets.length) fail("no worker is at work now; the message would reach no one");
    for (const target of targets) {
      orca("terminal", "send", "--terminal", target.terminal, "--text", `[coordinator, urgent] ${text}`, "--enter");
      console.log(JSON.stringify({ event: "worker_told", ...target }));
    }
  } else if (command === "notification-ack") {
    const config = loadConfig();
    const record = acknowledgeNotification(runDir, { run: config.orca_run, id: required("id"),
      instance_id: required("instance"), coordinator: required("coordinator") });
    console.log(JSON.stringify({ event: "notification_received", id: record.id, instance_id: record.instance_id, status: record.status }));
  } else if (command === "cleanup") {
    cleanupAccepted(loadConfig());
    // An ended Run (cancelled by the coordinator, which does not run the runner) lets its kept workers go.
    if (existsSync(resolve(runDir, "workflow-state.json")) && ["complete", "cancelled"].includes(loadState().stage)) for (const retained of Object.keys(loadAuthors())) releaseAuthor(loadConfig(), retained);
  } else if (command === "ask-user") {
    // The coordinator's own questions to the user: asked in conversation, and emailed after the delay if unanswered.
    const dir = resolve(runDir, "coordinator-questions");
    const waitTasks = args.flatMap((value, i) => {
      if (value !== "--wait-task") return [];
      const task = args[i + 1];
      if (!task || task.startsWith("--")) fail("--wait-task requires a current Task ID");
      return [task];
    });
    if ((val("answered") || val("retry-wait")) && waitTasks.length) fail("--wait-task is only allowed when asking the user a new question");
    const sendUserNotice = (config: Config) => (notice: any) => orca("orchestration", "send", "--from", config.coordinator,
      "--to", `dispatch:${notice.dispatch}`, "--run", config.orca_run, "--type", "status", "--subject", "User question worker instruction",
      "--body", notice.text, "--retry-request", notice.request_id);
    if (val("retry-wait")) {
      const id = required("retry-wait"), question = deliverUserQuestion(runDir,id,"wait",sendUserNotice(loadConfig()));
      console.log(JSON.stringify({event:"coordinator_question_pending",id,worker_notifications:question.worker_notifications}));
    } else if (val("answered")) {
      const id = required("answered");
      if (!/^[a-f0-9]+$/.test(id)) fail("invalid coordinator question ID");
      const path = resolve(dir, `${id}.json`);
      if (!existsSync(path)) fail("unknown coordinator question");
      const q = JSON.parse(readFileSync(path,"utf8")), config=loadConfig();
      // An answer from the session that started the Run counts only from the session recorded at start; it is kept with the answer.
      let source: Record<string, string> | undefined;
      if (val("channel") === "initiator") {
        try { source = { answer_channel: "initiator", ...initiatorFields(initiatorOf(loadState(), val("initiator-session")), val("user-authorization-text")) }; }
        catch (error) { fail((error as Error).message); }
        if (!val("text")?.trim() || val("text")!.startsWith("--")) fail("an initiator's answer needs its exact words: --text");
      } else if (val("channel") && !["conversation", "email"].includes(val("channel")!)) fail("ask-user --answered --channel is conversation, email or initiator");
      if (q.waiting_workers?.length && q.status === "answered") {
        if (val("text") && val("text") !== q.answer_text) fail("user answer changed; do not replay a different answer");
        console.log(JSON.stringify({event:"coordinator_question_answered",id,answer_notifications:q.answer_notifications}));
      } else if (q.waiting_workers?.length) {
        // Persist the user's answer before native lookup or delivery can fail. Each worker retries independently.
        const sendAnswer = (notice: any) => {
          const native=orca("orchestration","task-list","--run",config.orca_run).tasks??[];
          const task=verifyNativeWorker({run:config.orca_run,...notice},native,()=>orca("orchestration","dispatch-show","--task",notice.task).dispatch);
          if (["completed","failed","blocked","cancelled"].includes(task.status)) return {settled:true};
          return sendUserNotice(config)(notice);
        };
        const result=deliverUserQuestion(runDir,id,"answer",sendAnswer,required("text"),[],source);
        console.log(JSON.stringify({event:result.status==="answered"?"coordinator_question_answered":"coordinator_answer_delivery_pending",id,answer_notifications:result.answer_notifications}));
      } else {
        writeJson(path, { ...q, ...(q.status !== "answered" ? { ...source, ...(val("text") ? { answer_text: val("text") } : {}) } : {}), status: "answered", answered_at: new Date().toISOString() });
        console.log(JSON.stringify({ event: "coordinator_question_answered", id }));
      }
    } else {
      const config = loadConfig(), state = loadState(), text = required("text").trim();
      if (!text || text.startsWith("--")) fail("ask-user requires question text");
      if (waitTasks.length && (!config.question_router_enabled || config.resident === false)) fail("worker user wait requires a resident question router");
      const waiting_workers = [...new Set(waitTasks)].map(task => {
        const worker = currentWorker(runDir, task);
        if (!worker) fail(`--wait-task ${task} is not a verified current worker`);
        return { task: worker.task, dispatch: worker.dispatch, terminal: worker.terminal };
      });
      if (waiting_workers.length) {
        const nativeTasks = orca("orchestration", "task-list", "--run", config.orca_run).tasks;
        for (const worker of waiting_workers) {
          const native = verifyNativeWorker({run:config.orca_run,...worker},nativeTasks??[],()=>orca("orchestration","dispatch-show","--task",worker.task).dispatch);
          if (!["dispatched","running","in_progress"].includes(native.status)) fail(`--wait-task ${worker.task} is not an active native Task`);
        }
      }
      const id = sha(`${text}\0${Date.now()}`).slice(0, 12);
      mkdirSync(dir, { recursive: true });
      writeJson(resolve(dir, `${id}.json`), { id, text, run_id: config.orca_run, stage: state.stage, status: "awaiting_user", asked_at: new Date().toISOString(),
        ...(waiting_workers.length ? { waiting_workers } : {}) });
      const mailed = Boolean(config.mail_to) && asksUserByMail(state);
      if (mailed) {
        const content = resolve(runDir, "mail", `coordinator_question-${id}.txt`);
        mkdirSync(dirname(content), { recursive: true });
        writeFileSync(content, ["【需要你回答】协调者有事要问你", `需求：${state.request}`, `现在停在：${STAGE_LABELS[state.stage] ?? state.stage}`, "", text, "",
          "直接回复这封邮件，或在对话里告诉协调者都可以；先收到的回答为准。"].join("\n") + "\n", { mode: 0o600 });
        // Asked while the Run waits for an approval: bind the mail to what is being approved, so a reply
        // that picks an approval option can be recorded as that approval.
        // Only once the approval mail itself has gone out: the user must have the full request
        // (delivery report, Spec and Plan summary) before an answer here can count as the decision.
        let approval: { approval_stage: string; approval_subject: Record<string, string> } | {} = {};
        if (["implementation_approval", "merge_approval", "change_approval"].includes(state.stage)) {
          try {
            const mail = agentMailPath(state, "approval");
            if (existsSync(mail.path) && JSON.parse(readFileSync(mail.path, "utf8")).status === "sent") approval = { approval_stage: state.stage, approval_subject: mail.subject };
          } catch { /* nothing to bind yet */ }
        }
        // A follow-up on the approval mail already sent goes into that thread as a reply, so the
        // conversation stays in one place and the answer arrives where the approval was asked.
        let thread: { in_reply_to: { message_id: string; thread_id: string } } | {} = {};
        try {
          const sent = JSON.parse(readFileSync(agentMailPath(state, "approval").path, "utf8"));
          if ("approval_stage" in approval && sent.status === "sent" && sent.gmail_message_id && sent.gmail_thread_id) {
            thread = { in_reply_to: { message_id: sent.reply?.message_id ?? sent.gmail_message_id, thread_id: sent.gmail_thread_id } };
          }
        } catch { /* no approval mail yet */ }
        writeJson(resolve(runDir, "mail", `coordinator_question-${id}.json`), { kind: "coordinator_question", run_id: state.run_id, stage: state.stage, ...approval, ...thread,
          to: config.mail_to, content_path: content, subject: { question_id: id, question_sha256: sha(text) },
          title: `【需要你回答】协调者的问题｜${requestSummary(state)}`, send_after: sendAfter(config), status: "pending_agent_send", created_at: new Date().toISOString() });
        ensureMailWatch(runDir);
      }
      const worker_notifications = waiting_workers.length ? deliverUserQuestion(runDir,id,"wait",sendUserNotice(config)).worker_notifications : [];
      console.log(JSON.stringify({ event: "coordinator_question_pending", id, mailed, ...(state.initiator?.kind === "session" ? { ask_initiator: state.initiator } : {}),
        ...(waiting_workers.length ? { worker_notifications } : {}) }));
    }
  } else if (command === "alert") {
    // Used by the mail watcher when a reply cannot reach the coordinator.
    const id = val("notice-id"), instanceId = val("notice-instance");
    if ((id && !instanceId) || (!id && instanceId)) fail("--notice-id and --notice-instance must be supplied together");
    if (id && !notificationPending(runDir, id, instanceId)) {
      console.log(JSON.stringify({ event: "alert_skipped", reason: "notification is no longer pending", notice_id: id }));
    } else queueAlert(loadConfig(), loadState(), required("reason"), undefined,
      id ? { kind: "notification", identity: id, instanceId } : undefined);
  } else if (command === "notify" || command === "mail-sync") {
    notifyUser(loadConfig(), val("reason"));
  } else if (command === "mail-check" || command === "mail-watch") {
    const root = resolve(val("root") ?? stateRoot());
    const interval = Number(val("interval-seconds") ?? "300");
    if (!Number.isInteger(interval) || interval < 30 || interval > 3600) fail("--interval-seconds must be 30..3600");
    if (command === "mail-check") console.log(JSON.stringify(mailWatchOnce(root, Date.now(), mailAgentBin(), interval)));
    else await watchMail(root, mailAgentBin(), interval);
  } else if (command === "handoff") {
    // The coordinator hands the Run to a new coordinator on another agent (its quota running out, or the user's wish).
    // The note is the old coordinator's own judgment (what the user decided in conversation, open questions, promises,
    // pitfalls); the steps around it are mechanical. Which agent the workers use is not changed: quota fallback does that.
    const config = loadConfig(), state = loadState();
    const to = required("to");
    if (!["claude", "codex"].includes(to)) fail("--to is claude or codex");
    const note = resolve(runDir, "coordinator-handoff.md");
    if (!existsSync(note) || !readFileSync(note, "utf8").trim()) fail(`write the handoff note first: ${note} (see the skill's 交接协调者)`);
    // The runner stops cleanly, never while it is creating a dispatch (that left records without a Task before), and
    // only a runner of this machine is signalled: a lock left on another host (or before the container was rebuilt) is not ours.
    const owner = readRunLock(runDir);
    if (owner && owner.host !== hostname() && ownerIsLive(owner)) fail(`the runner lock was taken on ${owner.host}, not here, and is still being refreshed; stop that runner there first`);
    // A lock left by a runner that is gone (of this machine, or another host's gone untouched) would stop the new coordinator's resume: cleared here.
    if (owner && !ownerIsLive(owner)) unlockStaleRun(runDir, owner.pid);
    if (owner && ownerIsLive(owner)) {
      const dispatching = () => {
        try { if (existsSync(pendingFile) && JSON.parse(readFileSync(pendingFile, "utf8")).phase === "dispatching") return true; } catch { return true; }
        try { if (existsSync(parallelFile) && Object.values((JSON.parse(readFileSync(parallelFile, "utf8")) as ParallelProgress).packages ?? {}).some(item => item.phase === "dispatching")) return true; } catch { return true; }
        return false;
      };
      for (let i = 0; i < 300 && dispatching(); i++) await Bun.sleep(1000);
      if (dispatching()) fail("the runner is still creating a dispatch; hand off once it has (nothing was stopped)");
      // Only the runner of this Run is signalled: a pid reused by another process after the runner died is not.
      let cmdline = "";
      try { cmdline = readFileSync(`/proc/${owner.pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { /* no /proc (macOS): ps below */ }
      if (!cmdline) cmdline = spawnSync("ps", ["-o", "args=", "-p", String(owner.pid)], { encoding: "utf8" }).stdout ?? "";
      if (!cmdline.includes("workflow-runner") || !cmdline.includes(basename(runDir))) fail(`pid ${owner.pid} in the runner lock is not this Run's runner (${cmdline.trim().slice(0, 120) || "unknown"}); clear the lock with unlock-stale --expected-pid ${owner.pid}`);
      // The runner handles the signal between its steps (a dispatch runs synchronously to its end), so it never stops inside one.
      process.kill(owner.pid, "SIGTERM");
      // It exits once its current step returns (a unit test run may take a while).
      for (let i = 0; i < 1800 && existsSync(resolve(runDir, "runner.lock")) && ownerIsLive(owner); i++) await Bun.sleep(1000);
      if (existsSync(resolve(runDir, "runner.lock")) && ownerIsLive(owner)) fail(`the runner (pid ${owner.pid}) was asked to stop but has not yet; run handoff again once it has`);
    }
    const title = `Coordinator: ${requestSummary(state)}`.replace(/[\r\n]+/g, " ");
    const quoted = `'${title.replace(/'/g, "'\\''")}'`;
    // A coordinator writes the Run's state outside the worktree and runs Orca: full access.
    const startupPrompt = "Reply READY only. Do not use tools, modify files, create a Run or Task, or send messages. Then wait for your assigned task.";
    const command = to === "codex" ? `exec codex -c check_for_update_on_startup=false --ask-for-approval never --sandbox danger-full-access -- '${startupPrompt}'`
      : `exec claude --permission-mode bypassPermissions --name ${quoted} -- '${startupPrompt}'`;
    // From here the runner is stopped: a failure says so, and a new terminal that has not taken over is closed, so it
    // cannot take the Run later beside the old coordinator who resumes it.
    let terminal = "";
    const handedOff = () => {
      writeJson(configFile, { ...loadConfig(), coordinator: terminal });
      const record = { from: config.coordinator, to: terminal, agent: to, note, at: new Date().toISOString() };
      const log = resolve(runDir, "coordinator-handoffs.json");
      writeJson(log, [...(existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : []), record]);
      console.log(JSON.stringify({ event: "coordinator_handed_off", ...record, next: "the new coordinator binds the Run to itself and resumes the runner; stop working on this Run" }));
    };
    const stopped = (why: string): never => {
      let holder = "";
      try { holder = orca("orchestration", "run-show", "--id", config.orca_run).run?.coordinator_handle ?? ""; } catch { /* unknown: closed below only if not taken */ }
      // It took the Run after all: the handoff is done, whatever went wrong on the way.
      if (terminal && holder === terminal) { handedOff(); process.exit(0); }
      // Who holds it is unknown: the new terminal is kept for a look rather than closed under a coordinator it may be.
      if (terminal && !holder) return fail(`${why}. Orca could not say who coordinates the Run now; look at ${terminal} and at orca orchestration run-show --id ${config.orca_run} before resuming anything`);
      if (terminal) {
        let closed = false;
        try { closed = orca("terminal", "close", "--terminal", terminal).close?.ptyKilled === true; } catch { /* inspect below */ }
        if (!closed) return fail(`${why}. cleanup could not confirm that ${terminal} stopped; inspect that terminal and the Run owner before resuming`);
      }
      return fail(`${why}. The runner is stopped and you are still this Run's coordinator: resume it with workflow-runner.ts resume --run-dir ${runDir}`);
    };
    // Killed while waiting (an agent's command timeout): the same, so no new terminal is left to take the Run later.
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => {
      try { stopped(`handoff was stopped (${signal})`); } catch (error) { console.error(`workflow-runner: ${(error as Error).message}`); }
      process.exit(1);
    });
    try { terminal = orca("terminal", "create", "--worktree", `path:${config.worktree}`, "--title", title, "--command", command).terminal.handle as string; }
    catch (error) { stopped(`the new coordinator's terminal could not be opened (${(error as Error).message.slice(0, 200)})`); }
    try { orca("terminal", "rename", "--terminal", terminal, "--title", title); } catch { /* the name is a convenience */ }
    const startupSeconds = Number(process.env.ORCA_DISPATCH_STARTUP_SECONDS ?? "60");
    if (!Number.isFinite(startupSeconds) || startupSeconds < 0) stopped("invalid ORCA_DISPATCH_STARTUP_SECONDS");
    let ready = false;
    for (const timeout of [Math.max(1, startupSeconds * 1000), Math.max(2, startupSeconds * 2000)]) {
      try {
        const observed = orca("terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", String(timeout)).wait;
        if (observed?.satisfied === true && observed.status === "running") { ready = true; break; }
      } catch { /* readiness needs an affirmative observation */ }
    }
    if (!ready) stopped(`the new coordinator ${terminal} did not confirm readiness; no takeover text was sent`);
    if (to === "codex") {
      try {
        const named = orca("terminal", "send", "--terminal", terminal, "--text", `/rename ${title}`, "--enter");
        if (named.send?.accepted !== true && !named.send?.prompt?.stages?.includes("input_accepted") && !named.send?.prompt?.stages?.includes("turn_started"))
          throw new Error("session naming was not accepted; no takeover text was sent");
        const observed = orca("terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", String(Math.max(1, startupSeconds * 1000))).wait;
        if (observed?.satisfied !== true || observed.status !== "running")
          throw new Error("coordinator was not ready after session naming; no takeover text was sent");
      } catch (error) { stopped(`Codex coordinator session naming failed (${(error as Error).message.slice(0, 200)})`); }
    }
    const skill = resolve(import.meta.dir, "..", "SKILL.md"), scripts = resolve(import.meta.dir);
    const prompt = `你接手一个正在进行的 Orca 工作流 Run，担任它的协调者（原协调者 ${config.coordinator} 交给你）。先完整读 ${skill}，再读交接说明 ${note}，` +
      `用 bun ${scripts}/workflow-runner.ts status --run-dir ${runDir} 看当前状态。然后：1）在本终端运行 orca orchestration run-use --id ${config.orca_run} --from ${terminal}，` +
      `把这个 Run 绑定到你这个终端，再用 orca orchestration run-show --id ${config.orca_run} 核对 coordinator_handle 已经是 ${terminal}；` +
      `2）交接说明写了启动运行器前要先问用户的，先问用户，得到同意再启动；没有就直接启动：bun ${scripts}/workflow-runner.ts resume --run-dir ${runDir} --coordinator ${terminal}` +
      `（不要加 --worker-agent，用哪家 agent 由额度自动降级决定）。交接说明里用户定下的偏好和规则，接手后照做。`;
    try { orca("terminal", "send", "--terminal", terminal, "--text", prompt, "--enter", "--wait-submit", "60"); }
    catch (error) { stopped(`the takeover note could not be sent to ${terminal} (${(error as Error).message.slice(0, 200)})`); }
    // Handed off only once the new coordinator holds the Run in Orca; from then on mail replies and worker questions reach it.
    let bound = "";
    const waitUntil = Date.now() + Number(process.env.ORCA_WORKFLOW_HANDOFF_WAIT_SECONDS ?? "600") * 1000;
    while (bound !== terminal && Date.now() < waitUntil) {
      await Bun.sleep(Math.min(5000, Math.max(0, waitUntil - Date.now())));
      try { bound = orca("orchestration", "run-show", "--id", config.orca_run).run?.coordinator_handle ?? ""; } catch { /* Orca busy: look again */ }
    }
    // One last look: it may have taken the Run just after the last one.
    if (bound !== terminal) { try { bound = orca("orchestration", "run-show", "--id", config.orca_run).run?.coordinator_handle ?? ""; } catch { /* still unknown */ } }
    if (bound !== terminal) stopped(`the new coordinator ${terminal} did not take the Run over in Orca in time`);
    handedOff();
  } else if (command === "unlock-stale") {
    const pid = Number(required("expected-pid"));
    if (!Number.isInteger(pid) || pid < 1) fail("--expected-pid must be a positive integer");
    unlockStaleRun(runDir, pid);
    console.log(JSON.stringify({ event: "stale_lock_removed", run_dir: runDir, pid }));
  } else fail(`unknown command ${command}`);
} catch (error) {
  backgroundReceipt("failed", { error: (error as Error).message, exit_code: 1, ended_at: new Date().toISOString() });
  console.error(`workflow-runner: ${(error as Error).message}`); process.exitCode = 1;
  // The coordinator reads this error, tells the user and runs notify --reason; the runner sends nothing itself.
}
finally {
  if (backgroundReady && !process.exitCode) backgroundReceipt("exited", { reason: readPark()?.status === "parked" ? "parked" : "runner_returned", exit_code: 0, ended_at: new Date().toISOString() });
  releaseRunLock?.();
}
