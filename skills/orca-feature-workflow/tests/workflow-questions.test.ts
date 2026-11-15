import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { dismissQuestion, drainOrcaMailbox, latestQuestionAnswerAt, routeQuestionToUser, replyToQuestion, scanOrcaQuestions, startResearch, researchStatus, startExpert, expertStatus, stopExpert } from "../scripts/workflow-questions";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-question-"));
  const receipt = join(dir, "dispatch.json");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", task: "task_worker", dispatch: "ctx_worker", terminal: "term_worker" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, mail_to: "user@example.com", mail_delay_seconds: 0 }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "spec", artifacts: {} }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", task: "task_worker", dispatch_receipt: receipt, accepted: false }));
  const calls = join(dir, "calls.txt"), fake = join(dir, "orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  'orchestration check') case "$*" in *--ack*) echo '{"ok":true,"result":{"messages":[]}}' ;; *) echo '{"ok":true,"result":{"deliveryId":"batch_1","messages":[{"id":"msg_question","run_id":"run_test","type":"question","from_handle":"dispatch:ctx_worker","to_handle":"run:run_test","body":"Which behavior is expected?","payload":"{\\"taskId\\":\\"task_worker\\",\\"dispatchId\\":\\"ctx_worker\\",\\"options\\":[\\"A\\",\\"B\\"]}","created_at":"2026-09-29T00:00:00Z"}]}}' ;; esac ;;
  'orchestration reply') echo '{"ok":true,"result":{"message":{"id":"msg_answer"}}}' ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"handle":"term_research","connected":true,"writable":true,"agentIdentity":"codex","worktreePath":"${dir}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal rename') echo '{"ok":true,"result":{}}' ;;
  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;
  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_research","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["  ⏵⏵ bypass permissions on (shift+tab to cycle)"]}}}' ;;
  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_research"}}}' ;;
  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_research"},"preamble":"research preamble"}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}' ;;
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_research","run_id":"run_test","created_by_terminal_handle":"term_coordinator","status":"completed","result":"{\\"reportedBy\\":\\"term_research\\",\\"outcome\\":\\"succeeded\\"}"}]}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_research","run_id":"run_test","task_id":"task_research","creator_handle":"term_coordinator","assignee_handle":"term_research"}}}' ;;
  'terminal close') echo '{"ok":true,"result":{"closed":true}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  return { dir, receipt, calls, fake, question: join(dir, "questions", "msg_question.json") };
}

test("Orca ask is recorded once and only for the pending Task", () => {
  const f = fixture();
  expect(scanOrcaQuestions(f.dir, f.fake)).toHaveLength(1);
  expect(scanOrcaQuestions(f.dir, f.fake)).toHaveLength(1);
  const question = JSON.parse(readFileSync(f.question, "utf8"));
  expect(question).toMatchObject({ id: "msg_question", task_id: "task_worker", dispatch_id: "ctx_worker", status: "needs_routing" });
  expect(readFileSync(f.calls, "utf8")).toContain("--peek --types question");
});

test("a question no pending Task asked goes to the coordinator, who dismisses it; it is never answered as a worker's", () => {
  const f = fixture();
  // The Run now waits on another Task; the message is a finished worker's leftover.
  writeFileSync(join(f.dir, "dispatch.json"), JSON.stringify({ run: "run_test", from: "term_coordinator", task: "task_other", dispatch: "ctx_other", terminal: "term_other" }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ stage: "spec", task: "task_other", dispatch_receipt: f.receipt, accepted: false }));
  const [open] = scanOrcaQuestions(f.dir, f.fake);
  expect(open).toMatchObject({ id: "msg_question", status: "unattributed" });
  expect(() => replyToQuestion(f.dir, "msg_question", "A", "coordinator", undefined, undefined, f.fake)).toThrow("dismiss it");
  // Asked before its Task was known: once the Run waits on that Task, it is an ordinary question again.
  writeFileSync(join(f.dir, "dispatch.json"), JSON.stringify({ run: "run_test", from: "term_coordinator", task: "task_worker", dispatch: "ctx_worker", terminal: "term_worker" }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ stage: "spec", task: "task_worker", dispatch_receipt: f.receipt, accepted: false }));
  expect(scanOrcaQuestions(f.dir, f.fake)[0]).toMatchObject({ id: "msg_question", status: "needs_routing", task_id: "task_worker" });
  // Back to a leftover from another Task: the coordinator dismisses it.
  writeFileSync(join(f.dir, "questions", "msg_question.json"), JSON.stringify({ ...JSON.parse(readFileSync(f.question, "utf8")), status: "unattributed" }));
  writeFileSync(join(f.dir, "dispatch.json"), JSON.stringify({ run: "run_test", from: "term_coordinator", task: "task_other", dispatch: "ctx_other", terminal: "term_other" }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ stage: "spec", task: "task_other", dispatch_receipt: f.receipt, accepted: false }));
  expect(dismissQuestion(f.dir, "msg_question")).toEqual({ status: "dismissed", question_id: "msg_question" });
  expect(scanOrcaQuestions(f.dir, f.fake)).toEqual([]);
  // With no Task in flight at all (the Run waits at an approval), such a question still reaches the coordinator.
  writeFileSync(join(f.dir, "questions", "msg_question.json"), JSON.stringify({ ...JSON.parse(readFileSync(f.question, "utf8")), status: "unattributed" }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ accepted: true }));
  expect(scanOrcaQuestions(f.dir, f.fake)[0]).toMatchObject({ id: "msg_question", status: "unattributed" });
});

