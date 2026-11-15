// Supplemental work is evidence for the original gate, never a second implementation lane.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { listInbox, persistMessage, type InboxEntry } from "./workflow-inbox";

export type Supplement = {
  schema?: number;
  decision_id: string;
  run_id?: string;
  task: string;
  dispatch: string;
  terminal?: string;
  purpose?: "investigate" | "prepare";
  source_stage?: string;
  state_version?: string;
  change_round?: number;
  change_revision?: number;
  scope?: string;
  return_stage?: string;
  at?: string;
  status?: string;
  receipt?: {
    decision_id: string;
    source_id: string;
    verdict: "accept" | "discard";
    at: string;
    result_paths: string[];
    obsolete_version: boolean;
  };
};

const folder = (dir: string) => resolve(dir, "coordinator-investigations");
const pathOf = (dir: string, id: string) => resolve(folder(dir), `${createHash("sha256").update(id).digest("hex")}.json`);
const payload = (entry: InboxEntry): any => {
  try {
    return typeof entry.raw.payload === "string" ? JSON.parse(entry.raw.payload) : entry.raw.payload ?? {};
  } catch {
    return {};
  }
};

function save(dir: string, item: Supplement) {
  mkdirSync(folder(dir), { recursive: true });
  const path = pathOf(dir, item.decision_id);
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(item, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

export function matchingSupplementCompletion(item: Supplement, entry: InboxEntry) {
  return entry.type === "worker_done" && entry.run_id === item.run_id && entry.task_id === item.task &&
    entry.dispatch_id === item.dispatch && (entry.from === item.terminal || entry.from === `dispatch:${item.dispatch}`);
}

export function listSupplements(dir: string): Supplement[] {
  if (!existsSync(folder(dir))) return [];
  const inbox = listInbox(dir);
  return readdirSync(folder(dir)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
    const item: Supplement = JSON.parse(readFileSync(resolve(folder(dir), name), "utf8"));
    return {
      ...item,
      status: item.schema !== 2 ? "legacy" : item.receipt ? (item.receipt.verdict === "accept" ? "accepted" : "discarded") :
        inbox.some(entry => matchingSupplementCompletion(item, entry) || matchingNativeCompletion(item, entry)) ?
          "completed_pending_receipt" : item.status ?? "running",
    };
  });
}

export function registerSupplement(dir: string, run: string, state: any, decision: any, receipt: any): Supplement {
  const existing = listSupplements(dir).find(item => item.decision_id === decision.decision_id);
  if (existing) return existing;
  const terminal = receipt.terminalHandle ?? receipt.terminal ?? receipt.assignee_handle;
  if (!receipt.taskId || !receipt.dispatchId || typeof terminal !== "string" || !terminal)
    throw new Error("supplement dispatch receipt lacks Task/Dispatch/terminal identity");
  const purpose = decision.purpose ?? "investigate";
  if (!["investigate", "prepare"].includes(purpose))
    throw new Error("supplements cannot implement; use back/rework/bug/change/direct in the main workflow");
  const item: Supplement = {
    schema: 2,
    decision_id: decision.decision_id,
    run_id: run,
    task: receipt.taskId,
    dispatch: receipt.dispatchId,
    terminal,
    purpose,
    source_stage: state.stage,
    state_version: decision.expected_state_version,
    ...(state.change_request ? {
      change_round: state.change_request.round,
      change_revision: state.change_request.revision ?? 1,
    } : {}),
    scope: decision.scope ?? decision.verification_scope.join("; "),
    return_stage: decision.return_stage ?? state.stage,
    status: "running",
    at: new Date().toISOString(),
  };
  save(dir, item);
  return item;
}

function taskResult(task: any): any {
  try {
    return typeof task?.result === "string" ? JSON.parse(task.result) : task?.result;
  } catch {
    return undefined;
  }
}

function dispatchRecord(value: any): any {
  return value?.dispatch ?? value;
}

function verifyNativeSettlement(item: Supplement, run: string, tasks: any[], dispatchLookup: (taskId: string) => any, allowBlocked = false) {
  const task = tasks.find(x => x?.id === item.task && x.run_id === run && run === item.run_id);
  if (!task || !["completed", "failed", "cancelled", ...(allowBlocked ? ["blocked"] : [])].includes(task.status) ||
      (task.dispatch_id && task.dispatch_id !== item.dispatch)) return undefined;
  const dispatch = dispatchRecord(dispatchLookup(item.task));
  if (!dispatch || dispatch.id !== item.dispatch || dispatch.task_id !== item.task || dispatch.run_id !== run ||
      dispatch.assignee_handle !== item.terminal || !["completed", "failed", "cancelled"].includes(dispatch.status) ||
      !dispatch.completed_at) return undefined;
  if (task.status === "blocked" ? dispatch.status === "cancelled" : task.status !== dispatch.status) return undefined;
  if (dispatch.status === "cancelled") return { task, dispatch, report: taskResult(task), outcome: "cancelled" as const };

  const report = taskResult(task);
  const outcome = dispatch.status === "completed" ? "succeeded" : "failed";
  if (report?.reportedBy !== dispatch.assignee_handle || report.outcome !== outcome ||
      (report.dispatchId && report.dispatchId !== item.dispatch)) return undefined;
  return { task, dispatch, report, outcome };
}

function nativeCompletionEntry(item: Supplement, task: any, dispatch: any, outcome: string): any {
  const id = `supplement_native_${createHash("sha256").update(JSON.stringify([item.run_id, item.task, item.dispatch])).digest("hex")}`;
  return {
    id,
    type: "supplement_native_completion",
    run_id: item.run_id,
    created_at: dispatch.completed_at,
    body: "Native Orca Task and Dispatch settlement verified; no worker terminal message is asserted.",
    payload: { taskId: item.task, dispatchId: item.dispatch, outcome },
    native: true,
    original_task: task,
    original_dispatch: dispatch,
  };
}

export function reconcileNativeSupplementCompletions(
  dir: string,
  run: string,
  tasks: any[],
  dispatchLookup: (taskId: string) => any,
  options: { afterTask?: string; onError?: (task: string, error: unknown) => void } = {},
): InboxEntry[] {
  const inbox = listInbox(dir);
  const entries: InboxEntry[] = [];
  const supplements = listSupplements(dir), after = supplements.findIndex(item => item.task === options.afterTask);
  const ordered = after < 0 ? supplements : [...supplements.slice(after + 1), ...supplements.slice(0, after + 1)];
  for (const item of ordered) {
    if (item.schema !== 2 || item.run_id !== run || item.receipt ||
        inbox.some(entry => matchingSupplementCompletion(item, entry) || matchingNativeCompletion(item, entry))) continue;
    try {
      const settlement = verifyNativeSettlement(item, run, tasks, dispatchLookup);
      if (!settlement) continue;
      const raw = nativeCompletionEntry(item, settlement.task, settlement.dispatch, settlement.outcome);
      entries.push(persistMessage(dir, run, raw));
    } catch (error) { options.onError?.(item.task, error); }
  }
  return entries;
}

function matchingNativeCompletion(item: Supplement, entry: InboxEntry): boolean {
  return entry.type === "supplement_native_completion" && entry.run_id === item.run_id &&
    entry.task_id === item.task && entry.dispatch_id === item.dispatch && entry.raw.native === true &&
    (entry.raw as any).original_task?.id === item.task && (entry.raw as any).original_dispatch?.id === item.dispatch;
}

export function obsoleteSupplementVersion(item: Supplement, state: any): boolean {
  if (item.change_revision === undefined) return false;
  if (state.change_request)
    return item.change_round !== state.change_request.round || item.change_revision !== (state.change_request.revision ?? 1);
  // Once approved, this version remains valid; later revisions never silently validate old results.
  return (state.changes ?? []).some((change: any) => change.round === item.change_round &&
    (change.decision === "change_rejected" || Number.isInteger(change.revision) && change.revision !== item.change_revision));
}

export function receiveSupplement(
  dir: string,
  run: string,
  decision: any,
  tasks: any[],
  dispatchLookup?: (taskId: string) => any,
): Supplement {
  const item = listSupplements(dir).find(x => x.decision_id === decision.supplement);
  if (!item || item.schema !== 2 || item.run_id !== run) throw new Error("unknown supplement in this Run");
  if (item.receipt) {
    if (item.receipt.decision_id === decision.decision_id) return item;
    throw new Error("supplement already received");
  }
  if (!["accept", "discard"].includes(decision.verdict) || decision.source_ids.length !== 1)
    throw new Error("receipt needs accept|discard and one claimed completion source");
  const source = listInbox(dir).find(x => x.id === decision.source_ids[0]);
  if (!source?.claimed_at || !(matchingSupplementCompletion(item, source) || matchingNativeCompletion(item, source)))
    throw new Error("supplement completion source identity differs or is unclaimed");
  const nativeSource = matchingNativeCompletion(item, source);
  if (!dispatchLookup) throw new Error("supplement receipt requires a verified Dispatch lookup");
  // A blocked Task can retain a settled result; the Dispatch and reporter prove
  // settlement. Its status name alone neither authorizes nor rejects receipt.
  const settlement = verifyNativeSettlement(item, run, tasks, dispatchLookup, !nativeSource);
  if (!settlement) throw new Error("supplement native Task or Dispatch is not settled or its identity differs");
  if (settlement.outcome === "cancelled" && decision.verdict !== "discard")
    throw new Error("cancelled native supplement cannot be accepted; discard it instead");
  const report = settlement.report;
  if (!nativeSource && settlement.outcome !== "cancelled" && report?.outcome !== payload(source).outcome)
    throw new Error("supplement native settlement identity differs");
  const data = payload(source);
  const reportPaths = nativeSource ? [report?.reportPath, report?.report_path, ...(Array.isArray(report?.filesModified) ? report.filesModified : [])] : [];
  const result_paths = [resolve(dir, "inbox", `${createHash("sha256").update(source.id).digest("hex")}.json`), data.reportPath, data.report_path, ...(Array.isArray(data.filesModified) ? data.filesModified : []), ...reportPaths]
    .filter((x: any) => typeof x === "string" && x);
  const state = JSON.parse(readFileSync(resolve(dir, "workflow-state.json"), "utf8"));
  const next: Supplement = {
    ...item,
    receipt: {
      decision_id: decision.decision_id,
      source_id: source.id,
      verdict: decision.verdict,
      at: new Date().toISOString(),
      result_paths,
      obsolete_version: obsoleteSupplementVersion(item, state),
    },
  };
  save(dir, next);
  return next;
}

export function supplementTaskContext(dir: string, stage: string): string {
  const state = JSON.parse(readFileSync(resolve(dir, "workflow-state.json"), "utf8"));
  const accepted = listSupplements(dir).filter(x => x.schema === 2 && x.return_stage === stage && x.receipt?.verdict === "accept");
  return accepted.length ? `Supplemental results returned to this gate (not accepted test evidence): ${JSON.stringify(accepted.map(x => ({
    decision: x.decision_id,
    scope: x.scope,
    source: x.receipt!.source_id,
    paths: x.receipt!.result_paths,
    obsolete_version: x.receipt!.obsolete_version || obsoleteSupplementVersion(x, state),
  })))}. Verify these findings against the current approved requirements before using them; an obsolete version must be reassessed. User approval gates still require the user's decision.` : "";
}
