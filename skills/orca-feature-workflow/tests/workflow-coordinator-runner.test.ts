import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { hasOutstandingMail, mailWatchOnce } from "../scripts/workflow-mail-watch";
import { pendingCoordinatorDecisions, submitCoordinatorDecision, workflowStateVersion } from "../scripts/workflow-coordinator";
import { acquireDirLock } from "../scripts/workflow-run-lock";
import { claimInboxEntry, listInbox } from "../scripts/workflow-inbox";
import { replyToQuestion } from "../scripts/workflow-questions";
import { workerMessageQueued } from "../scripts/workflow-alert-scope";
import { acknowledgeNotification, ensureNotification, listNotifications } from "../scripts/workflow-notification";

test("delivery alerts use current Dispatch recovery even before the runner clears its watch", () => {
  const { dir } = fixture();
  const since = Date.now() - 5000;
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ task: "task_recovery", terminal: "term_worker",
    phase: "dispatched", accepted: false, dispatch_receipt: join(dir, "receipt.json") }));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ dispatch: "ctx_current" }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_recovery: {
    queued_nudge: { request_id: "request_current", at: since } } }));
  const replyPath = join(dir, "nudge-replies.json");
  writeFileSync(replyPath, JSON.stringify([{ from: "term_worker", dispatch: "ctx_previous", at: new Date().toISOString() }]));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(true);
  writeFileSync(replyPath, JSON.stringify([{ from: "term_worker", dispatch: "ctx_current", at: new Date(since - 5000).toISOString() }]));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(true);
  writeFileSync(replyPath, JSON.stringify([{ from: "term_worker", dispatch: "ctx_current", at: new Date().toISOString() }]));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(false);
  writeFileSync(replyPath, "[]");
  mkdirSync(join(dir, "questions"));
  const question = { run_id: "run_test", task_id: "task_recovery", dispatch_id: "ctx_current",
    from: "dispatch:ctx_current", status: "needs_routing", created_at: new Date().toISOString() };
  writeFileSync(join(dir, "questions", "new-question.json"), JSON.stringify({ ...question, status: "unattributed" }));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(true);
  writeFileSync(join(dir, "questions", "new-question.json"), JSON.stringify({ ...question, task_id: "task_previous" }));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(true);
  writeFileSync(join(dir, "questions", "new-question.json"), JSON.stringify(question));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(false);
  // The same question predating a queued nudge is still a valid reason to wait, not a delivery failure.
  writeFileSync(join(dir, "questions", "new-question.json"), JSON.stringify({ ...question, created_at: new Date(since - 60000).toISOString() }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_recovery: {
    waiting_for_answer: true, queued_nudge: { request_id: "request_current", at: since } } }));
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(false);
});

test("an incomplete legacy recovery file keeps the queued delivery alert active", () => {
  const { dir } = fixture();
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ task: "task_recovery", terminal: "term_worker", accepted: false }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_recovery: {
    queued_nudge: { request_id: "request_current", at: Date.now() - 5000 } } }));
  writeFileSync(join(dir, "nudge-replies.json"), "[{broken");
  expect(workerMessageQueued(dir, "task_recovery", "request_current")).toBe(true);
});

test("resident runner retries applied inbox bookkeeping without exiting or replaying the action", async () => {
  const { dir, fake } = fixture();
  const inbox = join(dir, "inbox"); mkdirSync(inbox);
  const messagePath = join(inbox, `${createHash("sha256").update("msg_applied").digest("hex")}.json`);
  writeFileSync(messagePath, JSON.stringify({ id: "msg_applied", run_id: "run_test", type: "escalation",
    raw: {}, received_at: new Date().toISOString(), claimed_at: new Date().toISOString() }));
  const decisions = join(dir, "coordinator-decisions"); mkdirSync(decisions);
  writeFileSync(join(decisions, `${createHash("sha256").update("already-applied").digest("hex")}.json`), JSON.stringify({
    decision_id: "already-applied", source_ids: ["msg_applied"], expected_state_version: "old-version",
    action: "hold", reason: "already executed", affected_tasks: [], verification_scope: ["clarify"],
    status: "applied", created_at: new Date().toISOString(), settled_at: new Date().toISOString(),
  }));
  let release = acquireDirLock(`${messagePath}.lock`)!;
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    await Bun.sleep(1200);
    expect(child.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(messagePath, "utf8")).resolved_at).toBeUndefined();
    release(); release = () => {};
    await waitFor(() => !!JSON.parse(readFileSync(messagePath, "utf8")).resolved_at);
    expect(JSON.parse(readFileSync(messagePath, "utf8")).resolution_id).toBe("already-applied");
    expect(existsSync(join(dir, "coordinator-hold.json"))).toBe(false);
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { release(); if (child.exitCode === null) child.kill(); await child.exited; }
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-resident-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "clarify", artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator",
    worktree: dir, poll_seconds: 1, question_router_enabled: true }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in\n  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;\n  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;\n  *) exit 99 ;;\nesac\n`);
  chmodSync(fake, 0o755);
  return { dir, fake };
}

function waitingWorkerFixture(status: "needs_routing" | "awaiting_user") {
  const { dir, fake } = fixture(), sends = join(dir, "sends.log"), longAgo = Date.now() - 3 * 3600_000;
  writeFileSync(sends, "");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "code_review", artifacts: {} }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", task: "task_waiting", terminal: "term_worker", phase: "dispatched",
    handoff: join(dir, "handoff.json"), dispatch_receipt: join(dir, "receipt.json"), sent_at: new Date(longAgo).toISOString() }));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ task: "task_waiting", dispatch: "ctx_waiting", terminal: "term_worker", turn_started: true }));
  mkdirSync(join(dir, "questions"));
  const question = join(dir, "questions", "msg_unlock.json");
  writeFileSync(question, JSON.stringify({ id: "msg_unlock", run_id: "run_test", stage: "code_review", task_id: "task_waiting", dispatch_id: "ctx_waiting",
    from: "dispatch:ctx_waiting", text: "Please unlock the phone", options: [], created_at: new Date().toISOString(), status,
    ...(status === "awaiting_user" ? { route: "user" } : {}) }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_waiting: { since: longAgo, nudged_at: longAgo, nudges: 2 } }));
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_waiting","run_id":"run_test","status":"dispatched"}]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') printf '%s\\n' "$*" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"req_wait","stages":["input_accepted"]}}}}' ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"connected":true}}}' ;;
  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["working"]}}}' ;;
  'orchestration dispatch-show') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_waiting"}}}' ;;
  *) exit 99 ;;
esac\n`);
  return { dir, fake, sends, question };
}

test("a question routed to the user stops coordinator wait retries even without a turn receipt", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("needs_routing");
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    const notice = join(dir, "runner-wait-notice.json"), mode = join(dir, "runner-mode.json");
    await waitFor(() => existsSync(notice) && JSON.parse(readFileSync(notice, "utf8")).request_id === "req_wait"
      && readFileSync(sends, "utf8").split("\n").filter(Boolean).length === 1);
    const first = readWaitNotice(dir, notice), firstRecord = listNotifications(dir).find(item => item.id === first.notification_id)!;
    expect(readFileSync(sends, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    put(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status: "awaiting_user", route: "user" }));
    put(notice, JSON.stringify({ ...JSON.parse(readFileSync(notice, "utf8")), at_ms: Date.now() - 6 * 60_000 }));
    await waitFor(() => JSON.parse(readFileSync(mode, "utf8")).reason === "user_reply" && !existsSync(notice));
    expect(JSON.parse(readFileSync(mode, "utf8")).reason).toBe("user_reply");
    expect(existsSync(notice)).toBe(false);
    expect(listNotifications(dir).find(item => item.id === firstRecord.id)?.status).toBe("obsolete");
    expect(readFileSync(sends, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    // A genuinely new question still needs the coordinator, even while the first one waits on the user.
    put(join(dir, "questions", "msg_new.json"), JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), id: "msg_new", status: "needs_routing", route: undefined }));
    await waitFor(() => listNotifications(dir).some(item => item.kind === "wait" && (item.source as any)?.reason === "worker_question" && item.status === "pending"));
    expect(readFileSync(sends, "utf8").split("\n").filter(Boolean)).toHaveLength(1); // one run-wide wake interval coalesces the new matter
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("answering a worker question starts a full nudge interval, including across a runner restart", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("awaiting_user"), watch = join(dir, "worker-watch.json");
  const start = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  let child = start();
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(JSON.parse(readFileSync(watch, "utf8")).task_waiting.waiting_for_answer).toBe(true);
    const paused = JSON.parse(readFileSync(watch, "utf8"));
    paused.task_waiting.queued_nudge = { request_id: "old_nudge", at: Date.now() - 6 * 60_000 };
    put(watch, JSON.stringify(paused));
    await Bun.sleep(1200);
    expect(readFileSync(sends, "utf8")).toBe("");
    child.kill(); await child.exited;
    writeFileSync(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status: "answered" }));
    const resumedAt = Date.now();
    child = start();
    await waitFor(() => JSON.parse(readFileSync(watch, "utf8")).task_waiting.nudged_at >= resumedAt);
    await Bun.sleep(1200);
    const seen = JSON.parse(readFileSync(watch, "utf8")).task_waiting;
    expect(seen.nudges).toBe(0);
    expect(seen.queued_nudge).toBeUndefined();
    expect(readFileSync(sends, "utf8")).toBe("");
    // Once the full interval elapses, ordinary monitoring resumes.
    put(watch, JSON.stringify({ task_waiting: { ...seen, nudged_at: Date.now() - 21 * 60_000 } }));
    await waitFor(() => readFileSync(sends, "utf8").includes("--terminal term_worker"));
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("an answer completed between runner scans still resets the worker's nudge interval once", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("awaiting_user"), watch = join(dir, "worker-watch.json");
  const answeredAt = new Date().toISOString();
  writeFileSync(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status: "answered", answered_at: answeredAt }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => JSON.parse(readFileSync(watch, "utf8")).task_waiting.nudged_at >= Date.parse(answeredAt));
    await Bun.sleep(1300);
    expect(readFileSync(sends, "utf8")).toBe("");
    const seen = JSON.parse(readFileSync(watch, "utf8")).task_waiting;
    expect(seen.nudged_at).toBeGreaterThanOrEqual(Date.parse(answeredAt));
    // Re-reading the same answered question must not keep extending the interval.
    put(watch, JSON.stringify({ task_waiting: { ...seen, nudged_at: Date.now() - 21 * 60_000 } }));
    await waitFor(() => readFileSync(sends, "utf8").includes("--terminal term_worker"));
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a user-routed question retires an unconfirmed inbox notice instead of reviving it after the answer", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("awaiting_user"), inbox = join(dir, "inbox");
  mkdirSync(inbox);
  writeFileSync(join(inbox, `${createHash("sha256").update("msg_unlock").digest("hex")}.json`), JSON.stringify({ id: "msg_unlock", run_id: "run_test",
    task_id: "task_waiting", dispatch_id: "ctx_waiting", type: "question", received_at: new Date().toISOString(), raw: {} }));
  const notice = join(dir, "runner-inbox-notice.json");
  writeFileSync(notice, JSON.stringify({ ids: ["msg_unlock"], delivered: false, accepted: true, request_id: "old_inbox_request", at_ms: Date.now() - 6 * 60_000 }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(existsSync(notice)).toBe(false);
    put(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status: "answered", answered_at: new Date().toISOString() }));
    await Bun.sleep(1200);
    expect(readFileSync(sends, "utf8")).not.toContain("--terminal term_coordinator");
    expect(readFileSync(sends, "utf8")).not.toContain("--retry-request old_inbox_request");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("an open user question does not silence an unrouted orphaned question in another package", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("awaiting_user");
  writeFileSync(join(dir, "questions", "msg_orphan.json"), JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), id: "msg_orphan",
    task_id: "task_orphan", dispatch_id: "ctx_orphan", from: "dispatch:ctx_orphan", status: "orphaned", route: undefined }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ packages: {
    "TASK-01": { task: "task_waiting", phase: "dispatched" }, "TASK-02": { task: "task_orphan", phase: "dispatched" },
  } }));
  // The active stage is implement; both questions and the retained single pending worker belong to it.
  for (const name of ["workflow-state.json", "runner-pending.json"]) {
    const path = join(dir, name); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), stage: "implement" }));
  }
  for (const name of ["msg_unlock.json", "msg_orphan.json"]) {
    const path = join(dir, "questions", name); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), stage: "implement" }));
  }
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason).toBe("worker_question");
    // Mode is written before the CLI returns. Wait for its durable receipt, not just wait entry.
    const notice = join(dir, "runner-wait-notice.json");
    await waitFor(() => existsSync(notice) && JSON.parse(readFileSync(notice, "utf8")).request_id === "req_wait");
    expect(readFileSync(sends, "utf8")).toContain("--terminal term_coordinator");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each([true, false])("a dispatching package's own user question is quiet even before its Task is recorded (recorded=%s)", async recorded => {
  const { dir, fake, sends, question } = waitingWorkerFixture("awaiting_user");
  for (const name of ["workflow-state.json", "runner-pending.json"]) {
    const path = join(dir, name); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), stage: "implement" }));
  }
  writeFileSync(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), stage: "implement" }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ packages: { "TASK-01": {
    phase: "dispatching", task: recorded ? "task_waiting" : undefined, dispatch_receipt: join(dir, "receipt.json"),
  } } }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason).toBe("user_reply");
    expect(readFileSync(sends, "utf8")).toBe("");
    // A different package without an identified question is still the coordinator's concern.
    const path = join(dir, "parallel-implementation.json"), parallel = JSON.parse(readFileSync(path, "utf8"));
    parallel.packages["TASK-02"] = { phase: "dispatching" };
    put(path, JSON.stringify(parallel));
    await waitFor(() => readFileSync(sends, "utf8").includes("--terminal term_coordinator"));
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a legacy wait summary is not receipt and a re-routed wait gets a new notification instance", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("needs_routing"), path = join(dir, "runner-wait-notice.json");
  writeFileSync(path, JSON.stringify({ key: "code_review:worker_question", delivered: true, accepted: true,
    request_id: "old_request", instance_id: "old_instance", at_ms: Date.now() - 10 * 60_000 }));
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"requestId":"req_wait",', ''));
  const start = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  // Bound polling below the test timeout so a failed assertion still reaps the runner.
  const deadline = Date.now() + 25_000;
  const until = async (check: () => boolean) => {
    while (!check() && Date.now() < deadline) await Bun.sleep(20);
    expect(check()).toBe(true);
  };
  const route = (status: "awaiting_user" | "needs_routing") => {
    writeFileSync(`${question}.tmp`, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), status,
      route: status === "awaiting_user" ? "user" : undefined }));
    renameSync(`${question}.tmp`, question);
  };
  let child = start();
  try {
    await until(() => existsSync(join(dir, "runner-mode.json")));
    await Bun.sleep(1200);
    const migrated = readWaitNotice(dir, path), migratedRecord = listNotifications(dir).find(item => item.id === migrated.notification_id)!;
    expect(migrated.key).toBe("code_review:worker_question");
    expect(migratedRecord.status).toBe("pending");
    expect(migrated.instance_id).not.toBe("old_instance");
    expect(migrated.request_id).toBeUndefined();
    expect(readFileSync(sends, "utf8")).toContain("[workflow notification]");
    // Let the actual runner observe user ownership and retire the old notice.
    route("awaiting_user");
    await until(() => !existsSync(path) && JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason === "user_reply");
    expect(listNotifications(dir).find(item => item.id === migratedRecord.id)?.status).toBe("obsolete");
    child.kill(); await child.exited;
    route("needs_routing");
    child = start();
    await until(() => existsSync(path) && !!readWaitNotice(dir, path).notification_id && !readWaitNotice(dir, path).attempting);
    const notice = readWaitNotice(dir, path);
    const rerouted = listNotifications(dir).find(item => item.id === notice.notification_id)!;
    expect(notice.key).toBe("code_review:worker_question");
    expect(notice.status).toBe("pending");
    expect(notice.instance_id).not.toBe(migrated.instance_id);
    expect(notice.request_id).toBeUndefined();
    expect(rerouted.status).toBe("pending");
    expect(JSON.parse(readFileSync(question, "utf8")).status).toBe("needs_routing");
    const prompts = readFileSync(sends, "utf8").split("\n").filter(Boolean);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("--retry-request");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
}, 30_000);