test("Runner yields the original worker question to its coordinator", () => {
  const f = fixture();
  const config = JSON.parse(readFileSync(join(f.dir, "runner.json"), "utf8"));
  config.question_router_enabled = true;
  config.resident = false;
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify(config));
  const pending = JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8"));
  pending.phase = "dispatched"; pending.handoff = join(f.dir, "handoff.json"); pending.sent_at = new Date().toISOString();
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify(pending));
  const runner = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { env: { ...process.env, ORCA_ADE_BIN: f.fake } });
  expect(runner.exitCode, runner.stderr.toString()).toBe(0);
  expect(runner.stdout.toString()).toContain('"event":"orca_questions_pending"');
  expect(JSON.parse(readFileSync(f.question, "utf8")).status).toBe("needs_routing");
});

test("parallel package question is surfaced before package polling", () => {
  const f = fixture();
  const config = JSON.parse(readFileSync(join(f.dir, "runner.json"), "utf8"));
  config.question_router_enabled = true;
  config.resident = false;
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify(config));
  writeFileSync(join(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "implement", artifacts: {} }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ accepted: true }));
  writeFileSync(join(f.dir, "parallel-implementation.json"), JSON.stringify({ packages: {
    part_a: { phase: "dispatched", task: "task_worker", dispatch_receipt: f.receipt },
  } }));
  const runner = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { env: { ...process.env, ORCA_ADE_BIN: f.fake } });
  expect(runner.exitCode, runner.stderr.toString()).toBe(0);
  expect(runner.stdout.toString()).toContain('"event":"orca_questions_pending"');
  expect(JSON.parse(readFileSync(f.question, "utf8")).stage).toBe("implement");
});

test("coordinator answer replies to the original Orca question only once", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const before = Date.now();
  expect(replyToQuestion(f.dir, "msg_question", "Use A", "coordinator", undefined, undefined, f.fake).status).toBe("answered");
  const answeredAt = JSON.parse(readFileSync(f.question, "utf8")).answered_at;
  expect(Date.parse(answeredAt)).toBeGreaterThanOrEqual(before);
  expect(existsSync(join(f.dir, "mail"))).toBe(false);
  expect(replyToQuestion(f.dir, "msg_question", "Use B", "conversation", undefined, undefined, f.fake).status).toBe("already_answered");
  expect(JSON.parse(readFileSync(f.question, "utf8")).answered_at).toBe(answeredAt);
  const replies = readFileSync(f.calls, "utf8").split("\n").filter(x => x.startsWith("orchestration reply"));
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain("--id msg_question --body Use A --run run_test --from term_coordinator --retry-request");
});

test("only an answer bound to the current Run Task and Dispatch can reset its nudge clock", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const original = JSON.parse(readFileSync(f.question, "utf8")), at = "2026-10-12T03:00:00.000Z";
  const answered = { ...original, status: "answered", answered_at: at };
  writeFileSync(f.question, JSON.stringify(answered));
  expect(latestQuestionAnswerAt(f.dir, "task_worker", "ctx_worker", "run_test")).toBe(Date.parse(at));
  for (const patch of [{ run_id: "other_run" }, { task_id: "other_task" }, { dispatch_id: "other_dispatch" },
    { from: "dispatch:other_dispatch" }, { status: "replying" }, { answered_at: "invalid" }]) {
    writeFileSync(f.question, JSON.stringify({ ...answered, ...patch }));
    expect(latestQuestionAnswerAt(f.dir, "task_worker", "ctx_worker", "run_test")).toBe(0);
  }
});

test("without a mail recipient a question still goes to the user and is answered in conversation", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_coordinator", worktree: f.dir }));
  scanOrcaQuestions(f.dir, f.fake);
  const routed = routeQuestionToUser(f.dir, "msg_question");
  expect(routed.status).toBe("awaiting_user");
  expect(routed.mail_request).toBeUndefined();
  expect(existsSync(join(f.dir, "mail"))).toBe(false);
  expect(replyToQuestion(f.dir, "msg_question", "A", "conversation", "chat_msg_1", undefined, f.fake).status).toBe("answered");
});

