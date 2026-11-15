// Worker progress is a report of actual execution. Native Task settlement remains the hand-in authority.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { listInbox, persistMessage, type InboxEntry } from "./workflow-inbox";

const read = (path: string): any => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
export const progressTime = (value: unknown): number => {
  const text = String(value ?? "");
  return /^\d+$/.test(text) ? Number(text) : Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : text.replace(" ", "T") + "Z");
};
export function verifyNativeWorker(worker: Pick<WorkerIdentity, "run"|"task"|"dispatch"|"terminal">, tasks: any[], lookup?: () => any) {
  const task = tasks.find(x => x?.id === worker.task && x.run_id === worker.run);
  if (!task) throw Error("native Task identity could not be verified");
  if (["completed", "failed", "blocked", "cancelled"].includes(task.status)) return task;
  if (!["dispatched", "running", "in_progress"].includes(task.status)) throw Error("native execution status is unknown");
  if (task.dispatch_id && task.dispatch_id !== worker.dispatch || task.assignee_handle && task.assignee_handle !== worker.terminal)
    throw Error("native Dispatch identity could not be verified");
  if (!task.dispatch_id || !task.assignee_handle) {
    const dispatch = lookup?.();
    if (dispatch?.id !== worker.dispatch || dispatch.task_id !== worker.task || dispatch.run_id !== worker.run || dispatch.assignee_handle !== worker.terminal)
      throw Error("native Dispatch identity could not be verified");
  }
  return task;
}
export const WORKER_PROGRESS_RULES = 'Every nudge reply must put JSON after "nudge-reply:": {"active_work":["actual current work, with operation/session ID when available"]}. ' +
  'List only work actually executing now, including your current concrete editing or report-writing step. A future plan, an unsettled outer workflow Task, a heartbeat, or a completed background command is not executing work. ' +
  'If nothing is executing, report {"active_work":[],"note":"why no work is executing"}. Put explanations only in the optional note field inside JSON, with no text outside the JSON in the phase. Do not invent work or start filler work to avoid an empty list. ' +
  'The runner checks formal hand-in itself; do not report hand-in status in this JSON. Empty execution with no native hand-in wakes the coordinator to inspect; it does not authorize failure, redispatch or ending the task.';

export type WorkerIdentity = { run: string; task: string; dispatch: string; terminal: string; sentAt: number };
export function currentWorker(dir: string, task: string): WorkerIdentity | undefined {
  const config = read(resolve(dir, "runner.json")), state = read(resolve(dir, "workflow-state.json"));
  const pending = read(resolve(dir, "runner-pending.json"));
  const parallel = read(resolve(dir, "parallel-implementation.json"));
  const candidates = [pending?.stage === state?.stage && !pending.accepted ? pending : undefined,
    ...(state?.stage === "implement" ? Object.values(parallel?.packages ?? {}) : [])] as any[];
  const worker = candidates.find(x => x?.task === task && x.phase === "dispatched");
  if (!worker?.dispatch_receipt || !worker.terminal) return;
  const receipt = read(worker.dispatch_receipt), sentAt = progressTime(worker.sent_at);
  if (!config?.orca_run || receipt?.run !== config.orca_run || receipt.task !== task || receipt.terminal !== worker.terminal ||
      typeof receipt.dispatch !== "string" || !receipt.dispatch || !Number.isFinite(sentAt)) return;
  return { run: config.orca_run, task, dispatch: receipt.dispatch, terminal: worker.terminal, sentAt };
}

export function workerUserWaitState(dir: string, task: string, dispatch: string): { waiting: boolean; answeredAt: number } {
  const config = read(resolve(dir, "runner.json")), state = read(resolve(dir, "workflow-state.json"));
  const path = resolve(dir, "coordinator-questions");
  let waiting = false, answeredAt = 0;
  if (existsSync(path)) for (const name of readdirSync(path).filter(x => /^[a-f0-9]+\.json$/.test(x))) {
    const q = read(resolve(path, name));
    if (q?.run_id !== config?.orca_run || !q.waiting_workers?.some((w: any) => w.task === task && w.dispatch === dispatch)) continue;
    const notice = q.answer_notifications?.find((w: any) => w.task === task && w.dispatch === dispatch);
    const late = q.late_workers?.some((w: any) => w.task === task && w.dispatch === dispatch);
    const answered = q.status === "answered" || q.status === "replying" && (notice?.enqueued || late);
    if (q.stage === state?.stage && ["awaiting_user", "replying"].includes(q.status) && !answered) waiting = true;
    const at = notice?.enqueued_at ?? q.answered_at ?? q.answer_recorded_at;
    if (answered && Number.isFinite(Date.parse(at))) answeredAt = Math.max(answeredAt, Date.parse(at));
  }
  return { waiting, answeredAt };
}