test.each([[false, true], [true, true], [false, false], [true, false]])("a finished worker's question waits for its actual owner (parallel=%s, routed=%s)", async (parallel, routed) => {
  const { dir, fake, sends, question } = waitingWorkerFixture(routed ? "awaiting_user" : "needs_routing");
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"status":"dispatched"', '"status":"completed"'));
  if (parallel) {
    expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
    const plan = join(dir, "plan.md");
    writeFileSync(plan, '```workflow-work-packages\n' + JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
      { id: "TASK-01", description: "first", depends_on: [], owned_paths: ["one.ts"], validation: ["check"] },
      { id: "TASK-02", description: "second", depends_on: [], owned_paths: ["two.ts"], validation: ["check"] },
    ] }) + '\n```\n');
    const planSha = createHash("sha256").update(readFileSync(plan)).digest("hex");
    writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "implement", repo_path: dir,
      artifacts: { plan: { path: plan, sha256: planSha } } }));
    const pending = JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8"));
    rmSync(join(dir, "runner-pending.json"));
    writeFileSync(question, JSON.stringify({ ...JSON.parse(readFileSync(question, "utf8")), stage: "implement" }));
    writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: planSha, baseline_dirty: {}, packages: {
      "TASK-01": { ...pending, id: "TASK-01" }, "TASK-02": { id: "TASK-02", phase: "completed" },
    } }));
  }
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")) || child.exitCode !== null);
    expect(child.exitCode, child.exitCode === null ? "runner alive" : await new Response(child.stderr).text()).toBeNull();
    expect(JSON.parse(readFileSync(question, "utf8")).status).toBe("orphaned");
    expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason).toBe(routed ? "user_reply" : parallel ? "package_wait" : "answer_hold");
    if (routed) expect(readFileSync(sends, "utf8")).toBe("");
    else {
      // The mode is written before the send starts, and the notice once before the send and again with its receipt.
      await waitFor(() => existsSync(join(dir, "runner-wait-notice.json")) && JSON.parse(readFileSync(join(dir, "runner-wait-notice.json"), "utf8")).attempting === false);
      expect(readFileSync(sends, "utf8")).toContain("--terminal term_coordinator");
    }
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each(["dispatched", "completed"])("a park request under coordinator hold preserves an unaccepted %s Task", async status => {
  const { dir, fake } = fixture();
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"tasks":[]', `"tasks":[{"id":"task_docs","run_id":"run_test","status":"${status}"}]`));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "inspect the handoff" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "clarify", task: "task_docs", terminal: "term_docs",
    phase: "dispatched", accepted: false, sent_at: new Date().toISOString() }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    put(join(dir, "runner-park.json"), JSON.stringify({ status: "requested", reason: "stop safely" }));
    if (status === "completed") {
      expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "runner-park.json"), "utf8")).status).toBe("parked");
    } else {
      await Bun.sleep(1200);
      expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason).toBe("coordinator_hold");
    }
    expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).accepted).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("clarify");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a long wait on the coordinator asks Orca far less often, and a request written into the Run directory ends the rest at once", async () => {
  const { dir, fake } = fixture(), calls = join(dir, "orca-calls.log");
  writeFileSync(calls, "");
  writeFileSync(fake, readFileSync(fake, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\necho "$1 $2" >> '${calls}'\n`));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "the coordinator is deciding" }));
  const count = () => readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_WAIT_SLOW_AFTER_SECONDS: "0", ORCA_WORKFLOW_WAIT_REST_SECONDS: "60" } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-wait-notice.json")));
    await Bun.sleep(1000);
    const resting = count();
    await Bun.sleep(2000);
    // At the Run's own pace (20 ms in tests) these two seconds would hold dozens of rounds.
    expect(count()).toBe(resting);
    expect(child.exitCode).toBeNull();
    // A new directory under the Run directory ends the rest: a round follows.
    mkdirSync(join(dir, "skip", "authorizations"), { recursive: true });
    await waitFor(() => count() > resting);
    const afterFirst = count();
    await Bun.sleep(1500);
    // So does a file written two directories down, where skip authorizations lie.
    put(join(dir, "skip", "authorizations", "one.json"), "{}");
    await waitFor(() => count() > afterFirst);
    writeFileSync(join(dir, ".runner-park.tmp"), JSON.stringify({ status: "requested", reason: "stop safely" }));
    renameSync(join(dir, ".runner-park.tmp"), join(dir, "runner-park.json"));
    const exit = await Promise.race([child.exited, Bun.sleep(30000).then(() => -1)]);
    expect(exit, exit === 1 ? await new Response(child.stderr).text() : "runner exit").toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "runner-park.json"), "utf8")).status).toBe("parked");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a resting runner leaves one Orca process waiting for a message, and a message ends the rest at once", async () => {
  const { dir, fake } = fixture(), outside = mkdtempSync(join(tmpdir(), "workflow-orca-wait-")), calls = join(outside, "calls.log"), speak = join(outside, "speak"), waiter = join(outside, "waiter.pid");
  writeFileSync(calls, "");
  // This Orca can wait: asked to, it answers only once a message is there.
  writeFileSync(fake, readFileSync(fake, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in *"--wait --timeout-ms"*) echo $$ > '${waiter}'; while [ ! -e '${speak}' ]; do sleep 0.05; done; rm -f '${speak}'; echo '{"ok":true,"result":{"messages":[],"count":0}}'; exit 0;; esac\n`));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "the coordinator is deciding" }));
  const asked = () => readFileSync(calls, "utf8").split("\n").filter(Boolean), waits = () => asked().filter(line => line.includes("--wait --timeout-ms")).length;
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_WAIT_SLOW_AFTER_SECONDS: "0", ORCA_WORKFLOW_WAIT_REST_SECONDS: "60" } });
  try {
    await waitFor(() => waits() === 1);
    expect(asked().find(line => line.includes("--wait --timeout-ms"))).toContain("orchestration check --terminal term_coordinator --run run_test --peek --wait");
    // It waits for what workers send, not for any unread message: the coordinator's own notes to the Run stay unread for good.
    expect(asked().find(line => line.includes("--wait --timeout-ms"))).toContain("--types worker_done,heartbeat,question,escalation");
    await Bun.sleep(1000);
    const resting = asked().length;
    await Bun.sleep(2500);
    expect(asked().length).toBe(resting);              // nothing is asked while that one process waits
    writeFileSync(speak, "");                          // a message arrives; nothing in the Run directory changes
    await waitFor(() => asked().length > resting);     // a round follows at once
    await waitFor(() => waits() >= 2);                // and the next rest waits again
    const waiting = Number(readFileSync(waiter, "utf8"));
    put(join(dir, "runner-park.json"), JSON.stringify({ status: "requested", reason: "stop safely" }));
    expect(await Promise.race([child.exited, Bun.sleep(30000).then(() => -1)])).toBe(0);
    // The waiting process does not outlive the runner.
    await waitFor(() => { try { process.kill(waiting, 0); return false; } catch { return true; } });
  } finally { if (child.exitCode === null) child.kill(); await child.exited; writeFileSync(speak, ""); }
}, 60_000);

test("resuming a Run whose requested pause never took effect needs the request kept or knowingly dropped", () => {
  const { dir, fake } = fixture(), park = join(dir, "runner-park.json");
  const runner = (...args: string[]) => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), ...args, "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  // Asked while a runner was at work; that runner is gone and the request is still only a request.
  writeFileSync(park, JSON.stringify({ status: "requested", reason: "stop before the release", at: "2026-10-11T00:00:00.000Z" }));
  const refused = runner("resume");
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr.toString()).toContain("a pause was requested for this Run at 2026-10-11T00:00:00.000Z (stop before the release) and has not taken effect");
  expect(refused.stderr.toString()).toContain("--drop-park-request");
  expect(JSON.parse(readFileSync(park, "utf8")).status).toBe("requested");
  // Keeping it: with no runner at work, park takes effect at once; an ordinary resume then continues as before.
  expect(runner("park", "--reason", "stop before the release").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(park, "utf8")).status).toBe("parked");
  // Dropping it: the Run goes on, and the log says the request was dropped.
  writeFileSync(park, JSON.stringify({ status: "requested", reason: "stop before the release" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
  const dropped = runner("resume", "--drop-park-request");
  expect(dropped.exitCode, dropped.stderr.toString()).toBe(0);
  expect(dropped.stdout.toString()).toContain('"event":"park_request_dropped"');
  expect(existsSync(park)).toBe(false);
});

test("a busy worker that answered its queued nudge is not nudged again before a full interval has passed", async () => {
  const { dir, fake } = fixture(), longAgo = Date.now() - 3 * 3600_000, queuedAt = Date.now() - 60_000;
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "the coordinator is deciding" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "clarify", task: "task_busy", terminal: "term_worker", phase: "dispatched", accepted: false,
    dispatch_receipt: join(dir, "receipt.json"), sent_at: new Date(longAgo).toISOString() }));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ dispatch: "ctx_busy" }));
  // The nudge reached a worker in the middle of its work (queued, not yet read); the worker has since answered it.
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_busy: { since: longAgo, nudges: 0, nudged_at: longAgo + 1200_000, queued_nudge: { request_id: "req_busy", at: queuedAt } } }));
  writeFileSync(join(dir, "nudge-replies.json"), JSON.stringify([{ from: "term_worker", dispatch: "ctx_busy", at: new Date().toISOString() }]));
  const startedAt = Date.now();
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => !JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_busy.queued_nudge);
    const seen = JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_busy;
    // Hearing from the worker counts as the latest contact: the time the next nudge is measured from is now, not the nudge before the queued one.
    expect(seen.nudges).toBe(0);
    // Later than both earlier times on record (the nudge before, and the queued one a minute ago), whatever the machine's pace.
    expect(seen.nudged_at).toBeGreaterThanOrEqual(startedAt);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
}, 90_000);

