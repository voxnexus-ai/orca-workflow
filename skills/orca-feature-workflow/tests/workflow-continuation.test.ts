import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listNotifications, acknowledgeNotification } from "../scripts/workflow-notification";
import { checkContinuation } from "../scripts/workflow-continuation";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "continuation-gap-"));
  const put = (name: string, value: any) => { const path = join(dir, name); mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
  put("runner.json", { orca_run: "native_run", coordinator: "coordinator" });
  put("workflow-state.json", { run_id: "state_run", stage: "verify", history: [] });
  put("runner-pending.json", { stage: "verify", task: "main_qa", sent_at: new Date(0).toISOString() });
  put("inbox/" + createHash("sha256").update("done").digest("hex") + ".json", { id: "done", run_id: "native_run", task_id: "extra", dispatch_id: "dispatch_extra", type: "worker_done", raw: {}, received_at: new Date(1000).toISOString(), claimed_at: new Date(1010).toISOString(), resolved_at: new Date(1020).toISOString(), resolution_id: "archive" });
  let now = 1000;
  let tasks: any[] = [{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: "dispatch_extra", completed_at: new Date(1000).toISOString() }];
  const sent: any[] = [];
  const context = { run: "native_run", stage: "verify", reason: "evidence_gap" };
  const deps = { now: () => now, graceMs: 100, retryMs: 20, tasks: () => tasks,
    notify: (text: string, requestId?: string) => { sent.push({ text, requestId }); return { requestId: "receipt", stages: ["turn_started"] }; } };
  return { dir, put, sent, context, deps, time: (n: number) => { now = n; }, tasks: (value: any[]) => { tasks = value; } };
}
function detail(f: ReturnType<typeof setup>) { return listNotifications(f.dir).find(x => x.kind === "continuation")!.body; }
function ackAll(f: ReturnType<typeof setup>) { for (const record of listNotifications(f.dir).filter(x => x.status === "pending")) acknowledgeNotification(f.dir, { run: f.context.run, id: record.id, instance_id: record.instance_id, coordinator: "coordinator" }); }
test("an archived supplemental completion still exposes an unresolved main gate after grace", () => {
  const f = setup(); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
  f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  expect(f.sent).toHaveLength(1); expect(detail(f)).toContain("done"); expect(detail(f)).toContain("main_qa");
  expect(detail(f)).toContain("archive");
});
for (const reason of ["approval", "user_reply", "coordinator_hold", "github_read_unavailable"]) test(`legal ${reason} waiting never nudges the coordinator`, () => {
  const f = setup(); f.time(10000); checkContinuation(f.dir, { ...f.context, reason }, f.deps); expect(f.sent).toHaveLength(0);
});
test("active native supplemental work outside main pending is a legal continuation", () => {
  const f = setup(); f.time(10000); f.tasks([{ id: "extra", run_id: "native_run", status: "dispatched", dispatch_id: "dispatch_extra", assignee_handle: "worker" }]);
  checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
});
test("a real user question and a reasoned coordinator hold suppress false alarms", () => {
  for (const name of ["coordinator-questions/q.json", "coordinator-hold.json"]) {
    const f = setup(); f.time(10000);
    f.put(name, name.includes("questions") ? { stage: "verify", status: "awaiting_user", text: "choose" } : { reason: "waiting for an external condition" });
    checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
  }
});
test("archive or claim cannot reset grace, dedupe or the incident across restart", () => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  ackAll(f); f.time(20000); checkContinuation(f.dir, f.context, { ...f.deps }); checkContinuation(f.dir, f.context, f.deps);
  expect(f.sent).toHaveLength(1);
});
test("progress creates coverage, and new completed work starts a fresh grace before another incident", () => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  f.tasks([{ id: "next", run_id: "native_run", status: "dispatched", dispatch_id: "d_next", assignee_handle: "worker" }]); f.time(1200); checkContinuation(f.dir, f.context, f.deps);
  f.tasks([{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: "dispatch_extra" }]); f.time(1300); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
  f.time(1401); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(2);
});
test("state changes retire the old incident rather than immediately re-alerting on archived results", () => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  f.put("workflow-state.json", { run_id: "state_run", stage: "verify", history: [{ at: "new" }] });
  f.time(1200); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
});
test("a receipt retry retains exactly the old payload, without a fresh prompt", () => {
  const f = setup(); let count = 0;
  const deps = { ...f.deps, notify: (text: string, requestId?: string) => { f.sent.push({ text, requestId }); return { requestId: "same", stages: [++count === 1 ? "input_accepted" : "turn_started"] }; } };
  f.time(1101); checkContinuation(f.dir, f.context, deps); f.time(1150); checkContinuation(f.dir, f.context, deps);
  expect(f.sent).toHaveLength(2); expect(f.sent[1].requestId).toBe("same"); expect(f.sent[1].text).toBe(f.sent[0].text);
  ackAll(f); f.time(9999); checkContinuation(f.dir, f.context, deps); expect(f.sent).toHaveLength(2);
});
test("unknown notification delivery retries only pure wake without business action", () => {
  const f = setup(); const deps = { ...f.deps, notify: () => { f.sent.push("attempt"); throw new Error("unknown transport result"); } };
  f.time(1101); checkContinuation(f.dir, f.context, deps); f.time(99999); checkContinuation(f.dir, f.context, deps);
  expect(f.sent).toHaveLength(2);
  expect(listNotifications(f.dir)[0].attempts[0].state).toBe("unknown");
  expect(JSON.parse(readFileSync(join(f.dir, "runner-continuation-notice.json"), "utf8")).notice.status).toBe("pending");
});
test("incomplete task evidence does not prove absence of active work", () => {
  const f = setup(); f.time(10000); f.tasks([]); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
});
test("a task dispatched during the final snapshot cancels a prepared incident", () => {
  const f = setup(); f.time(1101); let calls = 0;
  const deps = { ...f.deps, tasks: () => ++calls === 1 ? [{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: "dispatch_extra" }] : [{ id: "new", run_id: "native_run", status: "dispatched", dispatch_id: "new_dispatch", assignee_handle: "worker" }] };
  checkContinuation(f.dir, f.context, deps); expect(f.sent).toHaveLength(0);
});

