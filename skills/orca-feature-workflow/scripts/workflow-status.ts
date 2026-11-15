import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { ownerIsLive, readRunLock } from "./workflow-run-lock";
import { stillToSend } from "./workflow-mail-watch";
import { listNotifications } from "./workflow-notification";
import { listInbox } from "./workflow-inbox";
import { pendingCoordinatorDecisions } from "./workflow-coordinator";
import { listSkipResults } from "./workflow-skip";
import { readWorkflow, workflowOf } from "./workflow-flow";
import { mergeGateStatus } from "./workflow-merge-gates";

function readJson(path: string): any | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function orca(args: string[]): { value?: any; error?: string } {
  const p = spawnSync(process.env.ORCA_ADE_BIN || "orca-ide", [...args, "--json"], {
    encoding: "utf8", timeout: 15_000,
  });
  if (p.error || p.status !== 0) return { error: p.error?.message || p.stderr.trim() || `exit ${p.status}` };
  try {
    const data = JSON.parse(p.stdout);
    return data.ok ? { value: data.result } : { error: JSON.stringify(data.error) };
  } catch { return { error: "Orca returned invalid JSON" }; }
}

export function workflowStatus(runDir: string) {
  const dir = resolve(runDir);
  const state = readJson(resolve(dir, "workflow-state.json"));
  const config = readJson(resolve(dir, "runner.json"));
  if (!state || !config) throw new Error(`missing workflow state or runner config: ${dir}`);
  const mergeGates = mergeGateStatus(readWorkflow(workflowOf(state)), state);
  const pending = readJson(resolve(dir, "runner-pending.json"));
  const park = readJson(resolve(dir, "runner-park.json"));
  const lock = readRunLock(dir);
  const runner = !lock ? "not_running" : !ownerIsLive(lock) ? "stale_lock" :
    lock.host !== hostname() ? "remote_unverified" : "running";
  const activePending = pending && !pending.accepted && pending.stage === state.stage ? pending : null;
  let mergeNotice: any;
  try { mergeNotice = readJson(resolve(dir, "merge-completed-notice.json")); }
  catch (error) { mergeNotice = { status: "fault", error: String(error) }; }
  const notifications = listNotifications(dir);
  const noticeReceived = (id?: string) => !!id && notifications.some(x => x.id === id && x.status === "received");
  const faults = ["notification-faults", "alert-failures"].flatMap(name => {
    const path = resolve(dir, name);
    return existsSync(path) ? readdirSync(path).filter(file => file.endsWith(".json")).map(file => {
      try { return readJson(resolve(path, file)); } catch (error) { return { path: resolve(path, file), status: "fault", error: String(error) }; }
    }) : [];
  });
  const result: Record<string, unknown> = {
    coordinator_notifications: notifications,
    notification_faults: faults,
    orca_run: config.orca_run, controller_run: state.run_id, worktree: config.worktree,
    // Who decides this Run's gates: the user, or the session they authorized that started it (the user may still step in).
    initiator: state.initiator ?? { kind: "user" },
    stage: state.stage, runner, runner_mode: readJson(resolve(dir, "runner-mode.json")), park,
    merge_gates: mergeGates,
    runner_process: readJson(resolve(dir, "runner-process.json")),
    merge_completion_notice: mergeNotice ? {
      ...(mergeNotice.status === "fault" ? { status: "fault", error: mergeNotice.error } : {}),
      delivered: mergeNotice.delivered === true, timed_out: mergeNotice.timed_out === true,
      request_id: mergeNotice.request_id ?? null, timed_out_at: mergeNotice.timed_out_at ?? null,
    } : null,
    coordinator_hold: readJson(resolve(dir, "coordinator-hold.json")),
    inbox: { received: listInbox(dir, "received").length, claimed: listInbox(dir, "claimed").length },
    coordinator_decisions_pending: pendingCoordinatorDecisions(dir).length,
    skip_results: listSkipResults(dir),
    pending: activePending ? {
      stage: activePending.stage, phase: activePending.phase, task: activePending.task ?? null,
      terminal: activePending.terminal ?? null, sent_at: activePending.sent_at,
      handoff_exists: existsSync(activePending.handoff),
    } : null,
  };
  if (config.mail_to) {
    const mailDir = resolve(dir, "mail");
    const entries = existsSync(mailDir) ? readdirSync(mailDir).filter(x => x.endsWith(".json")) : [];
    const waiting = stillToSend(dir);
    result.mail_queue = entries.reduce((counts: Record<string, number>, name) => {
      const request = readJson(resolve(mailDir, name));
      // A question answered in conversation or an approval already past is not sent: shown apart, not as backlog.
      const key = request?.reply ? "reply_recorded" : request?.status === "pending_agent_send" && !waiting({ ...request, path: resolve(mailDir, name) }) ? "no_longer_needed" : request?.status ?? "unknown";
      counts[key] = (counts[key] ?? 0) + 1;
      return counts;
    }, {});
  }
  if (["complete", "cancelled"].includes(state.stage)) {
    result.condition = "terminal_stage";
    return result;
  }
  if (park?.status === "parked" && runner !== "running") {
    result.condition = "parked";
    return result;
  }
  // blocked is a pause: the coordinator goes on with back or redo.
  if (state.stage === "blocked") {
    result.condition = "needs_inspection";
    return result;
  }
  if (["clarify", "implementation_approval", "merge_approval", "change_approval"].includes(state.stage)) {
    result.condition = "waiting_for_user";
    return result;
  }
  if (!activePending && state.stage === "implement") {
    const parallel = readJson(resolve(dir, "parallel-implementation.json"));
    const activePackages = Object.entries(parallel?.packages ?? {}).filter(([, item]: [string, any]) => item?.phase === "dispatched" && item.task)
      .map(([name, item]: [string, any]) => ({ package: name, task: item.task, terminal: item.terminal ?? null }));
    if (activePackages.length) {
      const watches = readJson(resolve(dir, "worker-watch.json")) ?? {};
      const messages = activePackages.flatMap(item => {
        const queued = watches[item.task]?.queued_nudge;
        return queued ? [{ package: item.package, task: item.task, delivery: "input_accepted", request_id: queued.request_id,
          queued_at: new Date(queued.at).toISOString(), coordinator_notified: noticeReceived(queued.notice?.notification_id) }] : [];
      });
      result.parallel_workers = activePackages;
      if (messages.length) result.worker_messages = messages;
      result.condition = runner === "running" && messages.length ? "worker_message_queued" : runner === "running" ? "worker_dispatched" :
        runner === "remote_unverified" ? "unverifiable" : "needs_resume";
      return result;
    }
  }
  if (!activePending) {
    result.condition = runner === "running" ? "between_stages" :
      runner === "remote_unverified" ? "unverifiable" : "needs_resume";
    return result;
  }
  if (!activePending.task) {
    result.condition = "needs_inspection";
    result.reason = "dispatch outcome is unknown; inspect the original receipt before resuming";
    return result;
  }
  const tasks = orca(["orchestration", "task-list", "--run", config.orca_run]);
  if (tasks.error) {
    result.condition = "unverifiable";
    result.reason = tasks.error;
    return result;
  }
  const task = tasks.value?.tasks?.find((item: any) => item.id === activePending.task);
  result.task_status = task?.status ?? "missing";
  if (!task) {
    result.condition = "needs_inspection";
    result.reason = "pending Task is absent from its Run";
    return result;
  }
  if (["completed", "failed", "blocked"].includes(task.status)) {
    result.condition = task.status === "completed" && existsSync(activePending.handoff) ? "handoff_ready" : "needs_inspection";
    result.reason = task.status === "completed" ? undefined : `Task ended ${task.status}; inspect its report and handoff`;
    return result;
  }
  const workerWatch = readJson(resolve(dir, "worker-watch.json"))?.[activePending.task];
  if (workerWatch?.queued_nudge) {
    result.worker_message = {
      delivery: "input_accepted", request_id: workerWatch.queued_nudge.request_id,
      queued_at: new Date(workerWatch.queued_nudge.at).toISOString(),
      coordinator_notified: noticeReceived(workerWatch.queued_nudge.notice?.notification_id),
    };
  }
  if (activePending.terminal) {
    const terminal = orca(["terminal", "show", "--terminal", activePending.terminal]);
    if (terminal.error) {
      result.condition = "unverifiable";
      result.reason = terminal.error;
      return result;
    }
    result.terminal_connected = terminal.value?.terminal?.connected === true;
    result.last_output_at = terminal.value?.terminal?.lastOutputAt ?? null;
    if (!result.terminal_connected) {
      result.condition = "needs_inspection";
      result.reason = "Task is dispatched but its terminal is disconnected";
      return result;
    }
  }
  result.condition = runner === "running" && workerWatch?.queued_nudge ? "worker_message_queued" : runner === "running" ? "worker_dispatched" :
    runner === "remote_unverified" ? "unverifiable" : "needs_resume";
  return result;
}