test("an unreadable worktree keeps a resident Run paused across poll intervals", async () => {
  const { dir, fake } = fixture(), project = join(dir, "project");
  mkdirSync(project);
  const configPath = join(dir, "runner.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, worktree: project }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "wait for worktree check" }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_WORKTREE_CHECK_SECONDS: "10" } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    rmSync(project, { recursive: true }); symlinkSync(project, project);
    for (let i = 0; i < 600 && JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason !== "worktree_unavailable"; i++) await Bun.sleep(100);
    expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason).toBe("worktree_unavailable");
    await Bun.sleep(2500);
    expect(child.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason).toBe("worktree_unavailable");
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("two missing worktree checks park the Run without a stopped-run alert", async () => {
  const { dir, fake } = fixture(), project = join(dir, "project");
  mkdirSync(project);
  const configPath = join(dir, "runner.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, worktree: project }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "wait for worktree check" }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_WORKTREE_CHECK_SECONDS: "1" } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    rmSync(project, { recursive: true });
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "runner-park.json"), "utf8"))).toMatchObject({ status: "parked", trigger: "worktree_missing" });
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
    const watchRoot = mkdtempSync(join(tmpdir(), "workflow-parked-watch-"));
    symlinkSync(dir, join(watchRoot, "run-test"));
    expect(mailWatchOnce(watchRoot, Date.now(), "unused").some(event => event.status === "runner_stopped" || event.status === "runner_alert_failed")).toBe(false);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a different directory at the same worktree path cannot resume or advance the Run", async () => {
  const { dir, fake } = fixture(), project = join(dir, "project");
  mkdirSync(project);
  const { dev, ino } = statSync(project);
  const configPath = join(dir, "runner.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, worktree: project, worktree_identity: { dev, ino } }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "wait for worktree check" }));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const child = Bun.spawn([process.execPath, runner, "resume", "--run-dir", dir], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_WORKTREE_CHECK_SECONDS: "1" },
  });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    renameSync(project, join(dir, "original-project"));
    mkdirSync(project);
    await waitFor(() => JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason === "worktree_replaced");
    expect(child.exitCode).toBeNull();
    expect(existsSync(join(dir, "runner-park.json"))).toBe(false);
    const park = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "park", "--run-dir", dir,
      "--reason", "verify a remounted project"], { env: { ...process.env, ORCA_ADE_BIN: fake } });
    expect(park.exitCode, park.stderr.toString()).toBe(0);
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
  const resumed = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(resumed.exitCode).toBe(1);
  expect(resumed.stderr.toString()).toContain("worktree is replaced");
  writeFileSync(fake, readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal show') echo '{"ok":true,"result":{"terminal":{"worktreePath":"${project}"}}}' ;;
  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"term_coordinator"}}}' ;;
  *) exit 99`));
  const confirmed = Bun.spawn([process.execPath, runner, "resume", "--run-dir", dir,
    "--confirm-worktree-identity", "--reason", "verified original project after remount"],
  { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "worktree-identity-rebindings.json")));
    await waitFor(() => JSON.parse(readFileSync(configPath, "utf8")).worktree_identity?.ino === statSync(project).ino);
    expect(JSON.parse(readFileSync(configPath, "utf8")).worktree_identity).toMatchObject({
      dev: statSync(project).dev, ino: statSync(project).ino });
    expect(confirmed.exitCode).toBeNull();
  } finally { if (confirmed.exitCode === null) confirmed.kill(); await confirmed.exited; }
});

test("a second skip decision does not inherit the first decision's applied effect", async () => {
  const { dir, fake } = fixture();
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.skip_intents = [{ proposal_id: "same_proposal", decision_id: "first_decision",
    stages: ["e2e_verify", "docs_update"], remaining: ["docs_update"], gap: "first skip" }];
  writeFileSync(statePath, JSON.stringify(state));
  submitCoordinatorDecision(dir, { decision_id: "second_decision", source_ids: [],
    expected_state_version: workflowStateVersion(dir), action: "skip", reason: "repeat proposal",
    skip_proposal: "same_proposal", skip_stages: ["code_review"], affected_tasks: [], verification_scope: ["code_review"],
    user_source: { text: "再次授权", channel: "conversation", source_id: "second", at: new Date().toISOString() } });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => pendingCoordinatorDecisions(dir).length === 0);
    expect(child.exitCode).toBeNull();
    const decisionPath = join(dir, "coordinator-decisions", `${createHash("sha256").update("second_decision").digest("hex")}.json`);
    expect(JSON.parse(readFileSync(decisionPath, "utf8")).status).toBe("rejected");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each([
  ["completed", "run_test", false], ["failed", "run_test", false], ["blocked", "run_test", false],
  ["dispatched", "run_test", true], ["completed", "other_run", true], ["unknown", "run_test", true],
])("a held worker with status %s in %s has queued-alert relevance %s", async (status, run, relevant) => {
  const { dir, fake } = fixture();
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"tasks":[]', JSON.stringify({ tasks: [{ id: "task_docs", run_id: run, status }] }).slice(1, -1)));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "inspect the writer" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "clarify", task: "task_docs", terminal: "term_docs",
    phase: "dispatched", accepted: false, dispatch_receipt: join(dir, "receipt.json") }));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ run: "run_test", task: "task_docs", terminal: "term_docs", dispatch: "ctx_docs" }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_docs: {
    queued_nudge: { request_id: "req_docs", at: Date.now() - 5000 } } }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(workerMessageQueued(dir, "task_docs", "req_docs", false)).toBe(relevant);
    expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).accepted).toBe(false);
    expect(existsSync(join(dir, "coordinator-hold.json"))).toBe(true);
    expect(child.exitCode).toBeNull();
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
});

test.each([
  ["completed", "run_test", true, "task_docs"], ["dispatched", "run_test", false, "task_docs"],
  ["completed", "other_run", false, "task_docs"], ["completed", "run_test", false, "task_other"],
])("public rework of a held writer with status %s in %s applies: %s for %s", async (status, run, applies, target) => {
  const { dir, fake } = fixture();
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  rmSync(join(dir, "workflow-state.json"));
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "correct the document"]).exitCode).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  state.stage = "docs_update";
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(state));
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"tasks":[]', JSON.stringify({ tasks: [{ id: "task_docs", run_id: run, status }] }).slice(1, -1)));
  const handoff = join(dir, "docs-handoff.json");
  writeFileSync(handoff, JSON.stringify({ stage: "docs_update", outcome: "done", artifacts: {} }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "inspect the writer" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "docs_update", task: "task_docs", terminal: "term_docs",
    handoff, phase: "dispatched", accepted: false, dispatch_receipt: join(dir, "receipt.json") }));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ run: "run_test", task: "task_docs", terminal: "term_docs", dispatch: "ctx_docs" }));
  const decision = { decision_id: "redo-docs", source_ids: [], user_source: { text: "correct the missing explanation", channel: "conversation" as const,
    source_id: "redo-docs", at: new Date().toISOString() }, expected_state_version: workflowStateVersion(dir), action: "rework" as const,
    reason: "missing explanation", affected_tasks: [String(target)], verification_scope: ["docs"] };
  submitCoordinatorDecision(dir, decision);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    if (target !== "task_docs") {
      await waitFor(() => pendingCoordinatorDecisions(dir).length === 0);
      const path = join(dir, "coordinator-decisions", `${createHash("sha256").update("redo-docs").digest("hex")}.json`);
      expect(JSON.parse(readFileSync(path, "utf8")).status).toBe("rejected");
      expect(existsSync(handoff)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).accepted).toBe(false);
      expect(existsSync(join(dir, "coordinator-hold.json"))).toBe(true);
      return;
    }
    if (!applies) {
      await waitFor(() => existsSync(join(dir, "runner-mode.json")));
      await Bun.sleep(1100);
      expect(pendingCoordinatorDecisions(dir)).toHaveLength(1);
      expect(existsSync(handoff)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).accepted).toBe(false);
      expect(existsSync(join(dir, "coordinator-hold.json"))).toBe(true);
      expect(child.exitCode).toBeNull();
      return;
    }
    await waitFor(() => pendingCoordinatorDecisions(dir).length === 0);
    expect(existsSync(handoff)).toBe(false);
    expect(readdirSync(join(dir, "handoffs")).filter(name => name.startsWith("sent-back-"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8"))).toMatchObject({ accepted: true, sent_back: "task_docs" });
    expect(existsSync(join(dir, "coordinator-hold.json"))).toBe(true);
    expect(submitCoordinatorDecision(dir, decision).status).toBe("applied");
    expect(readdirSync(join(dir, "handoffs")).filter(name => name.startsWith("sent-back-"))).toHaveLength(1);
    expect(child.exitCode).toBeNull();
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 3000 && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}

test("background resume confirms an independent receiver and refuses duplicate startup", async () => {
  const { dir, fake } = fixture();
  const original = readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal show') echo '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}' ;;
  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"term_coordinator"}}}' ;;
  *) exit 99`);
  writeFileSync(fake, original);
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const launch = () => Bun.spawnSync([process.execPath, runner, "resume", "--background", "--run-dir", basename(dir)],
    { cwd: dirname(dir), env: { ...process.env, ORCA_ADE_BIN: fake } });
  let pid: number | undefined;
  try {
    const first = launch();
    expect(first.exitCode, first.stderr.toString()).toBe(0);
    const receipt = JSON.parse(first.stdout.toString().trim());
    pid = receipt.pid;
    expect(receipt).toMatchObject({ event: "background_started", coordinator: "term_coordinator", orca_run: "run_test" });
    expect(pid).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(dir, "runner.lock", "owner.json"), "utf8")).pid).toBe(pid);
    const second = launch();
    expect(second.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(join(dir, "runner.lock", "owner.json"), "utf8")).pid).toBe(pid);
    expect(JSON.parse(readFileSync(join(dir, "runner-process.json"), "utf8")).status).toBe("running");
    process.kill(pid!, "SIGTERM");
    await waitFor(() => !existsSync(join(dir, "runner.lock")));
    await waitFor(() => JSON.parse(readFileSync(join(dir, "runner-process.json"), "utf8")).status === "exited");
    expect(JSON.parse(readFileSync(join(dir, "runner-process.json"), "utf8"))).toMatchObject({ signal: "SIGTERM", exit_code: 143 });
  } finally { if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} } }
});

test("background startup reports identity failure without leaving a receiver alive", () => {
  const { dir, fake } = fixture();
  writeFileSync(fake, readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal show') echo '{"ok":true,"result":{"terminal":{"worktreePath":"${dir}"}}}' ;;
  'orchestration run-show') echo '{"ok":true,"result":{"run":{"coordinator_handle":"other_coordinator"}}}' ;;
  *) exit 99`));
  const child = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--background", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString()).toContain("other_coordinator");
  expect(existsSync(join(dir, "runner.lock"))).toBe(false);
});

test("worker recovery clears a queued alert before the runner enters a decision wait", async () => {
  const { dir, fake } = fixture();
  const at = Date.now() - 10_000;
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ task: "task_recovery", terminal: "term_worker",
    stage: "clarify", phase: "dispatched", accepted: false, dispatch_receipt: join(dir, "receipt.json") }));
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ dispatch: "ctx_recovery" }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_recovery: { since: at, nudges: 0,
    queued_nudge: { request_id: "queued-before-question", at } } }));
  writeFileSync(join(dir, "nudge-replies.json"), JSON.stringify([{ from: "term_worker", dispatch: "ctx_recovery", at: new Date().toISOString() }]));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_recovery.queued_nudge).toBeUndefined();
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM");
    const code = await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)]);
    expect(code, code === -1 ? "runner still alive" : await new Response(child.stderr).text()).toBe(143);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("clarification keeps the runner and Run lock alive until a terminal state", async () => {
  const { dir, fake } = fixture();
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")));
    expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8"))).toMatchObject({ mode: "awaiting_decision", stage: "clarify" });
    expect(existsSync(join(dir, "runner.lock"))).toBe(true);
    await Bun.sleep(1200);
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
    expect((await new Response(child.stdout).text()).match(/"event":"question_pending"/g)).toHaveLength(1);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("terminal input acceptance alone does not count as coordinator notification", async () => {
  const { dir, fake } = fixture();
  const inbox = join(dir, "inbox"); mkdirSync(inbox);
  writeFileSync(join(inbox, `${createHash("sha256").update("msg_late").digest("hex")}.json`), JSON.stringify({
    id: "msg_late", run_id: "run_test", type: "escalation", raw: { id: "msg_late", type: "escalation" }, received_at: new Date().toISOString(),
  }));
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"req_notice"}}}}' ;;
  *) exit 99 ;;
esac\n`);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => listNotifications(dir).some(x => x.key === "inbox:msg_late" && x.attempts.length > 0 && x.attempts.at(-1)?.state !== "attempting"));
    const notice = listNotifications(dir).find(x => x.key === "inbox:msg_late")!;
    expect(notice.status).toBe("pending");
    expect(notice.attempts.at(-1)).toMatchObject({ state: "accepted", request_id: "req_notice" });
    await waitFor(() => existsSync(join(dir, "runner-inbox-notice.json")));
    expect(JSON.parse(readFileSync(join(dir, "runner-inbox-notice.json"), "utf8"))).toMatchObject({
      ids: ["msg_late"], transport_started: false, status: "pending_feedback",
    });
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a coordinator terminal send failure escalates an unconfirmed inbox notice while the runner stays alive", async () => {
  const { dir, fake } = fixture();
  const config = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ ...config, mail_to: "owner@example.test" }));
  const inbox = join(dir, "inbox"); mkdirSync(inbox);
  writeFileSync(join(inbox, `${createHash("sha256").update("msg_late").digest("hex")}.json`), JSON.stringify({
    id: "msg_late", run_id: "run_test", type: "escalation", raw: { id: "msg_late", type: "escalation" }, received_at: new Date().toISOString(),
  }));
  writeFileSync(join(dir, "runner-inbox-notice.json"), JSON.stringify({ ids: ["msg_late"], at_ms: Date.now() - 6 * 60_000,
    delivered: false, request_id: "req_notice", accepted: true }));
  const prior = ensureNotification(dir, { run: "run_test", key: "inbox:msg_late", kind: "inbox", body: "legacy inbox notice",
    coordinator: "term_coordinator", source: { message_id: "msg_late" } });
  const priorPath = join(dir, "notifications", `${prior.id}.json`), priorRecord = JSON.parse(readFileSync(priorPath, "utf8"));
  priorRecord.attempts.push({ id: "old_attempt", text: "old pure wake", terminal: "term_coordinator", at_ms: Date.now() - 6 * 60_000,
    request_id: "req_notice", state: "accepted" });
  priorRecord.next_attempt_ms = 0;
  writeFileSync(priorPath, JSON.stringify(priorRecord));
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') exit 99 ;;
  *) exit 99 ;;