test("only a user-routed question enters mail, and an earlier conversation answer makes it stale", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const routed = routeQuestionToUser(f.dir, "msg_question");
  expect(routed.status).toBe("awaiting_user");
  expect(existsSync(routed.mail_request)).toBe(true);
  expect(JSON.parse(readFileSync(routed.mail_request, "utf8")).kind).toBe("question");
  // The controller's Run id (not Orca's) is what the mail queue and mail watcher match against.
  expect(JSON.parse(readFileSync(routed.mail_request, "utf8")).run_id).toBe("controller-uuid-1");
  const questionBody = readFileSync(JSON.parse(readFileSync(routed.mail_request, "utf8")).content_path, "utf8");
  expect(questionBody).toContain("【需要你回答】");
  expect(questionBody).toContain("收到回答后");
  expect(replyToQuestion(f.dir, "msg_question", "A", "conversation", "chat_msg_1", undefined, f.fake).status).toBe("answered");
  const claim = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-mail.ts"), "claim", "--run-dir", f.dir, "--request", routed.mail_request]);
  expect(claim.exitCode).toBe(1);
  expect(claim.stderr.toString()).toContain("question is no longer awaiting the user");
});

test("email answer must match the sent question thread", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const routed = routeQuestionToUser(f.dir, "msg_question");
  const mail = JSON.parse(readFileSync(routed.mail_request, "utf8"));
  mail.status = "sent"; mail.gmail_thread_id = "thread_1"; mail.gmail_message_id = "sent_1";
  writeFileSync(routed.mail_request, JSON.stringify(mail));
  expect(() => replyToQuestion(f.dir, "msg_question", "B", "email", "reply_1", "wrong_thread", f.fake)).toThrow("Gmail reply must belong");
  expect(replyToQuestion(f.dir, "msg_question", "B", "email", "reply_1", "thread_1", f.fake).status).toBe("answered");
});

test("the bridge does not create a separate agent route", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  expect(() => replyToQuestion(f.dir, "msg_question", "A", "agent" as any, undefined, undefined, f.fake)).toThrow("valid channel");
  expect(existsSync(join(f.dir, "mail"))).toBe(false);
});

test("research Task is bound to the question, recoverable and never answers it automatically", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const started = startResearch(f.dir, "msg_question", "Check repository behavior", f.fake);
  expect(started).toMatchObject({ status: "researching", task: "task_research", dispatch: "ctx_research" });
  expect(startResearch(f.dir, "msg_question", "Check repository behavior", f.fake).status).toBe("research_already_started");
  writeFileSync(join(f.dir, "questions", "msg_question-research.json"), JSON.stringify({ answer: "A", evidence: ["source line 7"], needs_user: false }));
  expect(researchStatus(f.dir, "msg_question", f.fake)).toMatchObject({ status: "research_ready", answer: "A", needs_user: false });
  expect(JSON.parse(readFileSync(f.question, "utf8")).status).toBe("researching");
  expect(replyToQuestion(f.dir, "msg_question", "A", "coordinator", undefined, undefined, f.fake).status).toBe("answered");
  const calls = readFileSync(f.calls, "utf8");
  expect(calls.split("\n").filter(x => x.startsWith("orchestration task-create"))).toHaveLength(1);
  expect(calls.split("\n").filter(x => x.startsWith("orchestration reply"))).toHaveLength(1);
});

// A Run whose code has one committed file changed and one new file, neither committed, and an Orca that makes the
// Expert's copy as a real git worktree on its own branch. A file "fail-terminal" in the Run directory makes the terminal fail to open.
function expertFixture() {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const repo = join(f.dir, "repo"), copy = join(f.dir, "expert-copy");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args]).stdout.toString();
  mkdirSync(repo);
  git("init", "-q"); git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "old\n"); git("add", "a.txt"); git("commit", "-qm", "base");
  writeFileSync(join(repo, "a.txt"), "changed\n"); writeFileSync(join(repo, "b.txt"), "new\n");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, mail_to: "user@example.com", mail_delay_seconds: 0 }));
  const fake = join(f.dir, "orca-expert");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'worktree show') printf '%s\\n' "$*" >> '${f.calls}'; case "$*" in
    *expert-copy*) echo '{"ok":true,"result":{"worktree":{"path":"${copy}","id":"wt_copy","repoId":"repo","hostId":"host","parentWorktreeId":"wt_run"}}}' ;;
    *) echo '{"ok":true,"result":{"worktree":{"path":"${repo}","id":"wt_run","repoId":"repo","hostId":"host"}}}' ;; esac ;;
  'worktree create') printf '%s\\n' "$*" >> '${f.calls}'; git -C '${repo}' worktree add -q -b expert-branch '${copy}' >/dev/null 2>&1; echo '{"ok":true,"result":{"worktree":{"path":"${copy}"}}}' ;;
  'worktree rm') printf '%s\\n' "$*" >> '${f.calls}'; git -C '${repo}' worktree remove --force '${copy}'; echo '{"ok":true,"result":{}}' ;;
  'terminal create') [ -f '${f.dir}/fail-terminal' ] && exit 1; exec '${f.fake}' "$@" ;;
  'terminal show') printf '%s\\n' "$*" >> '${f.calls}'; echo '{"ok":true,"result":{"terminal":{"handle":"term_research","connected":true,"writable":true,"agentIdentity":"claude","worktreePath":"${copy}","ptyId":"pty","incarnationId":"launch1"}}}' ;;
  *) exec '${f.fake}' "$@" ;;
