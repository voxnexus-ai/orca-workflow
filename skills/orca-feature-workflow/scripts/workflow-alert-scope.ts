import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { listInbox, inboxNoticeOutstanding } from "./workflow-inbox";
import { listNotifications, notificationPending } from "./workflow-notification";

const read = (path: string): any => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;

export function workerRecoveryObserved(runDir: string, terminal: string, dispatch: string, since: number,
  additional: Array<{ from: string; dispatch?: string; at: string }> = [], identity?: { task: string; run: string }) {
  let legacy: unknown;
  try { legacy = read(resolve(runDir, "nudge-replies.json")); } catch { /* incomplete legacy evidence is not recovery */ }
  const replies = [...(Array.isArray(legacy) ? legacy : []), ...additional];
  for (const entry of listInbox(runDir)) {
    const raw: any = entry.raw;
    let payload: any;
    try { payload = typeof raw?.payload === "string" ? JSON.parse(raw.payload) : raw?.payload; } catch { continue; }
    if (raw?.type === "heartbeat" && String(payload?.phase ?? "").startsWith("nudge-reply"))
      replies.push({ from: raw.from_handle, dispatch: payload.dispatchId, at: raw.created_at });
  }
  const time = (at: string) => /^\d+$/.test(at) ? Number(at) : Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(" ", "T")}Z`);
  if (replies.some(reply => reply?.from === terminal && (!dispatch || reply.dispatch === dispatch) && time(String(reply.at)) >= since - 1000)) return true;
  const questions = resolve(runDir, "questions");
  return !!dispatch && !!identity && existsSync(questions) && readdirSync(questions).filter(name => name.endsWith(".json")).some(name => {
    let question: any;
    try { question = read(resolve(questions, name)); } catch { return false; }
    return question?.dispatch_id === dispatch && question.task_id === identity.task && question.run_id === identity.run &&
      question.from === `dispatch:${dispatch}` &&
      ["needs_routing", "researching", "awaiting_user", "replying", "answered", "orphaned", "answered_late"].includes(question.status) &&
      time(String(question.created_at)) >= since - 1000;
  });
}

// Orca owns Task settlement; local handoff acceptance may deliberately wait under a coordinator hold.
export function workerTaskSettled(runDir: string, task: string, tasks?: any[]): boolean {
  try {
    const run = read(resolve(runDir, "runner.json"))?.orca_run;
    if (!run) return false;
    if (!tasks) {
      const result = spawnSync(process.env.ORCA_ADE_BIN || "orca-ide", ["orchestration", "task-list", "--run", run, "--json"],
        { cwd: runDir, encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
      if (result.error || result.status !== 0) return false;
      const data = JSON.parse(result.stdout);
      if (!data.ok || !Array.isArray(data.result?.tasks)) return false;
      tasks = data.result.tasks;
    }
    const current = tasks!.find(item => item.id === task && item.run_id === run);
    return !!current && ["completed", "failed", "blocked"].includes(current.status);
  } catch { return false; }
}

// Mail checks Task settlement itself, without waiting for the runner to clear its watch.
export function workerMessageQueued(runDir: string, task: string, requestId: string, verifyTask = true) {
  const watch = read(resolve(runDir, "worker-watch.json"))?.[task];
  if (watch?.waiting_for_answer) return false;
  const queued = watch?.queued_nudge;
  if (!queued || queued.request_id !== requestId) return false;
  const pending = read(resolve(runDir, "runner-pending.json"));
  const active = pending?.task === task && !pending.accepted ? pending :
    Object.values(read(resolve(runDir, "parallel-implementation.json"))?.packages ?? {})
      .find((item: any) => item.task === task && item.phase === "dispatched") as any;
  if (!active) return false;
  const receipt = active.dispatch_receipt ? read(active.dispatch_receipt) : null;
  const dispatch = receipt?.dispatch ?? "";
  if (verifyTask && receipt?.run === read(resolve(runDir, "runner.json"))?.orca_run &&
      receipt?.task === task && receipt?.terminal === active.terminal && workerTaskSettled(runDir, task)) return false;
  if (active.terminal && workerRecoveryObserved(runDir, active.terminal, dispatch, queued.at, [],
    { task, run: read(resolve(runDir, "runner.json"))?.orca_run ?? "" })) return false;
  return true;
}

export function coordinatorNoticeUnconfirmed(runDir: string, kind: "inbox" | "wait" | "notification", identity: string, instanceId?: string) {
  if (kind === "notification") {
    try {
      const run = read(resolve(runDir, "runner.json"))?.orca_run;
      const notice = listNotifications(runDir).find(item => item.id === identity);
      return Boolean(run && notice?.run_id === run && notice.instance_id === instanceId && notificationPending(runDir, identity, instanceId));
    } catch { return false; }
  }
  const stage = read(resolve(runDir, "workflow-state.json"))?.stage;
  if (["complete", "cancelled"].includes(stage)) return false;
  const name = kind === "inbox" ? "runner-inbox-notice.json" : "runner-wait-notice.json";
  const notice = read(resolve(runDir, name));
  if (!notice || notice.delivered !== false) return false;
  if (notice.instance_id !== instanceId) return false;
  if (kind === "inbox") {
    if (JSON.stringify(notice.ids) !== identity) return false;
    const pending = new Set(inboxNoticeOutstanding(runDir).map(entry => entry.id));
    // An unconfirmed original batch blocks new prompts too. New messages or a partial claim
    // must not retire its fallback alert while the exact attempt remains unresolved. Grace
    // eligibility may change, but only handling every original raw ID retires this alert.
    return (notice.ids ?? []).some((id: string) => pending.has(id));
  }
  const mode = read(resolve(runDir, "runner-mode.json"));
  return stage === mode?.stage && notice.key === identity && mode?.mode === "awaiting_decision" && `${mode.stage}:${mode.reason}` === identity;
}
