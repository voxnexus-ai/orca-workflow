// Receipt of a matter is independent of a terminal transport receipt and its business resolution.
import { isChatCoordinator } from "./workflow-coordinator-identity";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { questionWaitingOnUser } from "./workflow-inbox";
import { acquireDirLock } from "./workflow-run-lock";

export type Notification = {
  schema: 1; id: string; instance_id: string; run_id: string; key: string; kind: string;
  coordinator: string; body: string; source?: any; status: "pending" | "received" | "obsolete" | "fault";
  created_at_ms: number; received_at_ms?: number; received_by?: string; obsolete_reason?: string;
  attempts: Array<{ id: string; text: string; terminal: string; at_ms: number; request_id?: string;
    state: "attempting" | "unknown" | "unsent" | "accepted" | "turn_started"; error?: string }>;
  next_attempt_ms?: number; escalation?: string; last_error?: string;
};
type Input = { run: string; key: string; kind: string; body: string; coordinator: string; source?: any };
// A retry observes the accepted Orca request; it does not submit a new wake.
const REQUEST_OBSERVATION_LIMIT = 1;
const SOURCE_OBSOLETE_REASON = "source automatically handled or routed to user";
const folder = (dir: string) => resolve(dir, "notifications");
const pathOf = (dir: string, id: string) => {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid notification ID");
  return resolve(folder(dir), `${id}.json`);
};
const parse = (path: string): Notification => {
  const record = JSON.parse(readFileSync(path, "utf8"));
  if (record.schema !== 1 || !record.id || !record.run_id || !record.instance_id || !record.key ||
      !["pending", "received", "obsolete"].includes(record.status) || !Array.isArray(record.attempts) || typeof record.body !== "string" || typeof record.coordinator !== "string" ||
      !Number.isFinite(record.created_at_ms) || record.id !== createHash("sha256").update(JSON.stringify([record.run_id, record.key])).digest("hex") ||
      path.split("/").at(-1) !== `${record.id}.json` || record.attempts.some((x: any) => !x?.id || typeof x.text !== "string" ||
        typeof x.terminal !== "string" || !Number.isFinite(x.at_ms) || !["attempting", "unknown", "unsent", "accepted", "turn_started"].includes(x.state))) throw new Error(`invalid notification record: ${path}`);
  return record;
};
function write(dir: string, record: Notification) {
  const path = pathOf(dir, record.id), temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  const fd = openSync(temp, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const directory = openSync(folder(dir), "r"); try { fsyncSync(directory); } finally { closeSync(directory); }
}
function locked<T>(dir: string, id: string, fn: () => T, waitMs = 100): T {
  mkdirSync(folder(dir), { recursive: true });
  let release = acquireDirLock(`${pathOf(dir, id)}.lock`);
  const deadline = Date.now() + waitMs;
  while (!release && Date.now() < deadline) { Bun.sleepSync(5); release = acquireDirLock(`${pathOf(dir, id)}.lock`); }
  if (!release) throw Object.assign(new Error(`notification ${id} is busy; retry the same operation`), { notification_busy: true });
  try { return fn(); } finally { release(); }
}
function binding(dir: string): any {
  const path = resolve(dir, "runner.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
// Read source facts as well as explicit receipt records: a claim can race record creation,
// or a sender may already have selected a batch when the coordinator claims the inbox item.
// Source retirement is durable: a later question transition cannot invalidate that historical fact.
function syncInboxReceipt(dir: string, record: Notification): boolean {
  if (!["pending", "obsolete"].includes(record.status) || record.kind !== "inbox" || !record.source?.message_id) return false;
  if (record.status === "obsolete") return record.obsolete_reason === SOURCE_OBSOLETE_REASON;
  const path = resolve(dir, "inbox", `${createHash("sha256").update(record.source.message_id).digest("hex")}.json`);
  if (!existsSync(path)) return false;
  const entry = JSON.parse(readFileSync(path, "utf8"));
  if (entry.run_id !== record.run_id || entry.id !== record.source.message_id) throw new Error("notification inbox source identity differs");
  const sourceObsolete = !!entry.settled_by_runner || questionWaitingOnUser(dir, entry);
  if (sourceObsolete) { record.status = "obsolete"; record.obsolete_reason = SOURCE_OBSOLETE_REASON; record.escalation = "cancelled_obsolete"; }
  else if (entry.claimed_at) { record.status = "received"; record.received_at_ms = Date.parse(entry.claimed_at); record.received_by = binding(dir)?.coordinator ?? record.coordinator; record.escalation = "cancelled_received"; }
  if (record.status !== "pending") delete record.next_attempt_ms;
  return sourceObsolete;
}
export function ensureNotification(dir: string, input: Input): Notification {
  if (![input.run, input.key, input.kind, input.coordinator].every(x => typeof x === "string" && x.trim())) throw new Error("notification needs Run, stable key, kind and coordinator");
  const id = createHash("sha256").update(JSON.stringify([input.run, input.key])).digest("hex");
  return locked(dir, id, () => {
    const path = pathOf(dir, id);
    if (existsSync(path)) {
      const record = parse(path);
      if (record.run_id !== input.run || record.key !== input.key || record.id !== id) throw new Error("notification identity conflict");
      // Rebinding changes the destination, never the matter's receipt or instance identity.
      record.coordinator = input.coordinator;
      syncInboxReceipt(dir, record); write(dir, record);
      return record;
    }
    const record: Notification = { schema: 1, id, instance_id: randomUUID(), run_id: input.run, key: input.key,
      kind: input.kind, coordinator: input.coordinator, body: input.body, source: input.source,
      status: "pending", created_at_ms: Date.now(), attempts: [] };
    syncInboxReceipt(dir, record); write(dir, record); return record;
  });
}
export function listNotifications(dir: string): Notification[] {
  if (!existsSync(folder(dir))) return [];
  return readdirSync(folder(dir)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
    try { const record = parse(resolve(folder(dir), name)); if (`${record.id}.json` !== name) throw new Error("notification filename differs from identity"); return record; }
    catch (error) { return { schema: 1, id: name.slice(0, -5), instance_id: "invalid", run_id: "unknown", key: name,
      kind: "invalid", coordinator: "unknown", body: "", status: "fault", created_at_ms: 0, attempts: [], last_error: String(error) } as Notification; }
  });
}
export function notificationPending(dir: string, id: string, instanceId?: string): boolean {
  try { const record = parse(pathOf(dir, id)); syncInboxReceipt(dir, record); return record.status === "pending" && (!instanceId || instanceId === record.instance_id); }
  catch { return false; } // Invalid records remain visible via list/status; never authorize a resend.
}
export function acknowledgeNotification(dir: string, input: { run: string; id: string; instance_id: string; coordinator: string }): Notification {
  return locked(dir, input.id, () => {
    const record = parse(pathOf(dir, input.id)), config = binding(dir);
    if (record.run_id !== input.run || record.instance_id !== input.instance_id ||
        input.coordinator !== (config?.coordinator ?? record.coordinator) || config?.orca_run && config.orca_run !== input.run)
      throw new Error("notification acknowledgement Run, instance or bound coordinator differs");
    if (record.kind === "inbox") {
      const before = JSON.stringify(record);
      const sourceObsolete = syncInboxReceipt(dir, record);
      // Retirement is not receipt: persist it before returning, without forging received fields.
      if (sourceObsolete) { if (JSON.stringify(record) !== before) write(dir, record); return record; }
      if (record.received_at_ms === undefined) throw new Error("inbox notification receipt requires claiming the source message first");
      if (JSON.stringify(record) !== before) write(dir, record);
    }
    if (record.status === "obsolete") { if (record.received_at_ms !== undefined) return record; throw new Error("notification is obsolete"); }
    if (record.status === "received") return record;
    record.status = "received"; record.received_by = input.coordinator; record.received_at_ms = Date.now();
    delete record.next_attempt_ms; record.escalation = "cancelled_received";
    write(dir, record); return record;
  }, 1000);
}
export function retireNotification(dir: string, id: string, reason: string): Notification {
  return locked(dir, id, () => {
    const record = parse(pathOf(dir, id));
    if (["pending", "received"].includes(record.status)) { record.status = "obsolete"; record.obsolete_reason = reason; delete record.next_attempt_ms; record.escalation = "cancelled_obsolete"; write(dir, record); }
    return record;
  });
}
// These source facts end with their gate/Run; receipt of independent reports and
// completion notices is deliberately unaffected by a terminal workflow stage.
export function retireInactiveRunNotifications(dir: string, run: string, stage: string) {
  const terminal = ["complete", "cancelled"].includes(stage);
  let mode: any;
  try { mode = JSON.parse(readFileSync(resolve(dir, "runner-mode.json"), "utf8")); } catch { /* unknown mode does not prove a source ended */ }
  for (const record of listNotifications(dir)) {
    if (record.run_id !== run || !["pending", "received"].includes(record.status)) continue;
    const scoped = ["wait", "continuation", "worker_escalation", "runner_stop", "state_conflict"].includes(record.kind);
    const gateEnded = ["wait", "continuation"].includes(record.kind) && record.source?.stage && record.source.stage !== stage;
    const waitReplaced = record.kind === "wait" && record.source?.stage === stage && mode?.mode === "awaiting_decision" &&
      mode.stage === stage && mode.reason !== record.source?.reason;
    if (terminal && scoped || gateEnded || waitReplaced) retireNotification(dir, record.id, terminal ? "source Run ended" : "source gate/wait ended");
  }
}
export function notifyNotification(dir: string, id: string, deps: {
  send: (text: string, requestId?: string, terminal?: string) => { requestId?: string; stages?: string[] } | undefined;
  now?: number; retryMs?: number; mailAvailable?: boolean; onAlert?: (record: Notification) => void;
}): Notification {
  const now = deps.now ?? Date.now(), base = deps.retryMs ?? 300_000;
  if (!Number.isFinite(now) || !Number.isFinite(base) || base <= 0) throw new Error("notification timing must be finite and retry positive");
  const initial = parse(pathOf(dir, id));
  if (initial.status !== "pending") return initial;
  // One pure wake per Run interval, even when many independent sources notify in one poll.
  const release = acquireDirLock(resolve(folder(dir), "wake.lock"));
  if (!release) return parse(pathOf(dir, id));
  try {
    const config = binding(dir), terminal = config?.coordinator ?? initial.coordinator;
    if (config?.orca_run && config.orca_run !== initial.run_id) throw new Error("notification Run differs from binding");
    const wakePath = resolve(folder(dir), "wake-state.json");
    // Damaged scheduling evidence must not cause a fresh request: retain the fault for status.
    const prior = existsSync(wakePath) ? JSON.parse(readFileSync(wakePath, "utf8")) : {};
    if (prior.next_at_ms !== undefined && !Number.isFinite(prior.next_at_ms)) throw new Error("invalid notification wake schedule");
    if (now < (prior.next_at_ms ?? 0)) return parse(pathOf(dir, id));
    const due = listNotifications(dir).filter(x => x.status === "pending" && x.run_id === initial.run_id && now >= (x.next_attempt_ms ?? 0));
    if (!due.length) return parse(pathOf(dir, id));
    const sameMatters = Array.isArray(prior.matter_ids) && prior.matter_ids.some((matterId: string) => notificationPending(dir, matterId));
    const retry = sameMatters && prior.request_id && prior.terminal === terminal &&
      ["unknown", "accepted", "attempting"].includes(prior.state) && Number(prior.observations ?? 0) < REQUEST_OBSERVATION_LIMIT;
    const text = retry ? prior.text : `[workflow notification] Run ${initial.run_id}. ` +
      `Read pending durable matters in ${folder(dir)}; received/obsolete matters need no repeated acknowledgement. ` +
      `For inbox matters first claim the original source.message_id with bun ${resolve(import.meta.dir, "workflow-coordinator.ts")} claim --run-dir ${JSON.stringify(dir)} --id <source.message_id>. For other pending matters confirm receipt with bun ${resolve(import.meta.dir, "workflow-runner.ts")} notification-ack --run-dir ${JSON.stringify(dir)} --id <record.id> --instance <record.instance_id> --coordinator ${terminal}. ` +
      `Receipt does not resolve the business matter. Read current Run facts before acting; this wake authorizes no approval, merge, dispatch or retry of external actions.`;
    const sendRequestId = retry ? prior.request_id : isChatCoordinator(terminal) ? randomUUID() : undefined;
    const wake = { terminal, text, matter_ids: due.map(x => x.id), state: "attempting",
      observations: retry ? Number(prior.observations ?? 0) + 1 : 0, next_at_ms: now + Math.min(1_800_000, base),
      ...(sendRequestId ? { request_id: sendRequestId } : {}) };
    const saveWake = (value: any) => {
      const temp = `${wakePath}.${randomUUID()}.tmp`; writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
      const fd = openSync(temp, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } renameSync(temp, wakePath);
    };
    saveWake(wake);
    const attempts: Array<{ id: string; attempt: string }> = [];
    for (const matter of due) locked(dir, matter.id, () => {
      const record = parse(pathOf(dir, matter.id));
      syncInboxReceipt(dir, record);
      if (record.status !== "pending") { write(dir, record); return; }
      record.coordinator = terminal;
      const attempt: Notification["attempts"][number] = { id: randomUUID(), text, terminal, at_ms: now, state: "attempting",
        ...(sendRequestId ? { request_id: sendRequestId } : {}) };
      record.attempts.push(attempt);
      record.next_attempt_ms = now + Math.min(1_800_000, base * 2 ** Math.min(record.attempts.length - 1, 10));
      if (!deps.mailAvailable) record.escalation = "unavailable_no_mail";
      else if (!["queued", "cancelled_received", "cancelled_obsolete"].includes(record.escalation ?? "")) record.escalation = "pending";
      write(dir, record); attempts.push({ id: record.id, attempt: attempt.id });
    });
    if (!attempts.length) return parse(pathOf(dir, id));
    let receipt: ReturnType<typeof deps.send>, error: any;
    try { receipt = deps.send(text, sendRequestId, terminal); }
    catch (caught) { error = caught; }
    const state = receipt?.stages?.includes("turn_started") ? "turn_started" : receipt?.stages?.includes("input_accepted") ? "accepted" : error?.orca_not_sent ? "unsent" : "unknown";
    const requestId = sendRequestId ?? receipt?.requestId;
    saveWake({ ...wake, state, ...(requestId ? { request_id: requestId } : {}) });
    for (const item of attempts) locked(dir, item.id, () => {
      const record = parse(pathOf(dir, item.id)), attempt = record.attempts.find(x => x.id === item.attempt)!;
      if (requestId) attempt.request_id = requestId;
      attempt.state = state;
      if (error) { attempt.error = String(error).slice(0, 500); record.last_error = attempt.error; }
      else if (state === "unknown") record.last_error = "terminal transport result unknown";
      else delete record.last_error;
      // Transport writeback never overwrites a concurrent explicit receipt.
      write(dir, record);
    });
    // Claim the queue operation under the record lock, then release it before invoking
    // a child CLI. Queue identity and mail claim validation cancel a receipt race safely.
    for (const item of attempts) if (deps.mailAvailable && deps.onAlert) {
      const alert = locked(dir, item.id, () => {
        const record = parse(pathOf(dir, item.id));
        syncInboxReceipt(dir, record);
        if (record.status !== "pending") { write(dir, record); return undefined; }
        if (record.escalation === "queued" || now - record.attempts[0].at_ms < 300_000) return undefined;
        record.escalation = "attempting"; write(dir, record); return record;
      });
      if (!alert || !notificationPending(dir, alert.id, alert.instance_id)) continue;
      let failure: unknown;
      try { deps.onAlert(alert); } catch (error) { failure = error; }
      locked(dir, item.id, () => {
        const record = parse(pathOf(dir, item.id));
        if (record.status !== "pending") return; // receipt cancels queue result writeback
        record.escalation = failure ? "failed" : "queued";
        if (failure) record.last_error = `fallback queue failed: ${String(failure).slice(0, 300)}`;
        write(dir, record);
      });
    }
    return parse(pathOf(dir, id));
  } finally { release(); }
}