esac
`);
  chmodSync(fake, 0o755);
  const calls = (prefix: string) => readFileSync(f.calls, "utf8").split("\n").filter(x => x.startsWith(prefix)).length;
  return { ...f, repo, copy, git, fake, calls };
}
function withAde<T>(fake: string, action: () => T): T {
  const saved = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try { return action(); } finally { if (saved === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = saved; }
}

test("the Expert works in a copy of the Run's code as it is now, its hand-in comes back as it is, and the copy is removed", () => {
  const f = expertFixture();
  const before = f.git("status", "--porcelain");
  withAde(f.fake, () => {
    const started = startExpert(f.dir, "msg_question", "Find why the retry never succeeds", f.fake);
    expect(started).toMatchObject({ status: "expert_working", task: "task_research", agent: "claude", model: "fable", worktree: f.copy });
    // The copy holds the uncommitted change and the new file; the Run's directory, index and stash list are untouched.
    expect(readFileSync(join(f.copy, "a.txt"), "utf8")).toBe("changed\n");
    expect(readFileSync(join(f.copy, "b.txt"), "utf8")).toBe("new\n");
    expect(f.git("status", "--porcelain")).toBe(before);
    expect(f.git("stash", "list")).toBe("");
    const spec = readFileSync(join(f.dir, "questions", "msg_question-expert-1.txt"), "utf8");
    expect(spec).toContain(`The Run's own directory is ${f.repo}: read it if you need to, never change it`);
    expect(spec).toContain("Do not ask the coordinator questions");
    expect(spec).toContain("new files included");
    expect(startExpert(f.dir, "msg_question", "again", f.fake).status).toBe("expert_already_started");
    // Handed in with parts missing: shown as it is, with what is missing, not refused.
    writeFileSync(join(f.dir, "questions", "msg_question-expert-1.json"), JSON.stringify({ root_cause: "重试时连接没关", solution: "复用连接" }));
    expect(expertStatus(f.dir, "msg_question", f.fake)).toMatchObject({ status: "expert_done", proposal: { root_cause: "重试时连接没关" },
      missing: ["changes_architecture", "verified"], patch: null });
    expertStatus(f.dir, "msg_question", f.fake);
    expect(f.calls("orchestration task-create")).toBe(1);
    expect(f.calls(`worktree rm --worktree path:${f.copy}`)).toBe(1);
    // The copy and the branch Orca made for it are gone.
    expect(existsSync(f.copy)).toBe(false);
    expect(f.git("branch", "--list", "expert-branch")).toBe("");
    // The coordinator takes the proposal to the user, and the user's answer goes back to the worker.
    // Asked once before the Expert; the proposal still goes out by mail of its own.
    routeQuestionToUser(f.dir, "msg_question");
    const mails = () => readdirSync(join(f.dir, "mail")).filter(x => x.startsWith("question-")).length;
    expect(mails()).toBe(1);
    routeQuestionToUser(f.dir, "msg_question", "专家建议复用连接，不改架构");
    expect(mails()).toBe(2);
    expect(readFileSync(join(f.dir, "questions", "msg_question.txt"), "utf8")).toContain("协调者说明：专家建议复用连接，不改架构");
    expect(replyToQuestion(f.dir, "msg_question", "按专家方案修", "conversation", undefined, undefined, f.fake).status).toBe("answered");
  });
});