esac\n`);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "mail")) && readdirSync(join(dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json")));
    expect(child.exitCode).toBeNull();
    const name = readdirSync(join(dir, "mail")).find(name => name.startsWith("alert-") && name.endsWith(".json"))!;
    expect(JSON.parse(readFileSync(join(dir, "mail", name), "utf8"))).toMatchObject({ coordinator_notice: "notification",
      notice_identity: prior.id, coordinator_notice_id: prior.instance_id });
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("inbox messages get independent durable notices and turn_started does not count as receipt", async () => {
  const { dir, fake } = fixture(), sends = join(dir, "notice-sends.log");
  const inbox = join(dir, "inbox"); mkdirSync(inbox);
  for (const [id, body] of [["msg_one", "first private body"], ["msg_two", "second private body"]]) {
    writeFileSync(join(inbox, `${createHash("sha256").update(id).digest("hex")}.json`), JSON.stringify({ id, run_id: "run_test",
      type: "escalation", raw: { id, body }, received_at: new Date().toISOString() }));
  }
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') printf '%s\\n' "$*" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"wake-1","stages":["input_accepted","turn_started"]}}}}' ;;
  *) exit 99 ;;
esac\n`);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => {
      const current = listNotifications(dir).filter(item => item.key.startsWith("inbox:"));
      return current.length === 2 && current.every(item => item.attempts.length > 0 && item.attempts.at(-1)?.state !== "attempting");
    });
    expect(child.exitCode).toBeNull();
    const notices = listNotifications(dir).filter(item => item.key.startsWith("inbox:"));
    expect(notices.map(item => item.key).sort()).toEqual(["inbox:msg_one", "inbox:msg_two"]);
    expect(notices.every(item => item.status === "pending")).toBe(true);
    expect(notices.every(item => !JSON.stringify(item).includes("private body"))).toBe(true);
    expect(notices.every(item => item.attempts.length === 1 && item.attempts[0].state === "turn_started")).toBe(true);
    expect(readFileSync(sends, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    await waitFor(() => existsSync(join(dir, "runner-inbox-notice.json")) &&
      JSON.parse(readFileSync(join(dir, "runner-inbox-notice.json"), "utf8")).transport_started === true);
    expect(existsSync(join(dir, "runner-inbox-notice.json"))).toBe(true); // legacy evidence remains readable
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("claiming an inbox item records notification receipt without inventing a transport attempt", async () => {
  const { dir, fake } = fixture(), inbox = join(dir, "inbox"); mkdirSync(inbox);
  const id = "msg_claimed", inboxPath = join(inbox, `${createHash("sha256").update(id).digest("hex")}.json`);
  writeFileSync(inboxPath, JSON.stringify({ id, run_id: "run_test", type: "escalation", raw: { id }, received_at: new Date().toISOString() }));
  const record = ensureNotification(dir, { run: "run_test", key: `inbox:${id}`, kind: "inbox", body: "claimed fixture", coordinator: "term_coordinator",
    source: { message_id: id } });
  claimInboxEntry(dir, id);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => listNotifications(dir).find(item => item.id === record.id)?.status === "received");
    const received = listNotifications(dir).find(item => item.id === record.id)!;
    expect(received.attempts).toHaveLength(0);
    expect(received.received_by).toBe("term_coordinator");
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("notification-ack CLI checks the bound Run, instance and coordinator", () => {
  const { dir } = fixture(), runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const record = ensureNotification(dir, { run: "run_test", key: "wait:test:episode", kind: "wait", body: "fixture", coordinator: "term_coordinator" });
  const ack = (instance = record.instance_id, coordinator = "term_coordinator") => Bun.spawnSync([process.execPath, runner, "notification-ack", "--run-dir", dir, "--id", record.id,
    "--instance", instance, "--coordinator", coordinator]);
  const wrong = ack("wrong-instance");
  expect(wrong.exitCode).toBe(1);
  expect(listNotifications(dir).find(item => item.id === record.id)?.status).toBe("pending");
  expect(ack(record.instance_id, "wrong-coordinator").exitCode).toBe(1);
  expect(listNotifications(dir).find(item => item.id === record.id)?.status).toBe("pending");
  expect(ack().exitCode).toBe(0);
  expect(ack().exitCode).toBe(0);
  expect(listNotifications(dir).find(item => item.id === record.id)?.status).toBe("received");
});

test("a waiting-stage notice also escalates after repeated coordinator send failures", async () => {
  const { dir, fake } = fixture();
  const config = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ ...config, mail_to: "owner@example.test" }));
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') exit 99 ;;
  *) exit 99 ;;
esac\n`);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    const noticePath = join(dir, "runner-wait-notice.json");
    await waitFor(() => existsSync(noticePath) && !!readWaitNotice(dir, noticePath).notification_id);
    const notice = readWaitNotice(dir, noticePath), notificationPath = join(dir, "notifications", `${notice.notification_id}.json`);
    const notification = JSON.parse(readFileSync(notificationPath, "utf8"));
    notification.attempts[0].at_ms = Date.now() - 6 * 60_000; notification.next_attempt_ms = 0;
    put(notificationPath, JSON.stringify(notification));
    put(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
    await waitFor(() => existsSync(join(dir, "mail")) && readdirSync(join(dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json")));
    expect(child.exitCode).toBeNull();
    const name = readdirSync(join(dir, "mail")).find(name => name.startsWith("alert-") && name.endsWith(".json"))!;
    expect(JSON.parse(readFileSync(join(dir, "mail", name), "utf8"))).toMatchObject({ coordinator_notice: "notification",
      notice_identity: notice.notification_id, coordinator_notice_id: notice.instance_id });
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

// The runner reads these while the test writes them: a partly written file must never be seen.
const put = (path: string, text: string) => { writeFileSync(`${path}.tmp`, text); renameSync(`${path}.tmp`, path); };
function readWaitNotice(dir: string, path = join(dir, "runner-wait-notice.json")) {
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  const record = legacy.notification_id ? listNotifications(dir).find(item => item.id === legacy.notification_id) : undefined;
  const latest = record?.attempts.at(-1);
  return { ...legacy, status: record?.status, transport_started: latest?.state === "turn_started", delivered: latest?.state === "turn_started",
    attempting: latest?.state === "attempting", request_id: latest?.request_id };
}

test("a wait stays pending after turn_started and explicit receipt stops further wake attempts", async () => {
  const { dir, fake } = fixture(), sends = join(dir, "wait-sends.log");
  writeFileSync(sends, "");
  writeFileSync(fake, readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal send') printf '%s\\n' "$@" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"req_wait","stages":["input_accepted","turn_started"]}}}}' ;;\n  *) exit 99`));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "the coordinator is deciding" }));
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  const child = Bun.spawn([process.execPath, runner, "resume", "--run-dir", dir],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    const legacyPath = join(dir, "runner-wait-notice.json");
    await waitFor(() => existsSync(legacyPath) && !!readWaitNotice(dir, legacyPath).notification_id && readWaitNotice(dir, legacyPath).transport_started);
    const notice = readWaitNotice(dir, legacyPath), record = listNotifications(dir).find(item => item.id === notice.notification_id)!;
    expect(record.status).toBe("pending");
    expect(readFileSync(sends, "utf8")).toContain("Read pending durable matters");
    let ack = Bun.spawnSync([process.execPath, runner, "notification-ack", "--run-dir", dir, "--id", record.id,
      "--instance", record.instance_id, "--coordinator", "term_coordinator"]);
    for (let i = 0; ack.exitCode !== 0 && i < 10; i++) {
      await Bun.sleep(20);
      ack = Bun.spawnSync([process.execPath, runner, "notification-ack", "--run-dir", dir, "--id", record.id,
        "--instance", record.instance_id, "--coordinator", "term_coordinator"]);
    }
    expect(ack.exitCode, ack.stderr.toString()).toBe(0);
    await waitFor(() => listNotifications(dir).find(item => item.id === record.id)?.status === "received");
    const sent = readFileSync(sends, "utf8");
    await Bun.sleep(250);
    expect(readFileSync(sends, "utf8")).toBe(sent);
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(60000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("damaged wait summaries and mode recover the active wait episode from its notification record", async () => {
  const { dir, fake } = fixture();
  const noticePath = join(dir, "runner-wait-notice.json"), modePath = join(dir, "runner-mode.json");
  writeFileSync(fake, readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"restore_wait","stages":["input_accepted","turn_started"]}}}}' ;;\n  *) exit 99`));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "hold while state is restored" }));
  writeFileSync(noticePath, "{damaged summary");
  writeFileSync(modePath, "{damaged mode");
  const original = ensureNotification(dir, { run: "run_test", key: "wait:clarify:coordinator_hold:episode-1", kind: "wait",
    body: "existing wait matter", coordinator: "term_coordinator", source: { stage: "clarify", reason: "coordinator_hold" } });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => listNotifications(dir).find(item => item.id === original.id)?.attempts.some(attempt => attempt.state === "turn_started"));
    const matching = listNotifications(dir).filter(item => item.kind === "wait" && (item.source as any)?.stage === "clarify" &&
      (item.source as any)?.reason === "coordinator_hold");
    expect(matching).toHaveLength(1);
    expect(matching[0]).toMatchObject({ id: original.id, instance_id: original.instance_id, status: "pending" });
    expect(JSON.parse(readFileSync(modePath, "utf8"))).toMatchObject({ mode: "awaiting_decision", wait_id: "episode-1" });
    expect(readFileSync(noticePath, "utf8")).toBe("{damaged summary");
    expect(readFileSync(modePath + ".fault.json", "utf8")).toContain('"status": "fault"');
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("the runner settles the messages it asked for or already acted on, and heartbeats never call the coordinator", async () => {
  const { dir, fake } = fixture(), inbox = join(dir, "inbox"); mkdirSync(inbox);
  // The runner reads the inbox while the test adds to it: write then rename, so it never sees half an entry.
  const put = (id: string, type: string, extra: Record<string, unknown> = {}, raw: Record<string, unknown> = {}) => {
    const path = join(inbox, `${createHash("sha256").update(id).digest("hex")}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify({ id, run_id: "run_test", type, raw: { id, type, ...raw }, received_at: new Date().toISOString(), ...extra }));
    renameSync(`${path}.tmp`, path);
  };
  const entry = (id: string) => JSON.parse(readFileSync(join(inbox, `${createHash("sha256").update(id).digest("hex")}.json`), "utf8"));
  put("msg_nudge", "heartbeat", {}, { from_handle: "term_w", payload: JSON.stringify({ taskId: "task_now", dispatchId: "ctx_now", phase: "nudge-reply: still testing" }) });
  put("msg_alive", "heartbeat", {}, { subject: "alive", payload: JSON.stringify({ phase: "implementing: the parser" }) });
  // A heartbeat that says something in its body is still a progress report: filed by the runner, not told.
  put("msg_beat_with_words", "heartbeat", {}, { subject: "alive", body: "the device is gone, I cannot go on", payload: JSON.stringify({ phase: "waiting" }) });
  put("msg_done_accepted", "worker_done", { task_id: "task_old" });
  put("msg_done_fresh", "worker_done", { task_id: "task_now" });
  // A second report from an accepted Task, long after it was accepted: the worker did something more, so it is the coordinator's.
  put("msg_done_long_after", "worker_done", { task_id: "task_older", received_at: new Date(Date.now() - 30 * 60_000).toISOString() });
  writeFileSync(join(dir, "accepted-tasks.json"), JSON.stringify([{ task: "task_old", at: new Date().toISOString() }, { task: "task_older", at: new Date(Date.now() - 3 * 3600_000).toISOString() }]));
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"req_1","stages":["input_accepted","turn_started"]}}}}' ;;
  *) exit 99 ;;
esac\n`);
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "the coordinator is deciding" }));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  const notice = join(dir, "runner-inbox-notice.json");
  try {
    await waitFor(() => !!entry("msg_nudge").resolved_at && !!entry("msg_done_accepted").resolved_at);
    expect(entry("msg_nudge")).toMatchObject({ resolution_id: "runner:nudge-reply", settled_by_runner: "nudge-reply" });
    expect(entry("msg_done_accepted")).toMatchObject({ resolution_id: "runner:accepted-task", settled_by_runner: "accepted-task" });
    // Left for the coordinator: the done reports not settled by the runner. Progress reports are filed.
    await waitFor(() => !!entry("msg_alive").resolved_at && !!entry("msg_beat_with_words").resolved_at);
    expect(entry("msg_alive")).toMatchObject({ resolution_id: "runner:heartbeat", settled_by_runner: "heartbeat" });
    expect(entry("msg_beat_with_words")).toMatchObject({ resolution_id: "runner:heartbeat", settled_by_runner: "heartbeat" });
    expect(entry("msg_done_fresh").claimed_at).toBeUndefined();
    expect(entry("msg_done_long_after").claimed_at).toBeUndefined();
    await waitFor(() => existsSync(notice));
    expect(JSON.parse(readFileSync(notice, "utf8")).ids).toEqual(["msg_done_long_after"]);
    // What the runner filed is still the coordinator's to decide on.
    submitCoordinatorDecision(dir, { decision_id: "decision_on_filed", source_ids: ["msg_done_accepted"], expected_state_version: workflowStateVersion(dir), action: "archive", reason: "read it after all", verification_scope: ["none"], affected_tasks: [] } as any);
    // After that decision the report is still known as the one the runner filed for its Task: another report from
    // the same Task, even one arriving soon after, is the coordinator's.
    await waitFor(() => entry("msg_done_accepted").resolution_id === "decision_on_filed" || true);
    put("msg_done_accepted_again", "worker_done", { task_id: "task_old" });
    await Bun.sleep(600);
    expect(entry("msg_done_accepted").settled_by_runner).toBe("accepted-task");
    expect(entry("msg_done_accepted_again").resolved_at).toBeUndefined();
    // A status message (also Orca's default type, so it may carry anything) calls the coordinator.
    put("msg_status", "status", {}, { body: "the device is gone, I cannot go on" });
    // Each source keeps its own feedback state while the run-wide wake is shared.
    await waitFor(() => listNotifications(dir).some(item => item.key === "inbox:msg_status"));
    await waitFor(() => existsSync(notice) && JSON.parse(readFileSync(notice, "utf8")).ids.includes("msg_status"));
    expect(JSON.parse(readFileSync(notice, "utf8")).ids).toEqual(["msg_done_long_after", "msg_status"]);
    expect(listNotifications(dir).filter(item => ["inbox:msg_done_long_after", "inbox:msg_status"].includes(item.key)))
      .toHaveLength(2);
    // A done report still unsettled after its moment is told too.
    put("msg_done_fresh", "worker_done", { task_id: "task_now", received_at: new Date(Date.now() - 10 * 60_000).toISOString() });
    await waitFor(() => listNotifications(dir).some(item => item.key === "inbox:msg_done_fresh"));
    writeFileSync(join(dir, ".workflow-state.tmp"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    renameSync(join(dir, ".workflow-state.tmp"), join(dir, "workflow-state.json"));
    expect(await Promise.race([child.exited, Bun.sleep(60000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
}, 90_000);

test("a wait reached late in the round (a review at its round limit) slows down like any other, and is told once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-resident-limit-")), calls = join(mkdtempSync(join(tmpdir(), "workflow-resident-limit-calls-")), "calls.log");
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "request"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "code_review"; state.repo_path = dir;
  state.history = Array.from({ length: 20 }, () => ({ from: "code_review", outcome: "high_severity", to: "review_fix" }));
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1, question_router_enabled: true, resident: true }));
  const fake = join(dir, "fake-orca");
  writeFileSync(calls, "");
  writeFileSync(fake, `#!/bin/sh\necho "$1 $2" >> '${calls}'\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"req_1","stages":["input_accepted","turn_started"]}}}}' ;;
  *) exit 99 ;;
esac\n`);
  chmodSync(fake, 0o755);
  const asked = () => readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, HOME: dir, ORCA_WORKFLOW_ORCA_WAIT: "0", ORCA_WORKFLOW_WAIT_SLOW_AFTER_SECONDS: "1", ORCA_WORKFLOW_WAIT_REST_SECONDS: "60" } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-wait-notice.json")));
    await Bun.sleep(2500);                           // past the moment after which rounds come far apart
    const resting = asked().length;
    await Bun.sleep(2000);
    expect(asked().length).toBe(resting);            // at the Run's own pace these two seconds would hold dozens of rounds
    expect(asked().filter(line => line === "terminal send").length).toBe(1);
    expect(child.exitCode).toBeNull();
    put(join(dir, "runner-park.json"), JSON.stringify({ status: "requested", reason: "stop safely" }));
    expect(await Promise.race([child.exited, Bun.sleep(30000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
}, 60_000);

for (const held of [false, true]) for (const delivered of [false, true]) {
  test(`archiving during ${held ? "coordinator hold" : "worker question"} preserves the ${delivered ? "confirmed" : "queued"} wait notice`, async () => {
    const { dir, fake, sends } = waitingWorkerFixture("needs_routing");
    const rounds = join(dir, "rounds.log"), path = join(dir, "runner-wait-notice.json");
    writeFileSync(rounds, "");
    let script = readFileSync(fake, "utf8").replace("'orchestration task-list')", `'orchestration task-list') echo round >> '${rounds}';`);
    if (delivered) script = script.replace('"input_accepted"', '"input_accepted","turn_started"');
    writeFileSync(fake, script);
    if (held) writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "keep waiting" }));
    const prompts = () => readFileSync(sends, "utf8").split("\n").filter(Boolean);
    const countRounds = () => readFileSync(rounds, "utf8").split("\n").filter(Boolean).length;
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
    try {
      await waitFor(() => existsSync(path) && !readWaitNotice(dir, path).attempting);
      const first = readWaitNotice(dir, path);
      expect(first.delivered).toBe(delivered);
      expect(prompts()).toHaveLength(1);
      const decision = submitCoordinatorDecision(dir, {
        decision_id: "archive-without-ending-wait", source_ids: [],
        user_source: { text: "确认状态，保持等待", channel: "conversation", source_id: "archive", at: new Date().toISOString() },
        expected_state_version: workflowStateVersion(dir), action: "archive", reason: "record acknowledgement only",
        affected_tasks: [], verification_scope: ["wait unchanged"],
      });
      await waitFor(() => submitCoordinatorDecision(dir, decision).status === "applied");
      const after = countRounds();
      await waitFor(() => countRounds() >= after + 3);
      expect(child.exitCode).toBeNull();
      expect(prompts()).toHaveLength(1);
      const afterNotice = readWaitNotice(dir, path);
      expect(afterNotice).toMatchObject({ key: first.key, notification_id: first.notification_id,
        instance_id: first.instance_id, status: first.status, transport_started: first.transport_started });
      expect(listNotifications(dir).find(item => item.id === first.notification_id)?.status).toBe("pending");
      expect(JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8"))).toMatchObject({
        mode: "awaiting_decision", reason: held ? "coordinator_hold" : "worker_question",
      });
    } finally { if (child.exitCode === null) child.kill(); await child.exited; }
  });
}

