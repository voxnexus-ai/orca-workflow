import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistMessage, listInbox, claimInboxEntry, resolveInboxEntry } from "../scripts/workflow-inbox";
import { recordIdleWorkerNotice, workerUserWaitState } from "../scripts/workflow-worker-progress";

function fixture(parallel = false) {
  const dir = mkdtempSync(join(tmpdir(), "worker-progress-"));
  const put = (name: string, value: unknown) => { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), JSON.stringify(value)); };
  put("runner.json", { orca_run: "run_test" });
  put("workflow-state.json", { stage: parallel ? "implement" : "e2e_verify" });
  const pending = { stage: "e2e_verify", phase: "dispatched", task: "task_1", terminal: "term_1", sent_at: "2026-10-31T10:00:00Z", dispatch_receipt: join(dir, "receipt.json") };
  put(parallel ? "parallel-implementation.json" : "runner-pending.json", parallel ? { packages: { p1: pending } } : pending);
  put("receipt.json", { run: "run_test", task: "task_1", dispatch: "ctx_1", terminal: "term_1" });
  const task = { id: "task_1", run_id: "run_test", dispatch_id: "ctx_1", assignee_handle: "term_1", status: "dispatched" };
  let n = 0;
  const report = (active_work: string[] = [], raw: any = {}) => persistMessage(dir, "run_test", {
    id: `msg_${++n}`, run_id: "run_test", type: "heartbeat", from_handle: "term_1", created_at: `2026-10-31T10:00:${String(n).padStart(2, "0")}Z`,
    payload: { taskId: "task_1", dispatchId: "ctx_1", phase: `nudge-reply: ${JSON.stringify({ active_work })}` }, ...raw });
  return { dir, put, pending, task, report, check: () => recordIdleWorkerNotice(dir, "task_1", () => [task]) };
}

test.each([false, true])("idle reports become one durable notice per incident, parallel=%s", parallel => {
  const f = fixture(parallel); f.report();
  const first = f.check()!; expect(first.type).toBe("worker_idle");
  claimInboxEntry(f.dir, first.id); resolveInboxEntry(f.dir, first.id, "checked");
  f.report(); expect(f.check()!.id).toBe(first.id);
  expect(listInbox(f.dir).filter(x => x.type === "worker_idle")).toHaveLength(1);
  f.report(["actually writing results.md, section AC47"]); expect(f.check()).toBeUndefined();
  f.report(); expect(f.check()!.id).not.toBe(first.id);
});

test.each(["completed", "failed", "blocked", "cancelled"])("native %s is not reported as idle without hand-in", status => {
  const f = fixture(); f.report(); f.task.status = status; expect(f.check()).toBeUndefined();
});

test("an unverified handoff claim cannot hide a native unsettled task", () => {
  const f = fixture(); f.report([], { payload: {taskId:"task_1",dispatchId:"ctx_1",phase:'nudge-reply: {"active_work":[],"handoff":"submitted"}'} }); expect(f.check()!.raw.body).toContain("native Task status is dispatched");
});

test.each([
  { from_handle: "other" }, { created_at: "2026-10-30T00:00:00Z" },
  { payload: { taskId: "task_old", dispatchId: "ctx_1", phase: 'nudge-reply: {"active_work":[]}' } },
  { payload: { taskId: "task_1", dispatchId: "ctx_old", phase: 'nudge-reply: {"active_work":[]}' } },
  { payload: { taskId: "task_1", dispatchId: "ctx_1", phase: "nudge-reply: ordinary legacy text" } },
  { payload: { taskId: "task_1", dispatchId: "ctx_1", phase: 'nudge-reply: {"active_work":false}' } },
])("unrelated or unknown reports cannot create an idle notice: %j", raw => {
  const f = fixture(); f.report([], raw); expect(f.check()).toBeUndefined();
});

test("native status read failure preserves the report for a later recovery", () => {
  const f = fixture(); f.report();
  expect(() => recordIdleWorkerNotice(f.dir, "task_1", () => { throw Error("read unavailable"); })).toThrow("read unavailable");
  expect(listInbox(f.dir).filter(x => x.type === "worker_idle")).toHaveLength(0);
  expect(f.check()!.type).toBe("worker_idle");
});

test("only a user question bound to the current worker can suppress nudges", () => {
  const f = fixture();
  const q = { run_id: "run_test", stage: "e2e_verify", status: "awaiting_user", waiting_workers: [{ task: "task_1", dispatch: "ctx_1", terminal: "term_1" }] };
  f.put("coordinator-questions/a.json", q);
  expect(workerUserWaitState(f.dir, "task_1", "ctx_1").waiting).toBe(true);
  expect(workerUserWaitState(f.dir, "task_1", "ctx_other").waiting).toBe(false);
  f.put("coordinator-questions/a.json", { ...q, status: "answered", answered_at: "2026-10-31T11:00:00Z" });
  expect(workerUserWaitState(f.dir, "task_1", "ctx_1")).toEqual({ waiting: false, answeredAt: Date.parse("2026-10-31T11:00:00Z") });
  f.put("coordinator-questions/a.json", { ...q, status: "hold" });
  expect(workerUserWaitState(f.dir, "task_1", "ctx_1").waiting).toBe(false);
});

test("old idle evidence before a user answer does not raise a new incident", () => {
  const f = fixture(); f.report();
  f.put("coordinator-questions/a.json", { run_id: "run_test", stage: "e2e_verify", status: "awaiting_user", waiting_workers: [{ task: "task_1", dispatch: "ctx_1", terminal: "term_1" }] });
  expect(f.check()).toBeUndefined();
  f.put("coordinator-questions/a.json", { run_id: "run_test", stage: "e2e_verify", status: "answered", answered_at: "2026-10-31T10:00:01.500Z", waiting_workers: [{ task: "task_1", dispatch: "ctx_1", terminal: "term_1" }] });
  expect(f.check()).toBeUndefined();
  f.report(); expect(f.check()!.type).toBe("worker_idle");
});

test("stale native Dispatch cannot validate an idle report", () => {
  const f = fixture(); f.report(); f.task.dispatch_id = "another_dispatch";
  expect(f.check).toThrow(/Dispatch identity/);
  expect(listInbox(f.dir).filter(x => x.type === "worker_idle")).toHaveLength(0);
});

test.each(["numeric", "utc-without-zone", "no-raw-run"])("progress input preserves deployed message compatibility: %s", kind => {
  const f = fixture();
  f.report([], kind === "numeric" ? {created_at:String(Date.parse("2026-10-31T10:00:01Z"))} : kind === "utc-without-zone" ? {created_at:"2026-10-31 10:00:01"} : {run_id:undefined});
  expect(f.check()!.type).toBe("worker_idle");
});

test("missing list fields are verified through native dispatch, never assumed", () => {
  const f = fixture(); f.report();
  const native = {id:"task_1",run_id:"run_test",status:"dispatched"};
  const lookup = () => ({id:"ctx_1",run_id:"run_test",task_id:"task_1",assignee_handle:"term_1"});
  expect(recordIdleWorkerNotice(f.dir,"task_1",()=>[native],0,lookup)!.type).toBe("worker_idle");
});