test("an Expert start that broke off before Orca had a Task is tried again; one can be given up, and asked again afterwards", () => {
  const f = expertFixture();
  withAde(f.fake, () => {
    writeFileSync(join(f.dir, "fail-terminal"), "");
    expect(startExpert(f.dir, "msg_question", "Find the cause", f.fake)).toMatchObject({ status: "expert_not_started" });
    expect(expertStatus(f.dir, "msg_question", f.fake)).toMatchObject({ status: "expert_not_started" });
    rmSync(join(f.dir, "fail-terminal"));
    expect(startExpert(f.dir, "msg_question", "Find the cause", f.fake)).toMatchObject({ status: "expert_working", worktree: f.copy });
    // Given up: the copy and branch go; a new attempt gets its own files.
    expect(stopExpert(f.dir, "msg_question", f.fake)).toMatchObject({ status: "expert_stopped", proposal: null });
    expect(existsSync(f.copy)).toBe(false);
    expect(f.git("branch", "--list", "expert-branch")).toBe("");
    expect(startExpert(f.dir, "msg_question", "Try the other direction", f.fake)).toMatchObject({ status: "expert_working" });
    expect(readFileSync(join(f.dir, "questions", "msg_question-expert-2.txt"), "utf8")).toContain("Try the other direction");
  });
});

test("a workflow file without an Expert uses the Research agent instead of stopping", () => {
  const f = expertFixture();
  const workflow = Bun.YAML.parse(readFileSync(resolve(import.meta.dir, "../workflow.yaml"), "utf8")) as any;
  delete workflow.agents.Expert;
  workflow.agents.Research = { provider: "claude", model: "opus", stages: ["research"] };
  const source = join(f.dir, "workflow.json");
  writeFileSync(source, JSON.stringify(workflow));
  writeFileSync(join(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "spec", artifacts: {}, workflow_source: source }));
  withAde(f.fake, () => expect(startExpert(f.dir, "msg_question", "Find the cause", f.fake))
    .toMatchObject({ status: "expert_working", agent: "claude", model: "opus", note: expect.stringContaining("the Research agent works as the Expert") }));
});

test("legacy Spec clarification queues the same question for email, and mail sent after the stage moved is still recorded as sent", () => {
  const f = fixture();
  const questionPath = join(f.dir, "clarification.json");
  const body = JSON.stringify({ question: "Choose A or B?", options: [{ label: "A", impact: "fast" }, { label: "B", impact: "safe" }] });
  writeFileSync(questionPath, body);
  const digest = createHash("sha256").update(body).digest("hex");
  writeFileSync(join(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "clarify",
    pending_question: { path: questionPath, sha256: digest, from: "spec" }, artifacts: {} }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ accepted: true }));
  const paused = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir]);
  expect(paused.stdout.toString()).toContain('"event":"question_pending"');
  expect(paused.stdout.toString()).not.toContain('"kind":"clarification"'); // the coordinator, not the runner, sends it
  const runner = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "notify", "--run-dir", f.dir]);
  expect(runner.exitCode, runner.stderr.toString()).toBe(0);
  expect(runner.stdout.toString()).toContain('"kind":"clarification"');
  const request = join(f.dir, "mail", (runner.stdout.toString().match(/clarification-[a-f0-9]{12}\.json/) ?? [])[0]);
  expect(existsSync(request)).toBe(true);
  const claim = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-mail.ts"), "claim", "--run-dir", f.dir, "--request", request]);
  expect(claim.exitCode, claim.stderr.toString()).toBe(0);
  expect(JSON.parse(claim.stdout.toString()).content).toContain("Choose A or B?");
  writeFileSync(join(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "spec", artifacts: {} }));
  const sent = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-mail.ts"), "sent", "--run-dir", f.dir,
    "--request", request, "--claim-token", JSON.parse(claim.stdout.toString()).token, "--message-id", "sent_1", "--thread-id", "thread_1"]);
  // The mail went out anyway: it is recorded as sent so a reply in its thread is still read (and judged by the coordinator).
  expect(sent.exitCode, sent.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(request, "utf8")).status).toBe("sent");
});

