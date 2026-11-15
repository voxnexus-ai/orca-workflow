// Event-based, read-only observations of facts that diverge from the workflow gate.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { listNotifications, ensureNotification, retireNotification } from "./workflow-notification";
import { listSupplements, obsoleteSupplementVersion, type Supplement } from "./workflow-supplement";

export type TaskObservation = { ok: true; items: any[] } | { ok: false; error: string };
export type PullRequestObservation = { ok: true; url?: string; number?: number; state: string; mergeCommit?: string } | { ok: false; error: string };
export type WorkflowConflictContext = {
  run: string; stage: string; gateInstance: string; coordinator: string; held: boolean; beforeMerge: boolean;
  changeRound?: number; changeRevision?: number; approvalRevision?: number;
};
export type WorkflowConflictObservations = {
  tasks?: TaskObservation; pr?: PullRequestObservation;
  excludedTaskIds?: string[];
};
const baselinePath = (dir: string) => resolve(dir, "runner-state-conflict-baselines.json");
const read = (path: string): any => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
const write = (path: string, value: unknown) => {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); renameSync(temp, path);
};
const gateEligible = (context: WorkflowConflictContext) => context.held ||
  ["implementation_approval", "change_proposal", "change_approval"].includes(context.stage);
const oldRevision = (item: Supplement, context: WorkflowConflictContext, state?: any) =>
  item.change_revision !== undefined && (!!state && obsoleteSupplementVersion(item, state) ||
    context.changeRound !== undefined && context.changeRevision !== undefined &&
    (item.change_round !== context.changeRound || item.change_revision !== context.changeRevision));
const gateHash = (context: WorkflowConflictContext) => createHash("sha256").update(context.gateInstance).digest("hex");

function notify(dir: string, context: WorkflowConflictContext, event: string, identity: string, body: string) {
  const key = JSON.stringify(["state_conflict", context.gateInstance, event, identity]);
  return ensureNotification(dir, { run: context.run, key, kind: "state_conflict", body, coordinator: context.coordinator,
    source: { gate_instance: context.gateInstance, event, identity } });
}