test("parallel work after release retires the old wait before another hold", async () => {
  const { dir, fake, sends, question } = waitingWorkerFixture("needs_routing");
  expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  rmSync(question);
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"input_accepted"', '"input_accepted","turn_started"'));
  const plan = join(dir, "plan.md"), notice = join(dir, "runner-wait-notice.json");
  writeFileSync(plan, '```workflow-work-packages\n' + JSON.stringify({ version: 1, integration_owner: "coordinator", tasks: [
    { id: "TASK-01", description: "first", depends_on: [], owned_paths: ["one.ts"], validation: ["check"] },
    { id: "TASK-02", description: "second", depends_on: [], owned_paths: ["two.ts"], validation: ["check"] },
  ] }) + '\n```\n');
  const planSha = createHash("sha256").update(readFileSync(plan)).digest("hex");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "implement", repo_path: dir,
    artifacts: { plan: { path: plan, sha256: planSha } } }));
  const pending = JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8"));
  rmSync(join(dir, "runner-pending.json"));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: planSha, baseline_dirty: {}, packages: {
    "TASK-01": { ...pending, id: "TASK-01", sent_at: new Date().toISOString() }, "TASK-02": { id: "TASK-02", phase: "completed" },
  } }));
  writeFileSync(join(dir, "worker-watch.json"), "{}");
  const decide = (id: string, action: "hold" | "release") => submitCoordinatorDecision(dir, {
    decision_id: id, source_ids: [], user_source: { text: action, channel: "conversation", source_id: id, at: new Date().toISOString() },
    expected_state_version: workflowStateVersion(dir), action, reason: action, affected_tasks: [], verification_scope: ["parallel work"],
  });
  decide("parallel-hold-first", "hold");
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_NOTIFICATION_RETRY_MS: "10" } });
  try {
    await waitFor(() => existsSync(notice) && readWaitNotice(dir, notice).delivered === true);
    const first = readWaitNotice(dir, notice);
    const release = decide("parallel-release", "release");
    await waitFor(() => submitCoordinatorDecision(dir, release).status === "applied");
    await waitFor(() => JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).mode === "running");
    await waitFor(() => !existsSync(notice));
    expect(child.exitCode).toBeNull();
    expect(existsSync(notice)).toBe(false);
    put(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
    decide("parallel-hold-second", "hold");
    await waitFor(() => existsSync(notice) && readWaitNotice(dir, notice).delivered === true);
    expect(readWaitNotice(dir, notice).instance_id).not.toBe(first.instance_id);
    expect(readFileSync(sends, "utf8").split("\n").filter(Boolean)).toHaveLength(3); // coordinator hold, package wait, second hold
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("merge polling after release retires the old wait before another hold", async () => {
  const { dir, fake } = fixture(), sends = join(dir, "sends.log"), polled = join(dir, "polled");
  writeFileSync(sends, "");
  writeFileSync(fake, readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal send') echo sent >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"merge_wait","stages":["turn_started"]}}}}' ;;\n  *) exit 99`));
  const pr = join(dir, "pr.json"), approval = join(dir, "approval.json"), notice = join(dir, "runner-wait-notice.json");
  const url = "https://github.com/example/repo/pull/1";
  writeFileSync(pr, JSON.stringify({ url, head_commit: "approved" }));
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  writeFileSync(approval, JSON.stringify({ run_id: "controller", decision: "workflow_merge_approved", channel: "conversation", source_text: "同意合入",
    subject: { pr: digest(pr), pr_url: url, head_commit: "approved" } }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "merge", artifacts: {
    pr: { path: pr, sha256: digest(pr) }, merge_approval: { path: approval, sha256: digest(approval) },
  } }));
  const bin = join(dir, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho polled >> '${polled}'\necho '{"url":"${url}","headRefOid":"approved","state":"OPEN","mergeStateStatus":"BLOCKED","statusCheckRollup":[{"status":"IN_PROGRESS"}]}'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const decide = (id: string, action: "hold" | "release") => submitCoordinatorDecision(dir, {
    decision_id: id, source_ids: [], user_source: { text: action, channel: "conversation", source_id: id, at: new Date().toISOString() },
    expected_state_version: workflowStateVersion(dir), action, reason: action, affected_tasks: [], verification_scope: ["merge polling"],
  });
  decide("merge-hold-first", "hold");
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, PATH: `${bin}:${process.env.PATH}`, ORCA_WORKFLOW_MERGE_POLL_MS: "10", ORCA_WORKFLOW_NOTIFICATION_RETRY_MS: "10" } });
  try {
    await waitFor(() => existsSync(notice) && readWaitNotice(dir, notice).delivered === true);
    const first = readWaitNotice(dir, notice);
    decide("merge-release", "release");
    await waitFor(() => existsSync(polled));
    await waitFor(() => !existsSync(notice));
    expect(child.exitCode).toBeNull();
    expect(existsSync(notice)).toBe(false);
    put(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
    decide("merge-hold-second", "hold");
    await waitFor(() => existsSync(notice) && readWaitNotice(dir, notice).delivered === true);
    expect(readWaitNotice(dir, notice).instance_id).not.toBe(first.instance_id);
    expect(readFileSync(sends, "utf8").split("\n").filter(Boolean)).toHaveLength(3);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each([false, true])("a wait that begins again at the same stage retires the old episode (received=%s)", async (received) => {
  const { dir, fake, sends } = waitingWorkerFixture("needs_routing");
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"input_accepted"', '"input_accepted","turn_started"'));
  const path = join(dir, "runner-wait-notice.json");
  const prompts = () => readFileSync(sends, "utf8").split("\n").filter(Boolean);
  const readNotice = () => {
    try { return readWaitNotice(dir, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const deadline = Date.now() + 25_000;
  const until = async (check: () => boolean) => {
    while (!check() && Date.now() < deadline) await Bun.sleep(20);
    expect(check()).toBe(true);
  };
  const decide = (id: string, action: "hold" | "release") => submitCoordinatorDecision(dir, {
    decision_id: id, source_ids: [], user_source: { text: action === "hold" ? "暂停流程" : "继续流程", channel: "conversation",
      source_id: id, at: new Date().toISOString() }, expected_state_version: workflowStateVersion(dir), action,
    reason: "the coordinator is deciding", affected_tasks: [], verification_scope: ["current stage"] });
  const start = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  decide("hold-first", "hold");
  let child = start();
  try {
    await until(() => existsSync(path) && readWaitNotice(dir, path).delivered === true);
    const first = readWaitNotice(dir, path), firstRecord = listNotifications(dir).find(item => item.id === first.notification_id)!;
    expect(first.key).toBe("code_review:coordinator_hold");
    expect(firstRecord.status).toBe("pending");
    expect(firstRecord.attempts.at(-1)?.state).toBe("turn_started");
    expect(prompts()).toHaveLength(1);
    if (received) {
      const ack = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "notification-ack", "--run-dir", dir,
        "--id", firstRecord.id, "--instance", firstRecord.instance_id, "--coordinator", "term_coordinator"]);
      expect(ack.exitCode, ack.stderr.toString()).toBe(0);
      expect(listNotifications(dir).find(item => item.id === firstRecord.id)?.status).toBe("received");
    }
    child.kill(); await child.exited;
    child = start();
    await Bun.sleep(1200);
    expect(child.exitCode).toBeNull();
    expect(prompts()).toHaveLength(1);
    expect(readWaitNotice(dir, path).instance_id).toBe(first.instance_id);
    // A public release is applied by the runner; it then observes the worker question.
    const release = decide("release-first", "release");
    await until(() => submitCoordinatorDecision(dir, release).status === "applied");
    await until(() => {
      const notice = readNotice();
      return !existsSync(join(dir, "coordinator-hold.json")) &&
        notice?.key === "code_review:worker_question";
    });
    expect(listNotifications(dir).some(item => item.key.startsWith("wait:code_review:worker_question:") && item.status === "pending")).toBe(true);
    expect(prompts()).toHaveLength(1); // the existing run-wide wake interval coalesces newly pending waits
    const hold = decide("hold-second", "hold");
    await until(() => submitCoordinatorDecision(dir, hold).status === "applied");
    await until(() => {
      const notice = readNotice();
      return notice?.key === first.key && notice.notification_id !== first.notification_id;
    });
    const second = readWaitNotice(dir, path), secondRecord = listNotifications(dir).find(item => item.id === second.notification_id)!;
    expect(second.instance_id).not.toBe(first.instance_id);
    expect(secondRecord.status).toBe("pending");
    const retired = listNotifications(dir).find(item => item.id === firstRecord.id)!;
    expect(retired.status).toBe("obsolete");
    expect(retired.received_by).toBe(received ? "term_coordinator" : undefined);
    if (received) {
      const duplicate = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "notification-ack", "--run-dir", dir,
        "--id", firstRecord.id, "--instance", firstRecord.instance_id, "--coordinator", "term_coordinator"]);
      expect(duplicate.exitCode, duplicate.stderr.toString()).toBe(0);
    }
    expect(prompts()).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("code_review");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
}, 30_000);

test("an explicitly received inbox matter is not repeated; a new matter gets its own durable record", async () => {
  const { dir, fake } = fixture(), inbox = join(dir, "inbox"); mkdirSync(inbox);
  const sends = join(mkdtempSync(join(tmpdir(), "workflow-resident-told-")), "sends.log");
  writeFileSync(sends, "");
  const put = (id: string) => {
    const path = join(inbox, `${createHash("sha256").update(id).digest("hex")}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify({ id, run_id: "run_test", type: "question", raw: { id, type: "question" }, received_at: new Date().toISOString() }));
    renameSync(`${path}.tmp`, path);
  };
  put("msg_waits_on_user");
  const received = ensureNotification(dir, { run: "run_test", key: "inbox:msg_waits_on_user", kind: "inbox", body: "old fixture",
    coordinator: "term_coordinator", source: { message_id: "msg_waits_on_user" } });
  claimInboxEntry(dir, "msg_waits_on_user");
  acknowledgeNotification(dir, { run: "run_test", id: received.id, instance_id: received.instance_id, coordinator: "term_coordinator" });
  // Legacy transport evidence does not override the explicit receipt record.
  writeFileSync(join(dir, "runner-inbox-notice.json"), JSON.stringify({ ids: ["msg_waits_on_user"], at_ms: Date.now() - 3600_000, delivered: true, accepted: true, request_id: "req_old" }));
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') echo "$*" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"req_new","stages":["input_accepted","turn_started"]}}}}' ;;
  *) exit 99 ;;
esac\n`);
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "the coordinator is deciding" }));
  const inboxNotices = () => readFileSync(sends, "utf8").split("\n").filter(line => line.includes("[workflow notification]")).length;
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "runner-wait-notice.json")));
    await Bun.sleep(1500);
    expect(listNotifications(dir).find(item => item.key === "inbox:msg_waits_on_user")?.status).toBe("received");
    const wakesBeforeNewMatter = inboxNotices();
    put("msg_another");
    await waitFor(() => listNotifications(dir).some(item => item.key === "inbox:msg_another"));
    await waitFor(() => existsSync(join(dir, "runner-inbox-notice.json")) &&
      JSON.parse(readFileSync(join(dir, "runner-inbox-notice.json"), "utf8")).ids.includes("msg_another"));
    expect(JSON.parse(readFileSync(join(dir, "runner-inbox-notice.json"), "utf8")).ids).toEqual(["msg_another"]);
    expect(listNotifications(dir).find(item => item.key === "inbox:msg_another")?.status).toBe("pending");
    expect(listNotifications(dir).find(item => item.key === "inbox:msg_waits_on_user")?.status).toBe("received");
    expect(inboxNotices()).toBe(wakesBeforeNewMatter); // the run-wide interval coalesces the wake, the ledger does not coalesce matters
    writeFileSync(join(dir, ".workflow-state.tmp"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    renameSync(join(dir, ".workflow-state.tmp"), join(dir, "workflow-state.json"));
    const exit = await Promise.race([child.exited, Bun.sleep(60000).then(() => -1)]);
    expect(exit, exit === 1 ? await new Response(child.stderr).text() : "runner exit").toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
}, 90_000);

test("an unknown inbox attempt without a request gets one bounded pure wake and scoped alert", async () => {
  const { dir, fake } = fixture();
  const config = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ ...config, mail_to: "owner@example.test" }));
  const inbox = join(dir, "inbox"); mkdirSync(inbox);
  writeFileSync(join(inbox, `${createHash("sha256").update("msg_late").digest("hex")}.json`), JSON.stringify({
    id: "msg_late", run_id: "run_test", type: "escalation", raw: { id: "msg_late", type: "escalation" }, received_at: new Date().toISOString(),
  }));
  writeFileSync(join(dir, "runner-inbox-notice.json"), JSON.stringify({ ids: ["msg_late"], at_ms: Date.now() - 6 * 60_000,
    delivered: false, accepted: true }));
  const prior = ensureNotification(dir, { run: "run_test", key: "inbox:msg_late", kind: "inbox", body: "legacy inbox item",
    coordinator: "term_coordinator", source: { message_id: "msg_late" } });
  const priorPath = join(dir, "notifications", `${prior.id}.json`), priorRecord = JSON.parse(readFileSync(priorPath, "utf8"));
  priorRecord.attempts.push({ id: "unknown-old", text: "old pure wake", terminal: "term_coordinator", at_ms: Date.now() - 6 * 60_000, state: "unknown" });
  priorRecord.next_attempt_ms = 0;
  writeFileSync(priorPath, JSON.stringify(priorRecord));
  writeFileSync(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
  const calls = join(dir, "calls");
  writeFileSync(fake, `#!/bin/sh\ncase "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[]}}' ;;
  'orchestration check') echo '{"ok":true,"result":{"messages":[]}}' ;;
  'terminal send') printf '%s\\n' "$*" >> '${calls}'; echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"]}}}}' ;;
  *) exit 99 ;;