export function parseWorkerProgress(phase: unknown): { active_work: string[] } | undefined {
  if (typeof phase !== "string" || !phase.startsWith("nudge-reply:")) return;
  try {
    const value = JSON.parse(phase.slice("nudge-reply:".length).trim());
    if (!Array.isArray(value?.active_work) || value.active_work.some((x: unknown) => typeof x !== "string" || !x.trim())) return;
    return { active_work: value.active_work };
  } catch { return; } // Old free-text replies prove communication, not execution or idleness.
}

export function recordIdleWorkerNotice(dir: string, taskId: string, tasks: () => any[], answeredAt = 0, lookup?: () => any): InboxEntry | undefined {
  const worker = currentWorker(dir, taskId);
  if (!worker) return;
  const userWait = workerUserWaitState(dir, worker.task, worker.dispatch);
  if (userWait.waiting) return;
  answeredAt = Math.max(answeredAt, userWait.answeredAt);
  const inbox = listInbox(dir);
  const reports = inbox.flatMap(entry => {
    const raw: any = entry.raw;
    let payload: any;
    try { payload = typeof raw.payload === "string" ? JSON.parse(raw.payload) : raw.payload; } catch { return []; }
    const at = progressTime(raw.created_at), progress = parseWorkerProgress(payload?.phase);
    if (entry.run_id !== worker.run || raw.run_id && raw.run_id !== worker.run || raw.type !== "heartbeat" || raw.from_handle !== worker.terminal ||
        payload?.taskId !== worker.task || payload?.dispatchId !== worker.dispatch || !progress || !Number.isFinite(at) || at < worker.sentAt - 1000 || at < answeredAt) return [];
    return [{ entry, at, progress }];
  }).sort((a, b) => a.at - b.at || Date.parse(a.entry.received_at) - Date.parse(b.entry.received_at) || a.entry.id.localeCompare(b.entry.id));
  if (!reports.length || reports.at(-1)!.progress.active_work.length) return;
  // A positive execution report closes the incident. Claim/archive and another empty reply do not.
  const lastWorking = reports.findLastIndex(x => x.progress.active_work.length > 0);
  const first = reports[lastWorking + 1];
  const id = `worker-idle:${worker.task}:${worker.dispatch}:${first.entry.id}`;
  const existing = inbox.find(x => x.id === id);
  if (existing) return existing;
  const native = verifyNativeWorker(worker, tasks(), lookup);
  if (["completed", "failed", "blocked", "cancelled"].includes(native.status)) return;
  return persistMessage(dir, worker.run, { id, run_id: worker.run, type: "worker_idle",
    body: `Worker ${worker.terminal}, Task ${worker.task}, Dispatch ${worker.dispatch} reported no executing work at ${reports.at(-1)!.entry.raw.created_at}, ` +
      `but native Task status is ${native.status}, with no formal hand-in. Read the original report and current facts, claim this message and decide how to continue. ` +
      "Do not infer failure, redispatch, terminate the worker or bypass a gate from this notice.",
    payload: { taskId: worker.task, dispatchId: worker.dispatch, report_id: first.entry.id, latest_report_id: reports.at(-1)!.entry.id } });
}

export function workerNudgeText(stage: string, minutes: number, reply: string): string {
  return `[workflow runner] The ${stage} task has had no result for ${minutes} minutes. How is it going? ` +
    `Reply using this command, replacing active_work with your actual current execution list: ${reply} ` + WORKER_PROGRESS_RULES +
    " Shell-quote the phase JSON correctly, including any apostrophes in work descriptions. If you are blocked, use orchestration ask. Never retry an unknown irreversible action or restart the task merely because of this nudge.";
}
