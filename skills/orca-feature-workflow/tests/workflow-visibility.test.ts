import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { createManagedWorktree, labelManagedWorktree } from "../scripts/workflow-worktree";
import { ensureNotification, acknowledgeNotification } from "../scripts/workflow-notification";
import { workflowStatus } from "../scripts/workflow-status";
import { syncSidebar } from "../scripts/workflow-sidebar";

test("workflow worktree is labeled and attached to its source worktree", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-lineage-"));
  const parent = join(dir, "main"), child = join(dir, "feature");
  mkdirSync(parent); mkdirSync(child);
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\n' "$*" >> '${calls}'
if [ "$1 $2" = 'worktree show' ]; then
  case "$4" in
    path:${parent}) echo '{"ok":true,"result":{"worktree":{"id":"repo::parent","repoId":"repo","hostId":"local","path":"${parent}"}}}' ;;
    path:${child})
      if [ -f '${dir}/labeled' ]; then echo '{"ok":true,"result":{"worktree":{"id":"repo::child","repoId":"repo","hostId":"local","path":"${child}","parentWorktreeId":"repo::parent","displayName":"WF run_test · Fix validation","comment":"Orca workflow Run run_test; parent repo::parent; coordinator-managed"}}}';
      else echo '{"ok":true,"result":{"worktree":{"id":"repo::child","repoId":"repo","hostId":"local","path":"${child}"}}}'; fi ;;
  esac
elif [ "$1 $2" = 'worktree set' ]; then touch '${dir}/labeled'; echo '{"ok":true,"result":{}}'
else exit 99; fi
`);
  chmodSync(fake, 0o755);
  const previous = process.env.ORCA_ADE_BIN;
  process.env.ORCA_ADE_BIN = fake;
  try {
    expect(labelManagedWorktree({ worktree: child, parent, run: "run_test", request: "Fix validation" }).parent).toBe("repo::parent");
    const commands = readFileSync(calls, "utf8");
    expect(commands).toContain(`--parent-worktree path:${parent}`);
    expect(commands).toContain("--display-name WF run_test · Fix validation");
    const runDir = join(dir, "run"); mkdirSync(runDir);
    writeFileSync(join(runDir, "workflow-state.json"), JSON.stringify({ run_id: "controller_test", request: "Fix validation", stage: "complete" }));
    writeFileSync(join(runDir, "runner.json"), JSON.stringify({ run_dir: runDir, orca_run: "run_test", coordinator: "term_coordinator",
      worktree: child, managed_parent: parent, poll_seconds: 1 }));
    const resumed = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", runDir],
      { env: { ...process.env, ORCA_ADE_BIN: fake } });
    expect(resumed.exitCode, resumed.stderr.toString()).toBe(0);
    expect(JSON.parse(readFileSync(join(runDir, "runner.json"), "utf8")).managed_metadata_applied).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.ORCA_ADE_BIN;
    else process.env.ORCA_ADE_BIN = previous;
  }
});

test("managed worktree creation is code-owned, parent-bound and not repeated", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-create-tree-"));
  const parent = join(dir, "main"), child = join(dir, "feature"), receipt = join(dir, "run", "worktree-create.json");
  mkdirSync(parent); mkdirSync(child);
  const calls = join(dir, "calls"), fake = join(dir, "orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\n' "$*" >> '${calls}'
if [ "$1 $2" = 'worktree show' ]; then
  case "$4" in
    path:${parent}) echo '{"ok":true,"result":{"worktree":{"id":"repo::parent","repoId":"repo","hostId":"local","path":"${parent}"}}}' ;;
    path:${child}) echo '{"ok":true,"result":{"worktree":{"id":"repo::child","repoId":"repo","hostId":"local","path":"${child}","parentWorktreeId":"repo::parent"}}}' ;;
  esac
elif [ "$1 $2" = 'worktree create' ]; then echo '{"ok":true,"result":{"worktree":{"path":"${child}"}}}'
else exit 99; fi
`);
  chmodSync(fake, 0o755);
  const previous = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = fake;
  try {
    expect(createManagedWorktree({ source: parent, name: "feature", receipt })).toMatchObject({ status: "created", worktree: child });
    expect(createManagedWorktree({ source: parent, name: "feature", receipt })).toMatchObject({ status: "created", worktree: child });
    const commands = readFileSync(calls, "utf8");
    expect(commands.split("\n").filter(x => x.startsWith("worktree create"))).toHaveLength(1);
    expect(commands).toContain(`--parent-worktree path:${parent}`);
    expect(commands).toContain("--repo id:repo");
  } finally {
    if (previous === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = previous;
  }
});

test("sidebar sync marks a completed managed Run and skips unmanaged worktrees", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-sidebar-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_test", stage: "complete" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: dir }));
  expect(syncSidebar(dir)).toMatchObject({ skipped: "not a workflow-managed worktree" });
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: dir,
    managed_parent: join(dir, "parent"), managed_metadata_applied: true }));
  const calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
printf '%s\n' "$*" >> '${calls}'
case "$1 $2" in
  'worktree show') echo '{"ok":true,"result":{"worktree":{"comment":"Orca workflow Run run_test; parent repo::main; coordinator-managed","workspaceStatus":"in-progress"}}}' ;;
  'worktree set') echo '{"ok":true,"result":{}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const previous = process.env.ORCA_ADE_BIN;
  process.env.ORCA_ADE_BIN = fake;
  try {
    expect(syncSidebar(dir)).toMatchObject({ condition: "terminal_stage", workspace_status: "completed" });
    expect(readFileSync(calls, "utf8")).toContain("--workspace-status completed");
  } finally {
    if (previous === undefined) delete process.env.ORCA_ADE_BIN;
    else process.env.ORCA_ADE_BIN = previous;
  }
});