/** Observe supplied snapshots and durable supplemental records; never queries or advances external systems. */
export function observeWorkflowStateConflicts(dir: string, context: WorkflowConflictContext, observations: WorkflowConflictObservations) {
  const live = new Set<string>();
  let state: any;
  try { state = read(resolve(dir, "workflow-state.json")); } catch { /* current fields remain sufficient for an open change request */ }
  const snapshot = observations.tasks;
  let supplements: Supplement[] = [], supplementFactsReadable = false;
  if (gateEligible(context)) {
    try { supplements = listSupplements(dir); supplementFactsReadable = true; }
    catch { /* unreadable registration/completion evidence cannot establish or retire conflicts */ }
  }
  const mark = (event: string, identity: string, body: string) => {
    const key = JSON.stringify(["state_conflict", context.gateInstance, event, identity]);
    live.add(key); return notify(dir, context, event, identity, body);
  };
  if (gateEligible(context)) {
    const baselineFile = baselinePath(dir), baselines = read(baselineFile), id = gateHash(context);
    if (validTaskSnapshot(snapshot, context.run) && supplementFactsReadable) {
      const tasks = snapshot.items;
      const registered = new Set(supplements.map(item => item.task));
      const excluded = new Set([...(observations.excludedTaskIds ?? []), ...registered]);
      if (!baselines[id]) {
        baselines[id] = { gate_instance: context.gateInstance, task_ids: tasks.map(task => task.id).sort() };
        write(baselineFile, baselines);
      } else {
        const prior = new Set<string>(baselines[id].task_ids);
        for (const task of tasks) if (!prior.has(task.id) && !excluded.has(task.id)) {
          mark("unregistered_task", task.id,
            `Run ${context.run} is paused at ${context.stage}; native Task ${task.id} appeared after this gate's first successful Task snapshot and has an unknown destination. Register or check where it belongs.`);
        }
      }
      observeSupplements(dir, context, supplements, state, mark);
    } else if (supplementFactsReadable) {
      // Inbox identity is durable evidence even when native Task lookup is unavailable.
      observeSupplements(dir, context, supplements, state, mark);
    }
  }

  if (context.beforeMerge && observations.pr?.ok && observations.pr.state.toUpperCase() === "MERGED") {
    const pr = observations.pr, reference = pr.url ?? `number:${pr.number ?? "unknown"}`;
    // A later read filling in the merge commit is the same event, not a new merge.
    const prior = listNotifications(dir).find(item => item.run_id === context.run && item.kind === "state_conflict" &&
      item.source?.gate_instance === context.gateInstance && item.source?.event === "external_merge" &&
      String(item.source?.identity).startsWith(`${reference}#`));
    const identity = prior?.source?.identity ?? `${reference}#${pr.mergeCommit ?? "unknown-merge"}`;
    mark("external_merge", identity,
      `Run ${context.run} is still at ${context.stage}, before its merge stage, but registered PR ${pr.number ?? pr.url ?? "(unknown)"} is already MERGED${pr.mergeCommit ? ` at ${pr.mergeCommit}` : ""}. The workflow has not recorded the merge; update its delivery and merge records through the normal workflow.`);
  }

  // Failed reads are unknown, so only retire facts from the source that was successfully observed.
  const canRetireTasks = gateEligible(context) && validTaskSnapshot(observations.tasks, context.run) && supplementFactsReadable;
  for (const existing of listNotifications(dir).filter(item => item.run_id === context.run && item.kind === "state_conflict" &&
    ["pending", "received"].includes(item.status))) {
    if (existing.source?.gate_instance !== context.gateInstance) {
      retireNotification(dir, existing.id, "source gate instance ended");
      continue;
    }
    const event = existing.source?.event;
    const canRetirePr = !!observations.pr?.ok && (observations.pr.state.toUpperCase() !== "MERGED" || !!observations.pr.mergeCommit);
    if ((event === "external_merge" && canRetirePr || event !== "external_merge" && canRetireTasks) && !live.has(existing.key))
      retireNotification(dir, existing.id, "observed conflict condition ended");
  }
  return listNotifications(dir).filter(item => item.run_id === context.run && item.kind === "state_conflict" && item.source?.gate_instance === context.gateInstance);
}

function validTaskSnapshot(snapshot: TaskObservation | undefined, run: string): snapshot is { ok: true; items: any[] } {
  return !!snapshot?.ok && Array.isArray(snapshot.items) && snapshot.items.every(task => task?.id && task.run_id === run);
}

function observeSupplements(dir: string, context: WorkflowConflictContext, supplements: Supplement[], state: any, mark: (event: string, identity: string, body: string) => unknown) {
  for (const item of supplements) {
    // Historical records predate explicit identity and revision fields; never infer a conflict from them.
    if (item.schema !== 2) continue;
    const identity = `${item.decision_id}:${item.task}:${item.dispatch}`;
    if (item.status === "completed_pending_receipt") {
      mark("supplement_unreceived", identity,
        `Run ${context.run} is paused at ${context.stage}; registered supplemental Task ${item.task} (${item.decision_id}) has completed but has not been explicitly received. Review it with the supplement receive decision; this does not advance the gate.`);
    }
    const acceptedOrPending = !item.receipt || item.receipt.verdict === "accept";
    if (acceptedOrPending && (item.receipt?.obsolete_version || oldRevision(item, context, state))) {
      const version = `${item.change_round ?? "?"}.${item.change_revision ?? "?"}`;
      mark("supplement_old_revision", `${identity}:revision:${version}`,
        `Run ${context.run} is paused at ${context.stage}; supplemental Task ${item.task} is bound to obsolete change version ${version}${context.approvalRevision ? ` (approval revision ${context.approvalRevision})` : ""}. Its received result belongs to an old version and must be reassessed.`);
    }
  }
}
