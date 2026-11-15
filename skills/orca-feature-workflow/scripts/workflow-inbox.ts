// The Orca delivery acknowledgement is separate from the coordinator's decision.
import { randomUUID, createHash } from "node:crypto";
import { callOrca } from "./workflow-orca-call";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { acquireDirLock } from "./workflow-run-lock";

export type InboxStatus = "received" | "claimed" | "resolved";
export type InboxEntry = {
  id: string;
  run_id: string;
  task_id?: string;
  dispatch_id?: string;
  type: string;
  from?: string;
  raw: Record<string, unknown>;
  received_at: string;
  claimed_at?: string;
  resolved_at?: string;
  resolution_id?: string;
  // Set when the runner filed the message itself; kept when a coordinator decision on it replaces resolution_id.
  settled_by_runner?: string;
};

const inboxDir = (runDir: string) => resolve(runDir, "inbox");
const entryPath = (runDir: string, id: string) => resolve(inboxDir(runDir), `${createHash("sha256").update(id).digest("hex")}.json`);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function orca(ade: string, args: string[]) {
  return callOrca(ade, args, args[1] === "check" && !args.includes("--ack"));
}

function payloadOf(message: any): any {
  if (typeof message.payload !== "string") return message.payload ?? {};
  try { return JSON.parse(message.payload); } catch { return {}; }
}