test("status distinguishes stopped coordinator with pending worker from a completed Run", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-status-"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: dir }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_test", stage: "spec" }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "spec", phase: "dispatched", task: "task_test", terminal: "term_test", sent_at: "2026-09-28T00:00:00Z", handoff: join(dir, "missing.json") }));
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  'orchestration task-list') echo '{"ok":true,"result":{"tasks":[{"id":"task_test","status":"dispatched"}]}}' ;;
  'terminal show') echo '{"ok":true,"result":{"terminal":{"connected":true,"lastOutputAt":1790568000000}}}' ;;
  *) exit 99 ;;
esac
`);
  chmodSync(fake, 0o755);
  const previous = process.env.ORCA_ADE_BIN;
  process.env.ORCA_ADE_BIN = fake;
  try {
    expect(workflowStatus(dir)).toMatchObject({ stage: "spec", runner: "not_running", condition: "needs_resume", task_status: "dispatched", terminal_connected: true });
    writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_test: { queued_nudge: { request_id: "req_worker", at: Date.now(), notice: { delivered: true } } } }));
    expect(workflowStatus(dir)).toMatchObject({ worker_message: { delivery: "input_accepted", request_id: "req_worker", coordinator_notified: false } });
    const notice = ensureNotification(dir, { run: "run_test", key: "worker:task_test", kind: "worker_escalation", coordinator: "term_c", body: "queued worker" });
    writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_test: { queued_nudge: { request_id: "req_worker", at: Date.now(), notice: { notification_id: notice.id } } } }));
    expect(workflowStatus(dir)).toMatchObject({ worker_message: { coordinator_notified: false } });
    acknowledgeNotification(dir, { run: "run_test", id: notice.id, instance_id: notice.instance_id, coordinator: "term_c" });
    expect(workflowStatus(dir)).toMatchObject({ worker_message: { coordinator_notified: true } });
    writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_test", stage: "complete" }));
    expect(workflowStatus(dir)).toMatchObject({ stage: "complete", condition: "terminal_stage" });
    // blocked is a pause the coordinator goes on from, not an end.
    writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_test", stage: "blocked" }));
    expect(workflowStatus(dir)).toMatchObject({ stage: "blocked", condition: "needs_inspection" });
  } finally {
    if (previous === undefined) delete process.env.ORCA_ADE_BIN;
    else process.env.ORCA_ADE_BIN = previous;
  }
});

test("status shows queued messages on active parallel workers", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-status-parallel-"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: dir }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_test", stage: "implement" }));
  mkdirSync(join(dir, "runner.lock"));
  writeFileSync(join(dir, "runner.lock", "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), token: "test", started_at: new Date().toISOString() }));
  writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ packages: {
    "TASK-01": { phase: "dispatched", task: "task_one", terminal: "term_one" },
    "TASK-02": { phase: "completed", task: "task_two", terminal: "term_two" },
  } }));
  writeFileSync(join(dir, "worker-watch.json"), JSON.stringify({ task_one: { queued_nudge: { request_id: "req_one", at: Date.now(), notice: { delivered: false } } },
    task_two: { queued_nudge: { request_id: "req_old", at: Date.now() } } }));
  expect(workflowStatus(dir)).toMatchObject({ runner: "running", condition: "worker_message_queued",
    parallel_workers: [{ package: "TASK-01", task: "task_one" }],
    worker_messages: [{ task: "task_one", request_id: "req_one", delivery: "input_accepted" }] });
});

test("status counts a mail no longer needed apart from mail still waiting to be sent", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-status-mail-"));
  mkdirSync(join(dir, "mail")); mkdirSync(join(dir, "questions"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_c", worktree: dir, mail_to: "owner@example.test" }));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "r1", stage: "e2e_verify", history: [] }));
  // One question answered in conversation, one still waiting for the user.
  writeFileSync(join(dir, "questions", "msg_done.json"), JSON.stringify({ status: "answered" }));
  writeFileSync(join(dir, "questions", "msg_open.json"), JSON.stringify({ status: "awaiting_user" }));
  for (const [name, id] of [["question-a.json", "msg_done"], ["question-b.json", "msg_open"]])
    writeFileSync(join(dir, "mail", name), JSON.stringify({ kind: "question", run_id: "r1", stage: "e2e_verify", to: "owner@example.test", status: "pending_agent_send", subject: { question_id: id } }));
  expect((workflowStatus(dir) as any).mail_queue).toEqual({ no_longer_needed: 1, pending_agent_send: 1 });
});

test("workflow status shows saved merge authorization and remaining gates without writing state", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-status-merge-gates-"));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", worktree: dir }));
  const state = {
    run_id: "controller_test", stage: "merge_approval",
    development_profile: { omit_stages: ["docs_review"] },
    merge_preauthorization: { actor: "owner", channel: "conversation", source_text: "合入授权", source_time: "2026-11-06T01:00:00Z", recorded_at: "2026-11-06T01:01:00Z" },
  };
  const path = join(dir, "workflow-state.json");
  writeFileSync(path, JSON.stringify(state));
  const before = readFileSync(path, "utf8");
  expect(workflowStatus(dir)).toMatchObject({
    merge_gates: {
      message: "已保存授权、尚未满足合入条件",
      gates: ["CI", "merge"],
      preauthorization: { source_text: "合入授权", recorded_at: "2026-11-06T01:01:00Z" },
    },
  });
  expect(readFileSync(path, "utf8")).toBe(before);
});