esac\n`);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "mail")) && readdirSync(join(dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json")));
    expect(child.exitCode).toBeNull();
    const sent = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("[workflow notification]");
    expect(sent[0]).not.toContain("unclaimed message");
    const notification = listNotifications(dir).find(item => item.id === prior.id)!;
    expect(notification).toMatchObject({ status: "pending" });
    expect(notification.attempts.map(attempt => attempt.state)).toEqual(["unknown", "accepted"]);
    const alertName = readdirSync(join(dir, "mail")).find(name => name.startsWith("alert-") && name.endsWith(".json"))!;
    expect(JSON.parse(readFileSync(join(dir, "mail", alertName), "utf8"))).toMatchObject({ coordinator_notice: "notification",
      notice_identity: prior.id, coordinator_notice_id: prior.instance_id });
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a coordinator can hold and release a resident Run", async () => {
  const { dir, fake } = fixture();
  const decide = (id: string, action: "hold" | "release") => submitCoordinatorDecision(dir, {
    decision_id: id, source_ids: [], user_source: { text: action === "hold" ? "暂停流程" : "继续流程", channel: "conversation",
      source_id: id, at: new Date().toISOString() }, expected_state_version: workflowStateVersion(dir), action,
    reason: action, affected_tasks: [], verification_scope: ["current stage"] });
  decide("hold-1", "hold");
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => existsSync(join(dir, "coordinator-hold.json")));
    expect(existsSync(join(dir, "runner.lock"))).toBe(true);
    decide("release-1", "release");
    await waitFor(() => !existsSync(join(dir, "coordinator-hold.json")));
    put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request", stage: "cancelled", artifacts: {} }));
    expect(await Promise.race([child.exited, Bun.sleep(180000).then(() => -1)])).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("a scheduled hold survives restart and stops before the target stage dispatch", async () => {
  const { dir, fake } = fixture();
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", request: "request",
    stage: "create_pr", workflow_path: resolve(import.meta.dir, "../workflow.yaml"), artifacts: {} }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "initial", reason: "wait" }));
  const input = { decision_id: "hold-pr-entry", source_ids: [],
    user_source: { text: "创建 PR 前暂停", channel: "conversation", source_id: "user-hold-pr", at: new Date().toISOString() },
    expected_state_version: workflowStateVersion(dir), action: "hold_before" as const, target_stage: "create_pr",
    reason: "inspect before PR", affected_tasks: [], verification_scope: ["zero PR Tasks"] };
  expect(submitCoordinatorDecision(dir, input).status).toBe("pending");
  const run = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  let child = run();
  try {
    await waitFor(() => submitCoordinatorDecision(dir, input).status === "applied");
    expect(JSON.parse(readFileSync(join(dir, "coordinator-stage-hold.json"), "utf8"))).toMatchObject({
      decision_id: "hold-pr-entry", target_stage: "create_pr", status: "pending" });
    child.kill("SIGTERM"); await child.exited;
    child = run();
    submitCoordinatorDecision(dir, { ...input, decision_id: "release-initial", action: "release", target_stage: undefined,
      user_source: { ...input.user_source, source_id: "user-release", text: "继续到 PR 前" } });
    await waitFor(() => existsSync(join(dir, "coordinator-hold.json")) &&
      JSON.parse(readFileSync(join(dir, "coordinator-hold.json"), "utf8")).decision_id === "hold-pr-entry");
    await waitFor(() => JSON.parse(readFileSync(join(dir, "coordinator-stage-hold.json"), "utf8")).status === "activated");
    expect(JSON.parse(readFileSync(join(dir, "coordinator-stage-hold.json"), "utf8")).status).toBe("activated");
    expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("create_pr");
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
    expect(submitCoordinatorDecision(dir, input).status).toBe("applied");
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
});

test.each([
  ["__proto__", false], ["clarify", true],
])("a scheduled hold rejects invalid or already dispatched target %s", async (target, pending) => {
  const { dir, fake } = fixture();
  if (pending) writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({
    stage: "clarify", task: "task_busy", phase: "dispatched", accepted: false }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "initial", reason: "wait" }));
  const decision = submitCoordinatorDecision(dir, {
    decision_id: `bad-${target}`, source_ids: [],
    user_source: { text: "预约暂停", channel: "conversation", source_id: `user-${target}`, at: new Date().toISOString() },
    expected_state_version: workflowStateVersion(dir), action: "hold_before", target_stage: target,
    reason: "check stage", affected_tasks: [], verification_scope: ["no task dispatch"] });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    const path = join(dir, "coordinator-decisions", `${createHash("sha256").update(decision.decision_id).digest("hex")}.json`);
    await waitFor(() => JSON.parse(readFileSync(path, "utf8")).status === "rejected");
    expect(existsSync(join(dir, "coordinator-stage-hold.json"))).toBe(false);
    expect(existsSync(join(dir, "coordinator-hold.json"))).toBe(true);
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
});

test("release completes a stage hold interrupted between its two durable writes", async () => {
  const { dir, fake } = fixture();
  writeFileSync(join(dir, "coordinator-stage-hold.json"), JSON.stringify({
    decision_id: "hold-target", target_stage: "clarify", reason: "inspect", status: "pending" }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold-target", reason: "inspect" }));
  submitCoordinatorDecision(dir, { decision_id: "release-target", source_ids: [],
    user_source: { text: "继续", channel: "conversation", source_id: "user-release-target", at: new Date().toISOString() },
    expected_state_version: workflowStateVersion(dir), action: "release", reason: "continue after inspection",
    affected_tasks: [], verification_scope: ["stage hold settles once"] });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  try {
    await waitFor(() => !existsSync(join(dir, "coordinator-hold.json")) &&
      JSON.parse(readFileSync(join(dir, "coordinator-stage-hold.json"), "utf8")).status === "activated");
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
    expect(child.exitCode).toBeNull();
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
});

test("the standing watcher alerts the bound coordinator when a resident runner disappears", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-watch-"));
  const dir = join(root, "run-test"); mkdirSync(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_coordinator", question_router_enabled: true, resident: true }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "spec", artifacts: {} }));
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'\n`);
  chmodSync(fake, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try {
    expect(hasOutstandingMail(root)).toBe(true);
    const first = mailWatchOnce(root, 1_000_000, "unused");
    const pending = first.find(event => event.run === "run_test");
    expect(pending).toMatchObject({ run: "run_test", status: "notification_pending", reason: "runner lock is absent" });
    expect(listNotifications(dir).find(item => item.id === pending!.notification_id)).toMatchObject({ kind: "runner_stop", status: "pending" });
    const repeated = mailWatchOnce(root, 1_001_000, "unused");
    expect(repeated.find(event => event.run === "run_test")?.notification_id).toBe(pending!.notification_id);
    expect(readFileSync(calls, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("runner watch keeps a shell-accepted stop pending and retries its known request", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-watch-shell-"));
  const dir = join(root, "run-test"); mkdirSync(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_shell", question_router_enabled: true, resident: true }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "spec", artifacts: {} }));
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"req_notice"}}}}'\n`);
  chmodSync(fake, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try {
    const first = mailWatchOnce(root, 1_000_000, "unused").find(event => event.run === "run_test")!;
    expect(first.status).toBe("notification_pending");
    const notification = listNotifications(dir).find(item => item.id === first.notification_id)!;
    expect(notification.status).toBe("pending");
    expect(notification.attempts.at(-1)).toMatchObject({ state: "accepted", request_id: "req_notice" });
    expect(mailWatchOnce(root, 1_001_000, "unused").find(event => event.run === "run_test")?.notification_id).toBe(first.notification_id);
    expect(mailWatchOnce(root, 1_301_000, "unused").find(event => event.run === "run_test")?.status).toBe("notification_pending");
    const sends = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toContain("--retry-request req_notice");
    expect(listNotifications(dir).find(item => item.id === first.notification_id)?.status).toBe("pending");
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("runner watch retries a bounded pure wake without a request ID and records a fallback queue fault", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-watch-legacy-"));
  const dir = join(root, "run-test"); mkdirSync(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_shell", question_router_enabled: true, resident: true, mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "spec", artifacts: {} }));
  writeFileSync(join(dir, "runner-watch.json"), JSON.stringify({ stopped_since_ms: 600_000 }));
  const stop = ensureNotification(dir, { run: "run_test", key: "runner-stop:600000:no-lock", kind: "runner_stop",
    body: "runner stopped", coordinator: "term_shell", source: { stopped_since_ms: 600_000 } });
  const stopPath = join(dir, "notifications", `${stop.id}.json`), stopRecord = JSON.parse(readFileSync(stopPath, "utf8"));
  stopRecord.attempts.push({ id: "old", text: "old pure wake", terminal: "term_shell", at_ms: 400_000, state: "unknown" });
  stopRecord.next_attempt_ms = 0;
  writeFileSync(stopPath, JSON.stringify(stopRecord));
  writeFileSync(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
  writeFileSync(join(dir, "mail"), "blocks the first alert queue attempt");
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"]}}}}'\n`);
  chmodSync(fake, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try {
    const first = mailWatchOnce(root, 1_000_000, "unused");
    expect(first.some(event => event.run === "run_test" && event.status === "notification_pending" && event.notification_id === stop.id)).toBe(true);
    expect(first.some(event => event.run === "run-test" && event.status === "error" && String(event.error).includes("ENOTDIR"))).toBe(true);
    expect(listNotifications(dir).find(item => item.id === stop.id)).toMatchObject({ status: "pending", escalation: "failed" });
    expect(listNotifications(dir).find(item => item.id === stop.id)?.last_error).toContain("fallback queue failed");
    expect(existsSync(join(dir, "mail", "alert-123.json"))).toBe(false);
    rmSync(join(dir, "mail"));
    writeFileSync(join(dir, "notifications", "wake-state.json"), JSON.stringify({ next_at_ms: 0 }));
    const recovered = mailWatchOnce(root, 1_601_000, "unused");
    expect(recovered.some(event => event.run === "run_test" && event.status === "notification_pending" && event.notification_id === stop.id)).toBe(true);
    const attempts = listNotifications(dir).find(item => item.id === stop.id)!.attempts;
    expect(attempts).toHaveLength(3);
    expect(attempts.at(-1)).toMatchObject({ state: "accepted", terminal: "term_shell" });
    expect(attempts.at(-1)?.request_id).toBeUndefined();
    const sends = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    expect(sends).toHaveLength(2);
    expect(sends.every(line => line.includes("[workflow notification]"))).toBe(true);
    expect(readdirSync(join(dir, "mail")).some(name => name.startsWith("alert-") && name.endsWith(".json"))).toBe(true);
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("a stopped runner seen first as a gone process, then as an absent lock, is emailed to the user once", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-watch-once-"));
  const dir = join(root, "run-test"); mkdirSync(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_gone", question_router_enabled: true, resident: true, mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "spec", artifacts: {} }));
  mkdirSync(join(dir, "runner.lock"));
  writeFileSync(join(dir, "runner.lock", "owner.json"), JSON.stringify({ pid: 2 ** 22 + 1, host: hostname(), token: "t", started_at: "t" }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\necho '{"ok":false,"error":{"code":"terminal_not_found"}}'\nexit 1\n`);
  chmodSync(fake, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try {
    const first = mailWatchOnce(root, 1_000_000, "unused").find(event => event.run === "run_test");
    expect(first).toMatchObject({ status: "notification_pending", reason: `runner process ${2 ** 22 + 1} is gone` });
    expect(listNotifications(dir).find(item => item.id === first!.notification_id)?.status).toBe("pending");
    rmSync(join(dir, "runner.lock"), { recursive: true });
    const retry = mailWatchOnce(root, 1_301_000, "unused").find(event => event.run === "run_test");
    expect(retry).toMatchObject({ status: "notification_pending", reason: "runner lock is absent" });
    const alerts = () => readdirSync(join(dir, "mail")).filter(name => name.startsWith("alert-") && name.endsWith(".json"));
    expect(alerts()).toHaveLength(1);
    // Resumed, seen running, then stopped again: a new stop, its own email.
    mkdirSync(join(dir, "runner.lock"));
    writeFileSync(join(dir, "runner.lock", "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), token: "t2", started_at: "t" }));
    mailWatchOnce(root, 1_602_000, "unused");
    rmSync(join(dir, "runner.lock"), { recursive: true });
    mailWatchOnce(root, 1_903_000, "unused");
    expect(alerts()).toHaveLength(1);
    mailWatchOnce(root, 2_204_000, "unused");
    expect(alerts()).toHaveLength(2);
    // Seen with no lock, then a lock whose process is gone: a runner ran and died in between, another stop.
    mkdirSync(join(dir, "runner.lock"));
    writeFileSync(join(dir, "runner.lock", "owner.json"), JSON.stringify({ pid: 2 ** 22 + 3, host: hostname(), token: "t3", started_at: "t" }));
    mailWatchOnce(root, 2_505_000, "unused");
    expect(alerts()).toHaveLength(2);
    mailWatchOnce(root, 2_806_000, "unused");
    expect(alerts()).toHaveLength(3);
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("a new stop tells the coordinator afresh, not as a retry of the last stop's notice", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-watch-fresh-"));
  const dir = join(root, "run-test"); mkdirSync(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_busy", question_router_enabled: true, resident: true }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "spec", artifacts: {} }));
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted"],"requestId":"req_1"}}}}'\n`);
  chmodSync(fake, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try {
    mailWatchOnce(root, 1_000_000, "unused");
    mkdirSync(join(dir, "runner.lock"));
    writeFileSync(join(dir, "runner.lock", "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), token: "t", started_at: "t" }));
    mailWatchOnce(root, 1_301_000, "unused");
    rmSync(join(dir, "runner.lock"), { recursive: true });
    mailWatchOnce(root, 1_602_000, "unused");
    const sends = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    expect(sends).toHaveLength(2); // recovery retires the first stop before retrying, then the second stop is fresh
    expect(sends[1]).not.toContain("--retry-request");
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("a legacy question-router Run without resident field remains supervised", () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-runner-watch-nonresident-"));
  const dir = join(root, "run-test"); mkdirSync(dir);
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_c", question_router_enabled: true }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "spec", artifacts: {} }));
  expect(hasOutstandingMail(root)).toBe(true);
});

test("a crash after a back decision still archives the old handoff and settles the decision", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-back-recovery-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "复测邮件场景"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "docs_update";
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c",
    worktree: dir, poll_seconds: 1, question_router_enabled: false }));
  const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "docs_update", outcome: "done", artifacts: {} }));
  const waiting = { stage: "docs_update", handoff, task: "task_docs", terminal: "term_docs", phase: "dispatched",
    dispatch_receipt: join(dir, "receipt.json"), sent_at: "2026-10-07T00:00:00.000Z" };
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify(waiting));
  const decisionId = "back-after-crash";
  submitCoordinatorDecision(dir, { decision_id: decisionId, source_ids: [], user_source: { text: "复测邮件场景",
    channel: "conversation", source_id: "turn-back", at: new Date().toISOString() }, expected_state_version: workflowStateVersion(dir),
    action: "back", reason: "复测邮件", target_stage: "e2e_verify", affected_tasks: [], verification_scope: ["补交稿后继续"] });
  const intent = join(dir, "back-intents", `${createHash("sha256").update(decisionId).digest("hex")}.json`);
  mkdirSync(join(dir, "back-intents"));
  writeFileSync(intent, JSON.stringify({ decision_id: decisionId, waiting, reports: [], reason: "复测邮件", target: "e2e_verify", completed: false }));
  expect(Bun.spawnSync([process.execPath, ctl, "back", "--run-dir", dir, "--to", "e2e_verify", "--reason", "复测邮件",
    "--decision-id", decisionId]).exitCode).toBe(0);
  const fake = join(dir, "fake-orca"); writeFileSync(fake, "#!/bin/sh\nexit 99\n"); chmodSync(fake, 0o755);
  Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(JSON.parse(readFileSync(intent, "utf8")).completed).toBe(true);
  expect(existsSync(handoff)).toBe(false);
  expect(Object.values(JSON.parse(readFileSync(join(dir, "authors.json"), "utf8"))).some((author: any) => author.task === "task_docs")).toBe(true);
  expect(pendingCoordinatorDecisions(dir)).toHaveLength(0);
});

test("a settled hand-in under hold lets an earlier back decision apply before stage acceptance", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-back-settled-hold-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "复测邮件场景"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "docs_update"; writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c",
    worktree: dir, poll_seconds: 1, question_router_enabled: false }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold", reason: "inspect" }));
  const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "docs_update", outcome: "done", artifacts: {} }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "docs_update", handoff, task: "task_docs",
    terminal: "term_docs", phase: "dispatched", sent_at: "2026-10-07T00:00:00.000Z" }));
  submitCoordinatorDecision(dir, { decision_id: "back-settled-hold", source_ids: [], user_source: { text: "复测邮件场景",
    channel: "conversation", source_id: "turn-back-settled", at: new Date().toISOString() }, expected_state_version: workflowStateVersion(dir),
    action: "back", reason: "复测邮件", target_stage: "e2e_verify", affected_tasks: [], verification_scope: ["补交稿后继续"] });
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, '#!/bin/sh\necho \'{"ok":true,"result":{"tasks":[{"id":"task_docs","run_id":"run_test","status":"completed"}]}}\'\n'); chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("e2e_verify");
  expect(pendingCoordinatorDecisions(dir)).toHaveLength(0);
  expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).set_aside).toBe("task_docs");
});

