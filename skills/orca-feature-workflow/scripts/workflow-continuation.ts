// A derived continuation gap, not a second task/decision store. Inbox settlement does
// not settle the gate. This observer only reads workflow facts and sends an advisory.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ensureNotification, listNotifications, notifyNotification, retireNotification } from "./workflow-notification";
import { listInbox } from "./workflow-inbox";
import { allCoordinatorDecisions, workflowStateVersion } from "./workflow-coordinator";

type Context = { run: string; stage: string; reason: string; notification?: { status?: string; received_at_ms?: number } };
type Receipt = { requestId?: string; stages?: string[] };
type Dependencies = { now: () => number; graceMs: number; retryMs: number; tasks: () => any[]; notify: (text: string, requestId?: string) => Receipt };
const read = (path: string): any => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
const instant = (value: unknown) => {
  const text = typeof value === "string" ? value : "";
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text) ? text.replace(" ", "T") + "Z" : text);
};
const legalReasons = new Set(["approval", "user_reply", "coordinator_hold", "stage_pause", "github_read_unavailable", "package_wait",
  "dispatch_turn_unconfirmed", "dispatch_bootstrap_unready", "quota_switch_unconfirmed", "merge_action_authorization"]);
function legalWait(dir: string, context: Context) {
  const state = read(resolve(dir, "workflow-state.json"));
  if (!state || state.stage !== context.stage || ["complete", "cancelled"].includes(state.stage)) return true;
  // A rejected continuation is new evidence; a prior stage_pause notice does not resolve it.
  const version = workflowStateVersion(dir);
  const rejected = allCoordinatorDecisions(dir).some(x => x.status === "rejected" &&
    (x.rejected_state_version ?? x.expected_state_version) === version);
  if (legalReasons.has(context.reason) && !(context.reason === "stage_pause" && state.stage === "blocked" && rejected)) return true;
  if (read(resolve(dir, "coordinator-hold.json"))?.reason?.trim()) return true;
  if (read(resolve(dir, "runner-park.json"))?.status === "parked") return true;
  // Only a recorded question actually routed to the user is a legal user wait.
  for (const folder of ["coordinator-questions", "questions"]) {
    const path = resolve(dir, folder);
    if (!existsSync(path)) continue;
    for (const name of readdirSync(path).filter((name: string) => name.endsWith(".json"))) {
      const q = read(resolve(path, name));
      if (q?.stage === context.stage && (!q.run_id || q.run_id === context.run) && ["awaiting_user", "orphaned"].includes(q.status) &&
          (folder === "coordinator-questions" || q.route === "user")) return true;
    }
  }
  return false;
}
export function readContinuationTasks(dir: string, run: string, ade: string): any[] {
  const result = spawnSync(ade, ["orchestration", "task-list", "--run", run, "--json"], { cwd: dir, encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error("continuation check could not read native Tasks");
  const data = JSON.parse(result.stdout);
  if (!data.ok || !Array.isArray(data.result?.tasks)) throw new Error("continuation check has no native Task snapshot");
  return data.result.tasks;
}
export function checkContinuation(dir: string, context: Context, deps: Dependencies) {
  if (!Number.isFinite(deps.graceMs) || deps.graceMs <= 0 || !Number.isFinite(deps.retryMs) || deps.retryMs <= 0) throw new Error("continuation grace/retry must be finite positive durations");
  const path = resolve(dir, "runner-continuation-notice.json"), previous = read(path), now = deps.now();
  const version = createHash("sha256").update(JSON.stringify([context.run, context.stage, context.reason, workflowStateVersion(dir)])).digest("hex");
  const write = (record: any) => {
    if (JSON.stringify(record) === JSON.stringify(read(path))) return record;
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 }); renameSync(temp, path); return record;
  };
  const retireIncident = (record: any, why: string) => {
    if (!record) return;
    for (const notice of listNotifications(dir).filter(x => x.kind === "continuation" && x.run_id === context.run &&
      (record.incident_id ? x.source?.incident_id === record.incident_id || record.legacy_notice_ids?.includes(x.id) : x.source?.stage === record.stage)))
      retireNotification(dir, notice.id, why);
  };
  const covered = (why: string, record = previous) => {
    retireIncident(record, why);
    return record ? write({ ...record, covered: true, coverage: why }) : undefined;
  };
  if (legalWait(dir, context)) return covered("legitimate wait or ended gate");
  const pending = read(resolve(dir, "runner-pending.json"));
  const state = read(resolve(dir, "workflow-state.json"));
  const entered = pending?.stage === context.stage && Number.isFinite(instant(pending.sent_at)) ? instant(pending.sent_at)
    : [...(state.history ?? [])].reverse().find((x: any) => x.to === context.stage)?.at;
  const since = typeof entered === "number" ? entered : Number.isFinite(instant(entered)) ? instant(entered) : 0;
  const sources = listInbox(dir).filter(x => x.run_id === context.run && x.type === "worker_done" && x.task_id && x.dispatch_id &&
    x.settled_by_runner !== "accepted-task" && x.resolution_id !== "runner:accepted-task" && instant(x.received_at) >= since);
  const rejected = allCoordinatorDecisions(dir).filter(x => x.status === "rejected" &&
    (x.rejected_state_version ?? x.expected_state_version) === workflowStateVersion(dir) && Number.isFinite(instant(x.settled_at)));
  if (!sources.length && !rejected.length) return covered("no unaccepted completion or rejection evidence");
  // No manual registration is needed: resolved/archived messages remain evidence.
  const fresh = !previous || previous.version !== version || previous.covered;
  const sourceTime = Math.max(...sources.map(x => instant(x.received_at)), ...rejected.map(x => instant(x.settled_at)));
  const record: any = fresh ? { run: context.run, stage: context.stage, reason: context.reason, version, generation: (previous?.generation ?? 0) + 1,
    pending_since: previous ? now : Math.min(now, sourceTime), covered: false,
    incident_id: previous && !previous.covered ? previous.incident_id ?? randomUUID() : randomUUID(), prior_covering_tasks: previous?.covering_tasks ?? previous?.prior_covering_tasks } : { ...previous };
  record.incident_id ??= randomUUID();
  const notifiedAt = context.notification?.status === "received" && Number.isFinite(context.notification.received_at_ms) ? Number(context.notification.received_at_ms) : 0;
  record.pending_since = Math.max(record.pending_since, Math.min(now, sourceTime), Math.min(now, notifiedAt));
  record.sources = sources.map(x => ({ id: x.id, task: x.task_id, dispatch: x.dispatch_id, claimed_at: x.claimed_at,
    resolved_at: x.resolved_at, resolution_id: x.resolution_id }));
  record.pending_task = pending?.stage === context.stage ? pending.task : undefined;
  const legacyIds = new Set<string>(record.legacy_notice_ids ?? previous?.legacy_notice_ids ?? []);
  for (const notice of listNotifications(dir).filter(x => x.kind === "continuation" && x.run_id === context.run && !x.source?.incident_id)) {
    let key: any;
    try { key = JSON.parse(notice.key); } catch { /* the recorded pointer still identifies an old notice */ }
    if (notice.id === previous?.notice?.id || Array.isArray(key) && key[0] === "continuation" &&
        key[1] === context.stage && key[2] === context.reason && key[3] === record.pending_task) legacyIds.add(notice.id);
  }
  record.legacy_notice_ids = [...legacyIds];
  // Persist the incident before creating or attempting its notification. Unknown transport
  // and a crash between the two stores must recover this same identity.
  write(record);
  const snapshot = () => {
    const tasks = deps.tasks();
    if (!Array.isArray(tasks) || tasks.some(t => !t?.id || t.run_id !== context.run)) throw new Error("native Task identities could not be verified");
    if (tasks.some(t => !["created", "draft", "dispatched", "running", "in_progress", "completed", "failed", "blocked", "cancelled"].includes(t.status)))
      throw new Error("native Task status is unknown; no absence of execution can be inferred");
    const active = tasks.filter(t => ["dispatched", "running", "in_progress"].includes(t.status));
    if (active.length) {
      // An active supplemental Task need not be the main pending Task.
      if (active.some(t => !t.dispatch_id || !t.assignee_handle)) throw new Error("active Task dispatch identity is unknown");
      return { active, tasks };
    }
    // Native settlement clears the active dispatch; durable inbox provenance remains.
    // A nonempty current dispatch must still agree, so an old retry is not conflated.
    if (sources.some(s => !tasks.some(t => t.id === s.task_id && (!t.dispatch_id || t.dispatch_id === s.dispatch_id) && ["completed", "failed", "blocked"].includes(t.status))))
      throw new Error("completion evidence is absent from the native Task snapshot");
    return { active, tasks };
  };
  // An unclaimed result belongs to the original pending notification. A handled
  // result with an unresolved gate is new flow evidence, not another delivery retry.
  if (!rejected.length && context.notification?.status === "pending" && !sources.some(x => x.claimed_at && !x.settled_by_runner)) return write({ ...record, original_notice_pending: true });
  delete record.original_notice_pending;
  // Grace is an anomaly-processing allowance, not a coordinator notification interval.
  if (now - record.pending_since < deps.graceMs) return write(record);
  let current;
  try { current = snapshot(); } catch (error) { return write({ ...record, snapshot_error: String(error) }); }
  if (current.active.length) {
    return covered("native work in progress", { ...record, covering_tasks: current.active.map(t => t.id) });
  }
  delete record.snapshot_error;
  const latestCompletion = Math.max(0, ...current.tasks.map(t => instant(t.completed_at)).filter(Number.isFinite));
  if (latestCompletion > record.pending_since) record.pending_since = Math.min(now, latestCompletion);
  if (now - record.pending_since < deps.graceMs) return write(record);
  const notice = record.notice;
  // Recheck a possible new execution/hold before sending an advisory. Never act on the gate.
  if (version !== createHash("sha256").update(JSON.stringify([context.run, context.stage, context.reason, workflowStateVersion(dir)])).digest("hex") || legalWait(dir, context))
    return covered("gate changed during check", record);
  try { if (snapshot().active.length) return covered("native work started during check", record); }
  catch (error) { return write({ ...record, snapshot_error: String(error) }); }
  if (version !== createHash("sha256").update(JSON.stringify([context.run, context.stage, context.reason, workflowStateVersion(dir)])).digest("hex") || legalWait(dir, context))
    return covered("gate changed during final snapshot", record);
  const decisions = allCoordinatorDecisions(dir).filter(x => (x.rejected_state_version ?? x.expected_state_version) === workflowStateVersion(dir)).map(x => ({ id: x.decision_id, action: x.action, status: x.status, reason: x.result_reason }));
  const text = notice?.text ?? `[workflow continuation anomaly] Run ${context.run}, gate ${context.stage}/${context.reason}, version ${version}. ` +
    `Completion or rejected-decision evidence has no observed execution or legitimate wait after the processing grace. Main pending Task: ${record.pending_task ?? "none"}. ` +
    `Sources (${record.sources.length}, latest 10; claim/archive handle messages, not the gate): ${JSON.stringify(record.sources.slice(-10))}. Decisions (latest 10): ${JSON.stringify(decisions.slice(-10))}. ` +
    `Read ${dir} and record a real continuation, an explicit user question, a reasoned hold/external wait, or gate completion. Recheck current facts first. ` +
    `Do not redispatch editing, retry unknown external actions, approve or skip acceptance merely because of this advisory.`;
  const config = read(resolve(dir, "runner.json"));
  // Identity comes from business evidence, never from elapsed grace, polling generations or
  // claim/archive timestamps. A newly observed execution may create a genuinely new gap.
  const facts = [context.stage, context.reason, record.pending_task, sources.map(x => x.id).sort(),
    rejected.map(x => x.decision_id).sort(), previous?.covering_tasks ?? record.prior_covering_tasks ?? []];
  const legacyKey = JSON.stringify(["continuation", ...facts]);
  const legacy = listNotifications(dir).find(x => legacyIds.has(x.id) && x.key === legacyKey && ["pending", "received"].includes(x.status));
  // Preserve a real old receipt when the underlying facts are unchanged; migration itself
  // is not a new incident. Its ID remains associated for a later covered retirement.
  const key = legacy ? legacy.key : JSON.stringify(["continuation", record.incident_id, ...facts]);
  const matter = ensureNotification(dir, { run: context.run, key, kind: "continuation", body: text,
    coordinator: config?.coordinator ?? "coordinator", source: { stage: context.stage, incident_id: record.incident_id, sources: record.sources } });
  const result = notifyNotification(dir, matter.id, { now, retryMs: deps.retryMs, mailAvailable: !!config?.mail_to,
    send: (wake, requestId) => deps.notify(wake, requestId) });
  record.notice = { id: matter.id, instance_id: matter.instance_id, status: result.status, at: now, text: matter.body };
  record.prior_covering_tasks = previous?.covering_tasks ?? record.prior_covering_tasks;
  return write(record);
}