test("a later supplemental report is not hidden just because its Task was once accepted", () => {
  const f = setup(); f.put("accepted-tasks.json", ["extra"]); f.time(1101);
  checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
});
test("a completion already accepted and settled by the runner needs no continuation alert", () => {
  const f = setup(), path = "inbox/" + createHash("sha256").update("done").digest("hex") + ".json";
  f.put(path, { ...JSON.parse(readFileSync(join(f.dir, path), "utf8")), settled_by_runner: "accepted-task", resolution_id: "runner:accepted-task" });
  f.time(10000); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
});
test("a definitely unsent advisory may retry, but a crash before receipt cannot duplicate it", () => {
  const f = setup(); let first = true;
  const deps = { ...f.deps, notify: (text: string) => { f.sent.push(text); if (first) { first = false; throw Object.assign(new Error("not sent"), { orca_not_sent: true }); } return { stages: ["turn_started"] }; } };
  f.time(1101); checkContinuation(f.dir, f.context, deps); f.time(1150); checkContinuation(f.dir, f.context, deps);
  expect(f.sent).toHaveLength(2); ackAll(f); f.time(10000); checkContinuation(f.dir, f.context, deps); expect(f.sent).toHaveLength(2);
  const g = setup(); g.time(1101); checkContinuation(g.dir, g.context, g.deps);
  const path = join(g.dir, "runner-continuation-notice.json"), record = JSON.parse(readFileSync(path, "utf8"));
  record.notice = { status: "attempting", text: "may already be queued", at: 1101 }; writeFileSync(path, JSON.stringify(record));
  g.time(10000); checkContinuation(g.dir, g.context, g.deps); expect(g.sent).toHaveLength(2);
  expect(g.sent[1].text).not.toContain("may already be queued");
});