test("a worker that finished with its question unanswered: the question stops blocking, its work waits, and the answer brings a redo", () => {
  const f = fixture();
  // The asking worker's Task has ended.
  writeFileSync(f.fake, readFileSync(f.fake, "utf8").replace(`'orchestration task-list') echo '{"ok":true,"result":{"tasks":[`,
    `'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_worker","run_id":"run_test","status":"completed"},`));
  const config = JSON.parse(readFileSync(join(f.dir, "runner.json"), "utf8"));
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ ...config, question_router_enabled: true, poll_seconds: 1, resident: false }));
  const handoff = join(f.dir, "handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "spec", outcome: "done", artifacts: {} }));
  writeFileSync(join(f.dir, "runner-pending.json"), JSON.stringify({ stage: "spec", task: "task_worker", terminal: "term_worker", dispatch_receipt: f.receipt,
    handoff, phase: "dispatched", sent_at: new Date().toISOString(), accepted: false }));
  const resume = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", f.dir],
    { env: { ...process.env, ORCA_ADE_BIN: f.fake } });

  const waiting = resume();
  expect(waiting.stdout.toString()).not.toContain("orca_questions_pending"); // no longer loops on a question nobody can receive
  expect(waiting.stdout.toString()).toContain('"event":"handoff_waits_for_answer"');
  expect(JSON.parse(readFileSync(f.question, "utf8")).status).toBe("orphaned");

  // The answer is kept for the redo instead of being sent to the closed worker.
  expect(replyToQuestion(f.dir, "msg_question", "选 A", "conversation", undefined, undefined, f.fake).status).toBe("answered_late");
  expect(readFileSync(f.calls, "utf8")).not.toContain("orchestration reply");

  // Stop the fake Orca at the redo's dispatch, so the author kept for it can be checked.
  writeFileSync(f.fake, readFileSync(f.fake, "utf8").replace(`'orchestration task-create') echo`, `'orchestration task-create') exit 99; echo`));
  const redo = resume();
  expect(redo.stdout.toString(), redo.stderr.toString()).toContain('"event":"redo_with_late_answer"');
  expect(JSON.parse(readFileSync(join(f.dir, "late-answers.json"), "utf8"))).toEqual([{ stage: "spec", question: "Which behavior is expected?", answer: "选 A" }]);
  expect(existsSync(handoff)).toBe(false); // the early submission is set aside
  expect(JSON.parse(readFileSync(join(f.dir, "authors.json"), "utf8")).PM).toBeUndefined();
  expect(JSON.parse(readFileSync(join(f.dir,"author-transfers","PM-task_worker.json"),"utf8")).original.task).toBe("task_worker");
});

test("a mixed mailbox batch is saved before acknowledgement and its question remains routable", () => {
  const f = fixture();
  const acks = join(f.dir, "acks.txt");
  // Unacknowledged, the check replays one batch holding a worker report and the worker's question.
  writeFileSync(f.fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${f.calls}'
case "$*" in
  *--ack*) printf '%s\\n' "$*" >> '${acks}'; echo '{"ok":true,"result":{"messages":[]}}' ;;
  *--peek*) echo '{"ok":true,"result":{"messages":[{"id":"msg_question","run_id":"run_test","type":"question","from_handle":"dispatch:ctx_worker","to_handle":"run:run_test","body":"Which behavior is expected?","payload":"{\\\\"taskId\\\\":\\\\"task_worker\\\\",\\\\"dispatchId\\\\":\\\\"ctx_worker\\\\",\\\\"options\\\\":[]}","created_at":"2026-09-29T00:00:00Z"}]}}' ;;
  'orchestration check'*) if [ -e '${acks}' ]; then echo '{"ok":true,"result":{"messages":[]}}'; else echo '{"ok":true,"result":{"deliveryId":"delivery_1","messages":[{"id":"msg_done","type":"worker_done"},{"id":"msg_question","type":"question"}]}}'; fi ;;
  'orchestration task-list'*) echo '{"ok":true,"result":{"tasks":[]}}' ;;
  *) exit 99 ;;