test("a back decision stays pending when post-move cleanup fails and recovers on resume", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-back-cleanup-retry-"));
  const ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--request", "复测邮件场景"]).exitCode).toBe(0);
  const statePath = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.stage = "docs_update"; writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c",
    worktree: dir, poll_seconds: 1, question_router_enabled: false }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold", reason: "inspect" }));
  const report = join(dir, "report.md"); writeFileSync(report, "prior findings\n");
  const handoff = join(dir, "handoff.json"); writeFileSync(handoff, JSON.stringify({ stage: "docs_update", outcome: "done", artifacts: { related_docs: report } }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "docs_update", handoff, task: "task_docs",
    terminal: "term_docs", phase: "dispatched", sent_at: "2026-10-07T00:00:00.000Z" }));
  submitCoordinatorDecision(dir, { decision_id: "back-cleanup-retry", source_ids: [], user_source: { text: "复测邮件场景",
    channel: "conversation", source_id: "turn-back-cleanup", at: new Date().toISOString() }, expected_state_version: workflowStateVersion(dir),
    action: "back", reason: "复测邮件", target_stage: "e2e_verify", affected_tasks: [], verification_scope: ["补交稿后继续"] });
  writeFileSync(join(dir, "carried-reviews.json"), "broken JSON");
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, '#!/bin/sh\necho \'{"ok":true,"result":{"tasks":[{"id":"task_docs","run_id":"run_test","status":"completed"}]}}\'\n'); chmodSync(fake, 0o755);
  const resume = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake } });
  resume();
  expect(JSON.parse(readFileSync(statePath, "utf8")).stage).toBe("e2e_verify");
  expect(pendingCoordinatorDecisions(dir).map(item => item.decision_id)).toEqual(["back-cleanup-retry"]);
  writeFileSync(join(dir, "carried-reviews.json"), "[]");
  resume();
  expect(pendingCoordinatorDecisions(dir)).toHaveLength(0);
  expect(existsSync(handoff)).toBe(false);
});

test("archived supplemental results leave one pending continuation notification through resident wait and restart", async () => {
  const { dir, fake, sends } = waitingWorkerFixture("needs_routing");
  const source = { id: "msg_extra_done", run_id: "run_test", task_id: "extra", dispatch_id: "ctx_extra", type: "worker_done", raw: {},
    received_at: new Date(Date.now() - 60000).toISOString(), claimed_at: new Date().toISOString(), resolved_at: new Date().toISOString(), resolution_id: "archive-extra" };
  mkdirSync(join(dir, "inbox"));
  put(join(dir, "inbox", createHash("sha256").update(source.id).digest("hex") + ".json"), JSON.stringify(source));
  const original = readFileSync(fake, "utf8");
  writeFileSync(fake, original.replace('{"id":"task_waiting","run_id":"run_test","status":"dispatched"}',
    '{"id":"task_waiting","run_id":"run_test","status":"completed","dispatch_id":"ctx_waiting"},{"id":"extra","run_id":"run_test","status":"completed","dispatch_id":"ctx_extra"}')
    .replace('"stages":["input_accepted"]', '"stages":["turn_started"]'));
  const env = { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_CONTINUATION_GRACE_SECONDS: "0.01", ORCA_WORKFLOW_ORCA_WAIT: "0", ORCA_WORKFLOW_WAIT_REST_SECONDS: "0.05" };
  const continuation = () => listNotifications(dir).find(item => item.kind === "continuation" && item.body.includes("msg_extra_done"));
  const start = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env, stdout: "ignore", stderr: "pipe" });
  let child = start();
  try {
    for (let n = 0; n < 150 && !continuation(); n++) await Bun.sleep(20);
    const first = continuation();
    expect(first).toMatchObject({ status: "pending", kind: "continuation" });
    expect(first!.body).toContain("msg_extra_done");
    expect(first!.attempts).toEqual([]); // the existing Run wake coalesces this newly saved matter until the next window
    expect(readFileSync(sends, "utf8")).toContain("[workflow notification]");
    expect(readFileSync(sends, "utf8")).not.toContain("[workflow continuation anomaly]");
    child.kill(); await child.exited;
    child = start();
    await Bun.sleep(300);
    expect(continuation()?.id).toBe(first!.id);
    expect(continuation()?.status).toBe("pending");
    expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("code_review");
    expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).task).toBe("task_waiting");
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test.each([true, false])("resident runner delivers stale rejection once and requires explicit handling (question routing=%s)", async (enabled) => {
  const { dir, fake } = fixture(), sends = join(dir, "rejection-sends.log");
  writeFileSync(sends, "");
  const configPath = join(dir, "runner.json");
  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), question_router_enabled: enabled }));
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "inspect rejection delivery" }));
  const input = { decision_id: "delayed-stale", source_ids: [], coordinator_observation: "observed original gate",
    expected_state_version: workflowStateVersion(dir), action: "continue_original" as const, reason: "continue",
    affected_tasks: [], verification_scope: ["no dispatch"] };
  submitCoordinatorDecision(dir, input);
  submitCoordinatorDecision(dir, { ...input, decision_id: "delayed-stale-2" });
  put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "clarify", artifacts: {}, updated_at: "changed" }));
  writeFileSync(fake, readFileSync(fake, "utf8").replace("  *) exit 99", `  'terminal send') printf '%s\\n' "$*" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"reject-receipt","stages":["turn_started"]}}}}' ;;
  *) exit 99`));
  const env = { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_ORCA_WAIT: "0", ORCA_WORKFLOW_WAIT_REST_SECONDS: "0.05" };
  const start = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { env, stdout: "ignore", stderr: "pipe" });
  const { listInbox } = await import("../scripts/workflow-inbox");
  let child = start();
  try {
    await waitFor(() => listNotifications(dir).filter(x => x.key.startsWith("inbox:")).length === 2);
    await waitFor(() => readFileSync(sends, "utf8").includes("Read pending durable matters"));
    const notice = listInbox(dir).find(x => x.type === "coordinator_decision_rejected")!;
    expect(notice.claimed_at).toBeUndefined(); expect(notice.resolved_at).toBeUndefined();
    expect(readFileSync(sends, "utf8")).toContain("Read pending durable matters");
    expect(readFileSync(sends, "utf8")).not.toContain("Rejection:");
    child.kill(); await child.exited;
    rmSync(join(dir, "runner-mode.json"), { force: true });
    child = start();
    await waitFor(() => existsSync(join(dir, "runner-mode.json")) &&
      JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason === "coordinator_hold");
    expect(readFileSync(sends, "utf8").split("\n").filter(x => x.includes("Rejection:"))).toHaveLength(0);
    expect(listInbox(dir).filter(x => x.type === "coordinator_decision_rejected")).toHaveLength(2);
    expect(existsSync(join(dir, "runner-pending.json"))).toBe(false);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("an idle nudge reply wakes the coordinator without redispatch or automatic settlement", async () => {
  const { dir, fake } = fixture(), sends = join(dir, "idle-sends.log");
  writeFileSync(sends, "");
  const sentAt = new Date(Date.now() - 10_000).toISOString();
  put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "code_review", artifacts: {}, history: [] }));
  put(join(dir, "runner-pending.json"), JSON.stringify({ stage: "code_review", task: "task_idle", terminal: "term_worker", phase: "dispatched",
    sent_at: sentAt, handoff: join(dir, "handoff.json"), dispatch_receipt: join(dir, "idle-receipt.json") }));
  put(join(dir, "idle-receipt.json"), JSON.stringify({ run: "run_test", task: "task_idle", dispatch: "ctx_idle", terminal: "term_worker", turn_started: true }));
  put(join(dir, "worker-watch.json"), JSON.stringify({ task_idle: { since: Date.now() - 10_000, nudged_at: Date.now() - 5000, nudges: 1 } }));
  const { persistMessage, listInbox } = await import("../scripts/workflow-inbox");
  persistMessage(dir, "run_test", { id: "msg_idle", type: "heartbeat", run_id: "run_test", from_handle: "term_worker",
    created_at: new Date().toISOString(), payload: { taskId: "task_idle", dispatchId: "ctx_idle",
      phase: 'nudge-reply: {"active_work":[],"handoff":"not_submitted","note":"background batch ended; no work now"}' } });
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"tasks":[]', '"tasks":[{"id":"task_idle","run_id":"run_test","status":"dispatched","dispatch_id":"ctx_idle","assignee_handle":"term_worker"}]')
    .replace("  *) exit 99", `  'terminal show') echo '{"ok":true,"result":{"terminal":{"connected":true}}}' ;;
  'terminal send') printf '%s\\n' "$*" >> '${sends}'; echo '{"ok":true,"result":{"send":{"prompt":{"requestId":"idle-notice","stages":["turn_started"]}}}}' ;;
  *) exit 99`));
  const start = () => Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  let child = start();
  try {
    for (let i = 0; i < 100 && !listInbox(dir).some(x => x.type === "worker_idle"); i++) await Bun.sleep(20);
    const idle = listInbox(dir).filter(x => x.type === "worker_idle");
    expect(idle).toHaveLength(1);
    const idleNotice = () => listNotifications(dir).find(item => item.key === `inbox:${idle[0].id}`);
    await waitFor(() => idleNotice()?.attempts.at(-1)?.state === "turn_started");
    expect(idleNotice()?.status).toBe("pending");
    await waitFor(() => existsSync(join(dir, "runner-inbox-notice.json")) &&
      JSON.parse(readFileSync(join(dir, "runner-inbox-notice.json"), "utf8")).transport_started === true);
    expect(JSON.parse(readFileSync(join(dir, "runner-inbox-notice.json"), "utf8")).transport_started).toBe(true);
    expect(readFileSync(sends, "utf8")).toContain("term_coordinator");
    expect(idle[0].claimed_at).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8")).task).toBe("task_idle");
    child.kill(); await child.exited;
    const resumedAt = Date.now();
    const watch = JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8"));
    delete watch.task_idle.terminal_checked_at;
    put(join(dir, "worker-watch.json"), JSON.stringify(watch));
    child = start();
    await waitFor(() => JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_idle.terminal_checked_at >= resumedAt);
    await Bun.sleep(100);
    expect(readFileSync(sends, "utf8").split("\n").filter(x => x.includes("[workflow notification]"))).toHaveLength(1);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("ask-user can bind only current workers and recording an answer clears their wait", async () => {
  const { dir, fake } = fixture();
  put(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "e2e_verify", artifacts: {} }));
  put(join(dir, "runner-pending.json"), JSON.stringify({ stage: "e2e_verify", phase: "dispatched", task: "task_wait", terminal: "term_worker", sent_at: new Date().toISOString(), dispatch_receipt: join(dir, "wait-receipt.json") }));
  put(join(dir, "wait-receipt.json"), JSON.stringify({ run: "run_test", task: "task_wait", dispatch: "ctx_wait", terminal: "term_worker" }));
  writeFileSync(fake, readFileSync(fake, "utf8").replace('"tasks":[]', '"tasks":[{"id":"task_wait","run_id":"run_test","status":"dispatched","dispatch_id":"ctx_wait","assignee_handle":"term_worker"}]').replace("  *) exit 99", `  'orchestration send') echo '{"ok":true,"result":{"message":{"id":"msg_wait"}}}' ;;
  *) exit 99`));
  const ask = (...args: string[]) => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "ask-user", "--run-dir", dir, ...args], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  const call = ask("--text", "是否接受这项差异？", "--wait-task", "task_wait");
  expect(call.exitCode, call.stderr.toString()).toBe(0);
  const response = JSON.parse(call.stdout.toString());
  const q = JSON.parse(readFileSync(join(dir, "coordinator-questions", `${response.id}.json`), "utf8"));
  expect(q.waiting_workers).toEqual([{ task: "task_wait", dispatch: "ctx_wait", terminal: "term_worker" }]);
  const { workerUserWaitState } = await import("../scripts/workflow-worker-progress");
  expect(workerUserWaitState(dir, "task_wait", "ctx_wait").waiting).toBe(true);
  expect(response.worker_notifications).toMatchObject([{ task: "task_wait", enqueued: true, message_id: "msg_wait" }]);
  expect(response.worker_notifications[0].request_id).toBeTruthy();
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake }, stdout: "ignore", stderr: "pipe" });
  try {
    await waitFor(() => existsSync(join(dir, "runner-mode.json")) && JSON.parse(readFileSync(join(dir, "runner-mode.json"), "utf8")).reason === "user_reply");
    expect(JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_wait.waiting_for_answer).toBe(true);
    const answeredAt = Date.now();
    writeFileSync(fake, readFileSync(fake,"utf8").replace('"status":"dispatched"','"status":"unknown"'));
    expect(ask("--answered", response.id, "--text", "继续按原方案").exitCode).toBe(0);
    const savedAnswer=JSON.parse(readFileSync(join(dir,"coordinator-questions",`${response.id}.json`),"utf8"));
    expect(savedAnswer).toMatchObject({status:"replying",answer_text:"继续按原方案"});
    expect(savedAnswer.answer_notifications[0].enqueued).toBe(false);
    expect(listInbox(dir).some(x=>x.type==="worker_user_wait_delivery")).toBe(true);
    writeFileSync(fake, readFileSync(fake,"utf8").replace('"status":"unknown"','"status":"dispatched"'));
    expect(ask("--answered", response.id, "--text", "继续按原方案").exitCode).toBe(0);
    expect(workerUserWaitState(dir, "task_wait", "ctx_wait").waiting).toBe(false);
    await waitFor(() => JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_wait.nudged_at >= answeredAt);
    expect(JSON.parse(readFileSync(join(dir, "worker-watch.json"), "utf8")).task_wait.nudges).toBe(0);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
  expect(ask("--text", "另一问题", "--wait-task", "other_task").exitCode).toBe(1);
  expect(ask("--wait-task", "task_wait").exitCode).toBe(1);
  expect(ask("--answered", response.id, "--wait-task", "task_wait").exitCode).toBe(1);
  expect(ask("--answered", response.id).exitCode).toBe(0); // Idempotent even after settlement.
  expect(ask("--retry-wait", response.id).exitCode).toBe(1);
  writeFileSync(fake, readFileSync(fake,"utf8").replace('"status":"dispatched"','"status":"completed"'));
  const settled = ask("--text","新的问题","--wait-task","task_wait");
  expect(settled.exitCode).toBe(1); expect(settled.stderr.toString()).toContain("not an active native Task");
});