test("settled native Tasks can clear dispatch_id while the durable inbox retains dispatch evidence", () => {
  const f = setup(); f.tasks([{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: null }]);
  f.time(1101); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
});

test("a genuine stage transition retires old completion evidence, including after restart", () => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
  f.put("workflow-state.json", { run_id: "state_run", stage: "next_gate", history: [{ to: "next_gate", at: new Date(1200).toISOString() }] });
  f.time(10000); checkContinuation(f.dir, { ...f.context, stage: "next_gate" }, f.deps);
  checkContinuation(f.dir, { ...f.context, stage: "next_gate" }, { ...f.deps }); expect(f.sent).toHaveLength(1);
});
test("a draft Task or archive decision is not evidence of a legal execution", () => {
  const f = setup(); f.time(1101);
  f.tasks([{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: null }, { id: "draft", run_id: "native_run", status: "created" }]);
  checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
});

test("newly delivered results get processing grace, but claim/archive timestamps do not renew it", () => {
  const f = setup(); checkContinuation(f.dir, f.context, f.deps);
  const path = "inbox/" + createHash("sha256").update("new_done").digest("hex") + ".json";
  f.put(path, { id: "new_done", run_id: "native_run", task_id: "extra", dispatch_id: "dispatch_extra", type: "worker_done", raw: {}, received_at: new Date(1090).toISOString(), claimed_at: new Date(1091).toISOString(), resolved_at: new Date(1092).toISOString(), resolution_id: "archive" });
  f.time(1101); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
  f.time(1191); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
});

test("a gate change during the last native query cancels the advisory", () => {
  const f = setup(); f.time(1101); let calls = 0;
  const deps = { ...f.deps, tasks: () => {
    if (++calls === 2) f.put("workflow-state.json", { run_id: "state_run", stage: "next", history: [] });
    return [{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: null }];
  } };
  checkContinuation(f.dir, f.context, deps); expect(f.sent).toHaveLength(0);
});
test("without a completion event there is no task polling and no coordinator reminder", () => {
  const f = setup(), path = "inbox/" + createHash("sha256").update("done").digest("hex") + ".json";
  f.put(path, { ...JSON.parse(readFileSync(join(f.dir, path), "utf8")), type: "heartbeat" }); f.time(10000); let queries = 0;
  checkContinuation(f.dir, f.context, { ...f.deps, tasks: () => { queries++; return []; } });
  expect(queries).toBe(0); expect(f.sent).toHaveLength(0);
});

test("an explicit wait receipt gives the coordinator its processing grace", () => {
  const f = setup(); f.time(1101);
  const context = { ...f.context, notification: { status: "received", received_at_ms: 1100 } };
  checkContinuation(f.dir, context, f.deps); expect(f.sent).toHaveLength(0);
  f.time(1201); checkContinuation(f.dir, context, f.deps); expect(f.sent).toHaveLength(1);
});
test("an unconfirmed wait without handled results cannot create a second queued prompt", () => {
  const f = setup(), path = "inbox/" + createHash("sha256").update("done").digest("hex") + ".json";
  const entry = JSON.parse(readFileSync(join(f.dir, path), "utf8")); delete entry.claimed_at; delete entry.resolved_at; delete entry.resolution_id; f.put(path, entry); f.time(10000);
  checkContinuation(f.dir, { ...f.context, notification: { status: "pending" } }, f.deps);
  expect(f.sent).toHaveLength(0);
});

test("handled results expose a genuine new flow gap even if an older generic wait prompt is unconfirmed", () => {
  const f = setup(); f.time(1101);
  checkContinuation(f.dir, { ...f.context, notification: { status: "pending" } }, f.deps);
  expect(f.sent).toHaveLength(1);
});

test("unknown native Task status cannot prove there is no executing continuation", () => {
  const f = setup(); f.time(1101);
  f.tasks([{ id: "extra", run_id: "native_run", status: "completed", dispatch_id: null }, { id: "uncertain", run_id: "native_run", status: "unknown" }]);
  checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(0);
});