export function persistMessage(runDir: string, runId: string, message: any): InboxEntry {
  if (!message || typeof message.id !== "string" || !message.id || typeof message.type !== "string") throw new Error("Orca message lacks ID or type");
  if (message.run_id && message.run_id !== runId) throw new Error(`Orca message ${message.id} belongs to another Run`);
  const path = entryPath(runDir, message.id);
  if (existsSync(path)) {
    const stored = read(path) as InboxEntry;
    if (stored.id !== message.id || stored.run_id !== runId) throw new Error(`stored Orca message ${message.id} differs from delivery`);
    return stored;
  }
  const payload = payloadOf(message);
  const entry: InboxEntry = {
    id: message.id, run_id: runId,
    ...(typeof payload.taskId === "string" ? { task_id: payload.taskId } : {}),
    ...(typeof payload.dispatchId === "string" ? { dispatch_id: payload.dispatchId } : {}),
    type: message.type,
    ...(typeof message.from_handle === "string" ? { from: message.from_handle } : {}),
    raw: message,
    received_at: new Date().toISOString(),
  };
  const directory = inboxDir(runDir);
  mkdirSync(directory, { recursive: true });
  const temp = resolve(directory, `.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, JSON.stringify(entry, null, 2) + "\n");
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    try { linkSync(temp, path); } catch (error: any) { if (error.code !== "EEXIST") throw error; }
    const dirFd = openSync(directory, "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
  const stored = read(path) as InboxEntry;
  if (stored.id !== message.id || stored.run_id !== runId) throw new Error(`stored Orca message ${message.id} differs from delivery`);
  return stored;
}

export function listInbox(runDir: string, status?: InboxStatus): InboxEntry[] {
  const directory = inboxDir(runDir);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    .flatMap(name => {
      try {
        const entry = read(resolve(directory, name)) as InboxEntry;
        if (!entry?.id || !entry.run_id || !entry.received_at) throw new Error("missing inbox identity");
        return [entry];
      } catch (error) {
        console.error(JSON.stringify({ event: "inbox_entry_invalid", file: name, error: String(error).slice(0, 200) }));
        return [];
      }
    })
    .filter(entry => !status || status === "received" && !entry.claimed_at || status === "claimed" && !!entry.claimed_at && !entry.resolved_at || status === "resolved" && !!entry.resolved_at)
    .sort((a, b) => a.received_at.localeCompare(b.received_at) || a.id.localeCompare(b.id));
}

export class InboxEntryBusyError extends Error {
  constructor(id: string) { super(`Orca message ${id} is being handled by another process`); }
}

function updateEntry(runDir: string, id: string, update: (entry: InboxEntry) => InboxEntry): InboxEntry {
  const path = entryPath(runDir, id);
  const release = acquireDirLock(`${path}.lock`);
  if (!release) throw new InboxEntryBusyError(id);
  try {
    if (!existsSync(path)) throw new Error(`unknown Orca message ${id}`);
    const current = read(path) as InboxEntry;
    if (current.id !== id) throw new Error(`stored Orca message ${id} differs from requested ID`);
    const next = update(current);
    if (next === current) return current;
    const temp = resolve(inboxDir(runDir), `.${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(temp, "wx", 0o600);
      writeSync(fd, JSON.stringify(next, null, 2) + "\n");
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      renameSync(temp, path);
      const dirFd = openSync(inboxDir(runDir), "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(temp)) unlinkSync(temp);
    }
    return next;
  } finally { release(); }
}

// Progress reports (heartbeats, with or without a body) ask nothing of the coordinator: the runner files them itself and
// they stay readable under "resolved". Everything else is told: "status" is also Orca's default type for a message
// sent without one, so it may carry anything.
export const isProgressReport = (entry: Pick<InboxEntry, "type">) => entry.type === "heartbeat";

// What the coordinator is told about. A worker's done report is given a moment first, since the runner
// usually accepts that Task's hand-in in the same round and settles the report itself.
// This is current notification eligibility, not settlement: stage/pending/dispatch changes
// can temporarily hide received IDs. Notice receipts and fallback alerts must use raw received IDs.
const DONE_REPORT_GRACE_MS = 120_000;
export function inboxToTell(runDir: string, now = Date.now()): InboxEntry[] {
  return listInbox(runDir, "received").filter(entry => !isProgressReport(entry) &&
    !(entry.type === "worker_done" && now - Date.parse(entry.received_at) < DONE_REPORT_GRACE_MS && !deliveryCompletion(runDir, entry)) &&
    !questionWaitingOnUser(runDir, entry));
}

// Durable user routing is different from temporary grace: these questions no longer ask the
// coordinator to act. Keep other received IDs (not bare heartbeats) while delivery eligibility is hidden.
export function inboxNoticeOutstanding(runDir: string): InboxEntry[] {
  return listInbox(runDir, "received").filter(entry => !isProgressReport(entry) && !questionWaitingOnUser(runDir, entry));
}

// Delivery must reach the coordinator before external verification. Only the current dispatch
// qualifies; an old retry's completion cannot announce the new Task's hand-in.
function deliveryCompletion(runDir: string, entry: InboxEntry): boolean {
  if (entry.type !== "worker_done" || !entry.task_id || !entry.dispatch_id) return false;
  try {
    const config = read(resolve(runDir, "runner.json")), state = read(resolve(runDir, "workflow-state.json"));
    const pending = read(resolve(runDir, "runner-pending.json"));
    if (entry.run_id !== config.orca_run || pending.accepted || pending.stage !== state.stage ||
        !["create_pr", "report"].includes(pending.stage) || pending.task !== entry.task_id || !pending.dispatch_receipt) return false;
    return read(pending.dispatch_receipt).dispatch === entry.dispatch_id;
  } catch { return false; }
}

export function questionWaitingOnUser(runDir: string, entry: InboxEntry): boolean {
  if (entry.type !== "question" || !/^msg_[A-Za-z0-9_-]+$/.test(entry.id)) return false;
  try {
    const question = read(resolve(runDir, "questions", `${entry.id}.json`));
    return question.id === entry.id && question.run_id === entry.run_id &&
      question.task_id === entry.task_id && question.dispatch_id === entry.dispatch_id &&
      question.route === "user" && ["awaiting_user", "orphaned", "answered", "answered_late"].includes(question.status);
  } catch { return false; } // No confirmed user routing: the coordinator still needs to look.
}

// A message the runner itself asked for or has already acted on: taken and settled without the coordinator.
// It stays in the inbox, listed under "resolved", with who settled it and why.
export function settleByRunner(runDir: string, id: string, why: string): InboxEntry {
  return updateEntry(runDir, id, entry => {
    if (entry.claimed_at || entry.resolved_at) return entry;
    const at = new Date().toISOString();
    return { ...entry, claimed_at: at, resolved_at: at, resolution_id: `runner:${why}`, settled_by_runner: why };
  });
}

export function claimInboxEntry(runDir: string, id: string): InboxEntry {
  return updateEntry(runDir, id, entry => entry.claimed_at ? entry : { ...entry, claimed_at: new Date().toISOString() });
}

export function resolveInboxEntry(runDir: string, id: string, decisionId?: string): InboxEntry {
  return updateEntry(runDir, id, entry => {
    if (!entry.claimed_at) throw new Error(`Orca message ${id} has not been claimed`);
    if (entry.resolved_at) {
      // The runner's own filing gives way to a coordinator decision made on the message afterwards.
      if (decisionId && entry.resolution_id?.startsWith("runner:")) return { ...entry, resolution_id: decisionId, resolved_at: new Date().toISOString() };
      if (decisionId && entry.resolution_id !== decisionId) throw new Error(`Orca message ${id} was resolved by another decision`);
      return entry;
    }
    return { ...entry, resolved_at: new Date().toISOString(), ...(decisionId ? { resolution_id: decisionId } : {}) };
  });
}

export function receiveRunMessages(runDir: string, ade = process.env.ORCA_ADE_BIN || "orca-ide"): InboxEntry[] {
  const config = read(resolve(runDir, "runner.json"));
  const args = ["orchestration", "check", "--terminal", config.coordinator, "--run", config.orca_run];
  const batch = orca(ade, args);
  const messages: any[] = batch.messages ?? [];
  if (!messages.length) return [];
  if (!batch.deliveryId) throw new Error("Orca delivery lacks acknowledgement ID");
  const entries = messages.map(message => {
    if (message?.run_id && message.run_id !== config.orca_run)
      throw new Error(`Orca message ${message.id ?? "without ID"} belongs to another Run`);
    if (message && typeof message.id === "string" && message.id && typeof message.type === "string")
      return persistMessage(runDir, config.orca_run, message);
    // Only a missing message identity can be represented safely as an error entry. A Run mismatch,
    // stored-ID conflict, or disk failure must leave the Orca delivery unacknowledged.
    const raw = JSON.stringify(message) ?? String(message);
    return persistMessage(runDir, config.orca_run, { id: `invalid:${createHash("sha256").update(raw).digest("hex")}`,
      type: "error", body: "Orca message lacks ID or type; inspect original delivery",
      payload: { original: message, error: "Orca message lacks ID or type" } });
  });
  orca(ade, [...args, "--ack", batch.deliveryId, "--peek"]);
  return entries;
}