test("a user-waiting package does not block an independent ready package", async () => {
  const { dir, fake } = fixture();
  expect(Bun.spawnSync(["git","init","-q",dir]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git","-C",dir,"-c","user.name=T","-c","user.email=t@example.test","commit","--allow-empty","-qm","base"]).exitCode).toBe(0);
  const plan = join(dir,"plan.md"), taskFile=join(dir,"ready-task.txt");
  writeFileSync(plan,'```workflow-work-packages\n'+JSON.stringify({version:1,integration_owner:"coordinator",tasks:[
    {id:"TASK-01",description:"waits for user",depends_on:[],owned_paths:["one.ts"],validation:["check"]},
    {id:"TASK-02",description:"finished",depends_on:[],owned_paths:["two.ts"],validation:["check"]},
    {id:"TASK-03",description:"independent ready",depends_on:["TASK-02"],owned_paths:["three.ts"],validation:["check"]},
  ]})+'\n```\n');
  const planSha=createHash("sha256").update(readFileSync(plan)).digest("hex");
  put(join(dir,"workflow-state.json"),JSON.stringify({run_id:"controller",request:"parallel",stage:"implement",repo_path:dir,artifacts:{plan:{path:plan,sha256:planSha}}}));
  const receipt=join(dir,"first-receipt.json");
  put(receipt,JSON.stringify({run:"run_test",task:"task_first",dispatch:"ctx_first",terminal:"term_first"}));
  put(join(dir,"parallel-implementation.json"),JSON.stringify({plan_sha256:planSha,baseline_dirty:{},packages:{
    "TASK-01":{id:"TASK-01",phase:"dispatched",task:"task_first",terminal:"term_first",sent_at:new Date().toISOString(),dispatch_receipt:receipt,handoff:join(dir,"first.json")},
    "TASK-02":{id:"TASK-02",phase:"completed"},
    "TASK-03":{id:"TASK-03",phase:"pending",task_file:taskFile,handoff:join(dir,"third.json"),dispatch_receipt:join(dir,"third-receipt.json")},
  }}));
  mkdirSync(join(dir,"coordinator-questions"));
  put(join(dir,"coordinator-questions/aabb.json"),JSON.stringify({id:"aabb",run_id:"run_test",stage:"implement",status:"awaiting_user",waiting_workers:[{task:"task_first",dispatch:"ctx_first",terminal:"term_first"}]}));
  writeFileSync(fake,readFileSync(fake,"utf8").replace('"tasks":[]','"tasks":[{"id":"task_first","run_id":"run_test","status":"dispatched","dispatch_id":"ctx_first","assignee_handle":"term_first"}]'));
  const child=Bun.spawn([process.execPath,resolve(import.meta.dir,"../scripts/workflow-runner.ts"),"resume","--run-dir",dir],{stdout:"ignore",stderr:"pipe",env:{...process.env,ORCA_ADE_BIN:fake,ORCA_WORKFLOW_QUOTA_FILE:join(dir,"quota.json")}});
  try {
    for(let i=0;i<100&&!existsSync(taskFile)&&child.exitCode===null;i++)await Bun.sleep(20);
    // The intentionally minimal fake stops the dispatch after brief preparation. This asserts scheduling, not a completed native dispatch.
    expect(existsSync(taskFile)).toBe(true);
    expect(readFileSync(taskFile,"utf8")).toContain("independent ready");
    expect(JSON.parse(readFileSync(join(dir,"parallel-implementation.json"),"utf8")).packages["TASK-01"].phase).toBe("dispatched");
  } finally {if(child.exitCode===null)child.kill();await child.exited;}
});

test.each(["before", "after"])("a hand-in completed %s the user answer is set aside without application evidence", async (timing) => {
  const {dir,fake}=fixture(), runner=resolve(import.meta.dir,"../scripts/workflow-runner.ts"), native=join(dir,"native.json"), handoff=join(dir,"old-handoff.json");
  put(join(dir,"workflow-state.json"),JSON.stringify({run_id:"controller",stage:"code_review",artifacts:{},history:[]}));
  put(join(dir,"runner-pending.json"),JSON.stringify({stage:"code_review",phase:"dispatched",task:"task_early",terminal:"term_worker",sent_at:new Date().toISOString(),handoff,dispatch_receipt:join(dir,"early-receipt.json")}));
  put(join(dir,"early-receipt.json"),JSON.stringify({run:"run_test",task:"task_early",dispatch:"ctx_early",terminal:"term_worker",turn_started:true}));
  const task={id:"task_early",run_id:"run_test",dispatch_id:"ctx_early",assignee_handle:"term_worker",status:"dispatched"};put(native,JSON.stringify(task));
  writeFileSync(fake,`#!/usr/bin/env python3
import json,sys
from pathlib import Path
p=Path(__file__).parent;cmd=' '.join(sys.argv[1:3]);r={}
if cmd=='orchestration task-list':r={'tasks':[json.loads((p/'native.json').read_text())]}
elif cmd=='orchestration check':r={'messages':[]}
elif cmd=='orchestration send':r={'message':{'id':'msg_wait'}}
elif cmd=='terminal show':r={'terminal':{'connected':True}}
else:sys.exit(99)
print(json.dumps({'ok':True,'result':r}))
`);
  const env={...process.env,ORCA_ADE_BIN:fake,ORCA_WORKFLOW_QUOTA_FILE:join(dir,"quota.json")};
  const ask=(...a:string[])=>Bun.spawnSync([process.execPath,runner,"ask-user","--run-dir",dir,...a],{env});
  const created=ask("--text","是否改用新的口径？","--wait-task","task_early");expect(created.exitCode,created.stderr.toString()).toBe(0);
  const id=JSON.parse(created.stdout.toString()).id;
  put(handoff,JSON.stringify({stage:"code_review",outcome:"pass",artifacts:{},summary:"old report before answer"}));
  const completed={...task,status:"completed",result:JSON.stringify({reportedBy:"term_worker",outcome:"succeeded"})};
  if(timing==="before") put(native,JSON.stringify(completed));
  const answered=ask("--answered",id,"--text","按新口径重新整理报告");expect(answered.exitCode,answered.stderr.toString()).toBe(0);
  if(timing==="after") put(native,JSON.stringify(completed));
  const child=Bun.spawn([process.execPath,runner,"resume","--run-dir",dir],{env,stdout:"ignore",stderr:"pipe"});
  try{
    for(let i=0;i<100&&!existsSync(join(dir,"late-answers.json"))&&child.exitCode===null;i++)await Bun.sleep(20);
    expect(existsSync(join(dir,"late-answers.json"))).toBe(true);
    await waitFor(()=>!existsSync(handoff));
    expect(JSON.parse(readFileSync(join(dir,"late-answers.json"),"utf8"))).toContainEqual({stage:"code_review",question:`coordinator-user:${id}: 是否改用新的口径？`,answer:"按新口径重新整理报告"});
    expect(JSON.parse(readFileSync(join(dir,"workflow-state.json"),"utf8")).artifacts.code_review).toBeUndefined();
  }finally{if(child.exitCode===null)child.kill();await child.exited;}
});

for (const fault of ["busy", "corrupt"] as const) test(`a ${fault} wait notification cannot stop the resident runner`, async () => {
  const { dir, fake } = waitingWorkerFixture("needs_routing");
  const { id, ...rest } = ensureNotification(dir, { run: "run_test", key: "wait:code_review:worker_question:review-fault", kind: "wait", body: "wait", coordinator: "term_coordinator", source: { stage: "code_review", reason: "worker_question" } });
  put(join(dir, "runner-mode.json"), JSON.stringify({ mode: "awaiting_decision", stage: "code_review", reason: "worker_question", wait_id: "review-fault", since: new Date().toISOString() }));
  const recordPath = join(dir, "notifications", `${id}.json`);
  const unlock = fault === "busy" ? acquireDirLock(`${recordPath}.lock`) : undefined;
  if (fault === "corrupt") put(recordPath, "broken notification record");
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_NOTIFICATION_RETRY_MS: "20" } });
  const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check() && child.exitCode === null && Date.now() < deadline) await Bun.sleep(10); expect(check()).toBe(true); };
  try {
    const faults = join(dir, "notification-faults");
    await until(() => existsSync(faults) && readdirSync(faults).some(name => name.endsWith(".json")));
    expect(child.exitCode).toBeNull();
    unlock?.();
    if (fault === "corrupt") put(recordPath, JSON.stringify({ id, ...rest }));
    await until(() => listNotifications(dir).some(item => item.id === id && item.attempts.length > 0));
    expect(child.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8")).stage).toBe("code_review");
  } finally { unlock?.(); if (child.exitCode === null) child.kill(); await child.exited; }
});

test("direct wait A to hold B retires the acknowledged A before it can recur", async () => {
  const { dir, fake } = waitingWorkerFixture("needs_routing");
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check() && child.exitCode === null && Date.now() < deadline) await Bun.sleep(10); expect(check()).toBe(true); };
  try {
    const wait = (reason: string) => listNotifications(dir).find(x => x.kind === "wait" && x.status === "pending" && x.source?.reason === reason);
    await until(() => !!wait("worker_question"));
    const first = wait("worker_question")!;
    acknowledgeNotification(dir, { run: "run_test", id: first.id, instance_id: first.instance_id, coordinator: "term_coordinator" });
    put(join(dir, "coordinator-hold.json"), JSON.stringify({ reason: "external decision" }));
    await until(() => !!wait("coordinator_hold"));
    expect(listNotifications(dir).find(x => x.id === first.id)?.status).toBe("obsolete");
    rmSync(join(dir, "coordinator-hold.json"));
    await until(() => !!wait("worker_question"));
    expect(wait("worker_question")!.id).not.toBe(first.id); expect(child.exitCode).toBeNull();
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
});

test("background chat takeover verifies its Run and archives only its own wake without a terminal", async () => {
  const { dir, fake } = fixture(), coordinator = "orca_session_id:chat-one", calls = join(dir, "calls.jsonl");
  const { persistMessage } = await import("../scripts/workflow-inbox");
  persistMessage(dir, "run_test", { id: "msg_own_wake", type: "status", from_handle: coordinator, run_id: "run_test",
    payload: JSON.stringify({ workflow_coordinator_wake: true }) });
  writeFileSync(fake, `#!/usr/bin/env bun
const args=process.argv.slice(2),action=args.slice(0,2).join(' ');
require('fs').appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
let result;
if(args[0]==='status') result={caller:{orcaSessionId:'${coordinator}',live:true}};
else if(action==='worktree ps') result={worktrees:[{path:${JSON.stringify(dir)},agents:[{paneKey:'structured-agent-session-chat-one:tab',structuredHostOwned:true}]}]};
else if(action==='orchestration run-current') result={run:{id:'run_test',coordinator_handle:null}};
else if(action==='orchestration task-list') result={tasks:[]};
else if(action==='orchestration check') result={messages:[]};
else if(action==='orchestration send') result={message:{id:'msg_wake'}};
else {console.error('unexpected '+action);process.exit(99)}
console.log(JSON.stringify({ok:true,result}));`);
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts");
  let pid: number | undefined;
  try {
    const child = Bun.spawnSync([process.execPath, runner, "resume", "--background", "--run-dir", dir, "--coordinator", coordinator],
      { env: { ...process.env, ORCA_ADE_BIN: fake } });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const lines = child.stdout.toString().trim().split("\n");
    const receipt = JSON.parse(lines.at(-1)!); pid = receipt.pid;
    expect(receipt).toMatchObject({ event: "background_started", coordinator, orca_run: "run_test" });
    await waitFor(() => listInbox(dir, "resolved").some(x => x.id === "msg_own_wake"));
    expect(listInbox(dir).find(x => x.id === "msg_own_wake")?.settled_by_runner).toBe("coordinator-wake");
    expect(listNotifications(dir).some(x => x.kind === "inbox" && x.source?.message_id === "msg_own_wake")).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).coordinator).toBe(coordinator);
    const invoked: string[][] = readFileSync(calls, "utf8").trim().split("\n").map(x => JSON.parse(x));
    expect(invoked.some(x => x[0] === "terminal")).toBe(false);
    process.kill(pid!, "SIGTERM");
    await waitFor(() => !existsSync(join(dir, "runner.lock")));
    await waitFor(() => JSON.parse(readFileSync(join(dir, "runner-process.json"), "utf8")).status === "exited");
  } finally { if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} } }
});


test("resident mailbox outage uses bounded recovery and routes only the new ask on the original Task", async () => {
  const { dir, fake, question } = waitingWorkerFixture("needs_routing");
  const old = { ...JSON.parse(readFileSync(question, "utf8")), status: "answered", answer: "Old answer applied",
    orca_reply_id: "msg_old_answer", answered_at: new Date().toISOString() };
  put(question, JSON.stringify(old));
  const pending = readFileSync(join(dir, "runner-pending.json"), "utf8"), calls = join(dir, "calls");
  const newQuestion = join(dir, "questions/msg_new.json");
  const original = readFileSync(fake, "utf8");
  writeFileSync(fake, original.replace('case "$1 $2" in', `printf '%s\\n' "$*" >> '${calls}'
if [ "$1 $2" = "orchestration check" ]; then
  n=$(cat '${dir}/attempts' 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > '${dir}/attempts'
  if [ "$n" -le 3 ]; then
    echo '{"id":"req_outage","ok":false,"error":{"code":"runtime_unavailable","message":"disconnected"}}'; exit 1
  fi
  case "$*" in
    *--ack*) echo '{"ok":true,"result":{"messages":[]}}' ;;
    *) echo '{"ok":true,"result":{"deliveryId":"batch_new","messages":[{"id":"msg_new","type":"question","run_id":"run_test","from_handle":"dispatch:ctx_waiting","to_handle":"run:run_test","body":"May I submit the handoff?","payload":"{\\"taskId\\":\\"task_waiting\\",\\"dispatchId\\":\\"ctx_waiting\\"}","created_at":"2026-11-14T08:53:04Z"}]}}' ;;
  esac
  exit 0
fi
case "$1 $2" in
  'orchestration reply') echo '{"ok":true,"result":{"message":{"id":"msg_new_answer"}}}' ;;
`));
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake,
      ORCA_WORKFLOW_RETRY_WAITS_MS: "1,1", ORCA_WORKFLOW_OUTAGE_WAITS_SECONDS: "0,0" } });
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  try {
    await waitFor(() => child.exitCode !== null || existsSync(newQuestion) && listInbox(dir).some(x => x.id === "msg_new"));
    expect(child.exitCode).toBeNull();
    expect(readFileSync(question, "utf8")).toBe(JSON.stringify(old));
    expect(readFileSync(join(dir, "runner-pending.json"), "utf8")).toBe(pending);
    expect(JSON.parse(readFileSync(newQuestion, "utf8"))).toMatchObject({ status: "needs_routing", task_id: "task_waiting", dispatch_id: "ctx_waiting" });
    replyToQuestion(dir, "msg_new", "Submit the existing handoff", "coordinator", undefined, undefined, fake);
    expect(JSON.parse(readFileSync(newQuestion, "utf8"))).toMatchObject({ status: "answered", orca_reply_id: "msg_new_answer" });
    await Bun.sleep(100);
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM"); // Deliberate test cleanup, not a workflow completion.
    expect(await child.exited, await errors).toBe(143);
    const logged = await output;
    expect(logged).toContain('"event":"orca_outage_retry"');
    expect(await errors).toContain('"request_id":"req_outage"');
    const commands = readFileSync(calls, "utf8");
    expect(commands).toContain("--ack batch_new --peek");
    expect(commands).not.toContain("task-create");
    expect(commands).not.toContain("orchestration dispatch ");
    expect(commands.split("\n").filter(line => line.startsWith("orchestration reply"))).toHaveLength(1);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; await output; await errors; }
});

test("explicit mailbox fencing cannot become an outage retry through diagnostic text", () => {
  const { dir, fake } = fixture(), calls = join(dir, "calls");
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
echo '{"ok":false,"error":{"code":"consumer_fenced","message":"ETIMEDOUT was recorded by a previous consumer; this consumer is fenced"}}'
exit 1
`);
  const child = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_WORKFLOW_OUTAGE_WAITS_SECONDS: "0,0" } });
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString()).toContain("consumer_fenced");
  expect(child.stdout.toString()).not.toContain('"event":"orca_outage_retry"');
  expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
});