test.each([true, false])("rejected decision exposes stage_pause once after grace (old notice delivered=%s)", (delivered) => {
  const f = setup();
  const { rmSync } = require("node:fs"); rmSync(join(f.dir, "inbox"), { recursive: true });
  f.put("workflow-state.json", { stage: "blocked", history: [{ from: "e2e_verify", to: "blocked", at: new Date(900).toISOString() }] });
  const { workflowStateVersion } = require("../scripts/workflow-coordinator");
  f.put("coordinator-decisions/" + "a".repeat(64) + ".json", { decision_id: "bad-back", action: "back", status: "rejected",
    expected_state_version: workflowStateVersion(f.dir), settled_at: new Date(1000).toISOString(), result_reason: "test_fix is forward" });
  const context = { ...f.context, stage: "blocked", reason: "stage_pause", notification: { status: delivered ? "received" : "pending", received_at_ms: delivered ? 900 : undefined } };
  f.tasks([]); checkContinuation(f.dir, context, f.deps); expect(f.sent).toHaveLength(0);
  f.time(1101); checkContinuation(f.dir, context, f.deps);
  expect(f.sent).toHaveLength(1); expect(detail(f)).toContain("bad-back"); expect(detail(f)).toContain("test_fix is forward");
  ackAll(f); f.time(10000); checkContinuation(f.dir, context, f.deps); expect(f.sent).toHaveLength(1);
});

test.each(["active", "hold", "question"])("a rejected continuation with real %s is covered", (kind) => {
  const f = setup();
  const { rmSync } = require("node:fs"); rmSync(join(f.dir, "inbox"), { recursive: true });
  f.put("workflow-state.json", { stage: "blocked", history: [] });
  const { workflowStateVersion } = require("../scripts/workflow-coordinator");
  f.put("coordinator-decisions/" + "b".repeat(64) + ".json", { decision_id: "stale", action: "back", status: "rejected",
    expected_state_version: "previous-version", rejected_state_version: workflowStateVersion(f.dir),
    settled_at: new Date(1000).toISOString(), result_reason: "state changed" });
  if (kind === "active") f.tasks([{ id: "repair", run_id: "native_run", status: "running", dispatch_id: "d", assignee_handle: "worker" }]);
  if (kind === "hold") f.put("coordinator-hold.json", { reason: "waiting for confirmed external condition" });
  if (kind === "question") f.put("coordinator-questions/q.json", { stage: "blocked", run_id: "native_run", status: "awaiting_user" });
  const context = { ...f.context, stage: "blocked", reason: "stage_pause" };
  checkContinuation(f.dir, context, f.deps); f.time(1101); checkContinuation(f.dir, context, f.deps);
  expect(f.sent).toHaveLength(0);
});

test("continuation notification needs explicit receipt and its body stays durable", () => {
  const f = setup();
  const { listNotifications, acknowledgeNotification } = require("../scripts/workflow-notification");
  f.put("runner.json", { orca_run: f.context.run, coordinator: "coordinator" });
  f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  const notices = listNotifications(f.dir);
  expect(notices).toHaveLength(1);
  expect(notices[0].status).toBe("pending"); expect(notices[0].body).toContain("main_qa");
  expect(f.sent[0].text).not.toContain("archive");
  acknowledgeNotification(f.dir, { run: f.context.run, id: notices[0].id, instance_id: notices[0].instance_id, coordinator: "coordinator" });
  f.time(20000); checkContinuation(f.dir, f.context, f.deps); expect(f.sent).toHaveLength(1);
});