esac
`);
  expect(drainOrcaMailbox(f.dir, f.fake)).toBe(2);
  expect(existsSync(acks)).toBe(true);
  expect(existsSync(join(f.dir, "inbox"))).toBe(true);
  expect(scanOrcaQuestions(f.dir, f.fake)).toHaveLength(1);
  expect(drainOrcaMailbox(f.dir, f.fake)).toBe(0);
  expect(readFileSync(acks, "utf8")).toContain("--ack delivery_1 --peek");
});

test("an answer whose Orca reply timed out is sent again as it was, and the caller learns which text the worker got", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  routeQuestionToUser(f.dir, "msg_question");
  // The first reply call was cut off after the question was marked as being answered.
  writeFileSync(f.question, JSON.stringify({ ...JSON.parse(readFileSync(f.question, "utf8")), status: "replying", answer: "选 A", answer_channel: "conversation", reply_request_id: "req-saved" }));
  const resent = replyToQuestion(f.dir, "msg_question", "其实选 B", "conversation", "chat_2", undefined, f.fake) as any;
  expect(resent).toMatchObject({ status: "answered", delivered: "选 A", not_delivered: "其实选 B" });
  const replies = readFileSync(f.calls, "utf8").split("\n").filter(x => x.startsWith("orchestration reply"));
  expect(replies).toEqual([expect.stringContaining("--body 选 A --run run_test --from term_coordinator --retry-request req-saved")]);
  expect(JSON.parse(readFileSync(f.question, "utf8")).status).toBe("answered");
});

test("a late answer to a parallel package worker that has finished is stored, and the package waits for it", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-question-package-"));
  const repo = join(dir, "repo"); mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "baseline"]).exitCode).toBe(0);
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `\`\`\`workflow-work-packages\n${JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "A", depends_on: [], owned_paths: ["a.txt"], validation: ["check"] },
    { id: "TASK-02", description: "B", depends_on: [], owned_paths: ["b.txt"], validation: ["check"] },
  ] })}\n\`\`\`\n`);
  const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "request", stage: "implement", repo_path: repo, artifacts: { plan: { path: plan, sha256: digest } } }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const handoff = join(dir, "a-handoff.json");
  writeFileSync(handoff, JSON.stringify({ package_id: "TASK-01", outcome: "done", changed_paths: [] }));
  const progressFile = join(dir, "parallel-implementation.json");
  writeFileSync(progressFile, JSON.stringify({ plan_sha256: digest, baseline_dirty: {}, packages: {
    "TASK-01": { id: "TASK-01", phase: "dispatched", task: "task_a", terminal: "term_a", handoff, task_file: join(dir, "a-task.txt"), dispatch_receipt: join(dir, "a-receipt.json") },
    "TASK-02": { id: "TASK-02", phase: "completed", handoff: join(dir, "b-handoff.json"), task_file: join(dir, "b-task.txt") },
  } }));
  mkdirSync(join(dir, "questions"));
  const question = join(dir, "questions", "msg_pkg.json");
  // The package worker asked, the question went to the user, and the worker finished without the answer.
  writeFileSync(question, JSON.stringify({ id: "msg_pkg", run_id: "run_test", stage: "implement", task_id: "task_a", dispatch_id: "ctx_a", from: "dispatch:ctx_a",
    text: "用哪种格式？", options: [], status: "orphaned", route: "user", created_at: "2026-10-01T00:00:00Z" }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
if [ "$1" = orchestration ] && [ "$2" = task-list ]; then echo '{"ok":true,"result":{"tasks":[{"id":"task_a","run_id":"run_test","status":"completed","result":"{\\\\"reportedBy\\\\":\\\\"term_a\\\\",\\\\"outcome\\\\":\\\\"succeeded\\\\"}"}]}}'; exit 0; fi
exit 99
`);
  chmodSync(fake, 0o755);
  const resume = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });

  const held = resume();
  expect(held.stdout.toString(), held.stderr.toString()).toContain('"event":"handoff_waits_for_answer"');
  expect(JSON.parse(readFileSync(progressFile, "utf8")).packages["TASK-01"].phase).toBe("dispatched"); // not accepted without the answer

  // The package is settled by then as far as the question bridge knows; the answer is still kept, not refused.
  writeFileSync(progressFile, JSON.stringify({ ...JSON.parse(readFileSync(progressFile, "utf8")), packages: { ...JSON.parse(readFileSync(progressFile, "utf8")).packages,
    "TASK-01": { ...JSON.parse(readFileSync(progressFile, "utf8")).packages["TASK-01"], phase: "completed" } } }));
  expect(replyToQuestion(dir, "msg_pkg", "用 JSON", "conversation", undefined, undefined, fake).status).toBe("answered_late");
  writeFileSync(progressFile, JSON.stringify({ ...JSON.parse(readFileSync(progressFile, "utf8")), packages: { ...JSON.parse(readFileSync(progressFile, "utf8")).packages,
    "TASK-01": { ...JSON.parse(readFileSync(progressFile, "utf8")).packages["TASK-01"], phase: "dispatched" } } }));

  // With the answer in, the package is accepted and the answer goes on to the integration worker.
  resume();
  expect(JSON.parse(readFileSync(progressFile, "utf8")).packages["TASK-01"].phase).toBe("completed");
  expect(JSON.parse(readFileSync(join(dir, "late-answers.json"), "utf8"))).toEqual([{ stage: "implement", package: "TASK-01", question: "用哪种格式？", answer: "用 JSON" }]);
  expect(JSON.parse(readFileSync(question, "utf8")).applied_late).toBe(true);
});

test("a question lock left without an owner by a killed process does not block the answer for ever", () => {
  const f = fixture(); scanOrcaQuestions(f.dir, f.fake);
  const lock = `${f.question}.lock`;
  mkdirSync(lock); const old = new Date(Date.now() - 120_000); utimesSync(lock, old, old);
  expect(replyToQuestion(f.dir, "msg_question", "Use A", "coordinator", undefined, undefined, f.fake).status).toBe("answered");
  expect(existsSync(lock)).toBe(false);
});

test("question peek recovers from JSON transport failure without reopening an answered question", () => {
  const f = fixture();
  scanOrcaQuestions(f.dir, f.fake);
  replyToQuestion(f.dir, "msg_question", "Old answer already applied", "coordinator", undefined, undefined, f.fake);
  const answered = readFileSync(f.question, "utf8"), original = readFileSync(f.fake, "utf8");
  // A different ask from the very same Task/Dispatch, not an unanswered old ask.
  writeFileSync(f.fake, original.replaceAll('msg_question', 'msg_new').replace('case "$1 $2" in', `if [ ! -e '${f.dir}/failed' ]; then
  touch '${f.dir}/failed'
  echo '{"id":"req_peek","ok":false,"error":{"code":"runtime_unavailable","message":"temporary check outage"}}'
  exit 1
fi
case "$1 $2" in`));
  expect(scanOrcaQuestions(f.dir, f.fake).map(x => x.id)).toEqual(["msg_new"]);
  drainOrcaMailbox(f.dir, f.fake);
  expect(readFileSync(f.question, "utf8")).toBe(answered);
  replyToQuestion(f.dir, "msg_new", "Submit the existing handoff", "coordinator", undefined, undefined, f.fake);
  expect(scanOrcaQuestions(f.dir, f.fake)).toEqual([]);
  expect(JSON.parse(readFileSync(join(f.dir, "questions/msg_new.json"), "utf8"))).toMatchObject({ status: "answered", orca_reply_id: "msg_answer" });
  expect(readFileSync(f.calls, "utf8")).not.toContain("task-create");
  expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).task).toBe("task_worker");
});


test("a transient reply failure is not blindly retried and retains the original reply request", () => {
  const f = fixture();
  scanOrcaQuestions(f.dir, f.fake);
  const original = readFileSync(f.fake, "utf8");
  writeFileSync(f.fake, original.replace("'orchestration reply') echo", "'orchestration reply') echo '{\"id\":\"req_reply\",\"ok\":false,\"error\":{\"code\":\"runtime_unavailable\",\"message\":\"reply receipt unknown\"}}'; exit 1; echo"));
  let failure: any;
  try { replyToQuestion(f.dir, "msg_question", "original answer", "coordinator", undefined, undefined, f.fake); }
  catch (error) { failure = error; }
  expect(failure?.orca_unavailable).toBe(false);
  expect(failure?.message).toContain("req_reply");
  const replying = JSON.parse(readFileSync(f.question, "utf8"));
  expect(replying.status).toBe("replying");
  const replyCalls = () => readFileSync(f.calls, "utf8").split("\n").filter(x => x.startsWith("orchestration reply"));
  expect(replyCalls()).toHaveLength(1);
  writeFileSync(f.fake, original);
  replyToQuestion(f.dir, "msg_question", "different answer", "coordinator", undefined, undefined, f.fake);
  expect(replyCalls()).toHaveLength(2);
  expect(replyCalls()[0]).toContain(`--retry-request ${replying.reply_request_id}`);
  expect(replyCalls()[1]).toContain(`--retry-request ${replying.reply_request_id}`);
  expect(JSON.parse(readFileSync(f.question, "utf8"))).toMatchObject({ status: "answered", answer: "original answer" });
});

test("on a Run a session started, a user question is not mailed and only that session answers in the user's place", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "spec", artifacts: {},
    initiator: { kind: "session", session: "orca_session_id:seagrass", name: "seagrass-03", recorded_at: "2026-11-15T00:00:00Z" } }));
  scanOrcaQuestions(f.dir, f.fake);
  const routed = routeQuestionToUser(f.dir, "msg_question");
  expect(routed.status).toBe("awaiting_user");
  expect(routed.mail_request).toBeUndefined();
  expect(() => replyToQuestion(f.dir, "msg_question", "A", "initiator", undefined, undefined, f.fake, "orca_session_id:other")).toThrow("does not match");
  expect(replyToQuestion(f.dir, "msg_question", "A", "initiator", undefined, undefined, f.fake, "orca_session_id:seagrass").status).toBe("answered");
  expect(JSON.parse(readFileSync(f.question, "utf8"))).toMatchObject({ answer_channel: "initiator", answer_initiator_session: "orca_session_id:seagrass" });
  const relayed = fixture();
  writeFileSync(join(relayed.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller-uuid-1", stage: "spec", artifacts: {},
    initiator: { kind: "session", session: "orca_session_id:seagrass", name: "seagrass-03", authorization_text: "都交给它", recorded_at: "2026-11-15T00:00:00Z" } }));
  scanOrcaQuestions(relayed.dir, relayed.fake); routeQuestionToUser(relayed.dir, "msg_question");
  replyToQuestion(relayed.dir, "msg_question", "B", "initiator", undefined, undefined, relayed.fake, "orca_session_id:seagrass", "这次也交给它");
  expect(JSON.parse(readFileSync(relayed.question, "utf8")).answer_user_authorization_text).toBe("这次也交给它");
});