test("a legitimate hold ends one continuation incident and release can expose a new one", () => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  const first = listNotifications(f.dir).find(x => x.kind === "continuation")!;
  f.put("coordinator-hold.json", { reason: "waiting for a real external decision" });
  f.time(1200); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).find(x => x.id === first.id)?.status).toBe("obsolete");
  rmSync(join(f.dir, "coordinator-hold.json"));
  f.time(1300); checkContinuation(f.dir, f.context, f.deps);
  f.time(1401); checkContinuation(f.dir, f.context, f.deps);
  const pending = listNotifications(f.dir).filter(x => x.status === "pending");
  expect(pending).toHaveLength(1); expect(pending[0].id).not.toBe(first.id);
  const identity = pending[0].id;
  f.time(1500); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).filter(x => x.status === "pending").map(x => x.id)).toEqual([identity]);
});
test("coverage retires every source notification in the same continuation incident", () => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  f.put("inbox/" + createHash("sha256").update("second").digest("hex") + ".json", { id: "second", run_id: f.context.run, task_id: "extra", dispatch_id: "dispatch_extra", type: "worker_done", raw: {}, received_at: new Date(1150).toISOString(), claimed_at: new Date(1151).toISOString() });
  f.time(1151); checkContinuation(f.dir, f.context, f.deps);
  f.time(1251); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).filter(x => x.status === "pending")).toHaveLength(2);
  f.put("coordinator-hold.json", { reason: "external owner has the incident" });
  f.time(1400); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).filter(x => x.status === "pending")).toHaveLength(0);
});

test("first overdue continuation persists its incident before an unknown wake failure", () => {
  const f = setup();
  mkdirSync(join(f.dir, "notifications"), { recursive: true }); writeFileSync(join(f.dir, "notifications/wake-state.json"), "broken");
  f.time(1101);
  expect(() => checkContinuation(f.dir, f.context, f.deps)).toThrow();
  const first = listNotifications(f.dir).find(x => x.kind === "continuation")!;
  expect(existsSync(join(f.dir, "runner-continuation-notice.json"))).toBe(true);
  const saved = JSON.parse(readFileSync(join(f.dir, "runner-continuation-notice.json"), "utf8"));
  expect(saved.incident_id).toBe(first.source.incident_id);
  f.time(1200); expect(() => checkContinuation(f.dir, f.context, f.deps)).toThrow();
  expect(listNotifications(f.dir).filter(x => x.kind === "continuation")).toHaveLength(1);
  f.put("coordinator-hold.json", { reason: "owner is waiting" }); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).find(x => x.id === first.id)?.status).toBe("obsolete");
});
test.each([false, true])("legacy continuation keeps its receipt and retires with its migrated incident (received=%s)", (received) => {
  const f = setup(); f.time(1101); checkContinuation(f.dir, f.context, f.deps);
  const created = listNotifications(f.dir).find(x => x.kind === "continuation")!;
  const { ensureNotification } = require("../scripts/workflow-notification");
  const key = JSON.stringify(["continuation", f.context.stage, f.context.reason, "main_qa", ["done"], [], []]);
  const legacy = ensureNotification(f.dir, { run: f.context.run, key, kind: "continuation", body: "old incident", coordinator: "coordinator", source: { stage: f.context.stage, sources: created.source.sources } });
  rmSync(join(f.dir, "notifications", `${created.id}.json`));
  if (received) acknowledgeNotification(f.dir, { run: f.context.run, id: legacy.id, instance_id: legacy.instance_id, coordinator: "coordinator" });
  const old = JSON.parse(readFileSync(join(f.dir, "runner-continuation-notice.json"), "utf8"));
  delete old.incident_id; delete old.legacy_notice_ids;
  old.notice = { id: legacy.id, instance_id: legacy.instance_id, status: received ? "received" : "pending", text: legacy.body };
  f.put("runner-continuation-notice.json", old);
  f.time(2000); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).filter(x => x.kind === "continuation")).toHaveLength(1);
  expect(listNotifications(f.dir).find(x => x.id === legacy.id)?.status).toBe(received ? "received" : "pending");
  f.put("coordinator-hold.json", { reason: "new external wait" }); f.time(2100); checkContinuation(f.dir, f.context, f.deps);
  expect(listNotifications(f.dir).find(x => x.id === legacy.id)?.status).toBe("obsolete");
});
