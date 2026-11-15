import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claimInboxEntry, listInbox, persistMessage, resolveInboxEntry } from "../scripts/workflow-inbox";
import {
  listSupplements,
  obsoleteSupplementVersion,
  receiveSupplement,
  reconcileNativeSupplementCompletions,
  registerSupplement,
  supplementTaskContext,
} from "../scripts/workflow-supplement";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-supplement-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ stage: "change_approval", change_request: { round: 1, revision: 2 } }));
  const decision: any = {
    decision_id: "investigate",
    purpose: "prepare",
    scope: "sandbox",
    return_stage: "implement",
    expected_state_version: "version",
    verification_scope: ["sandbox"],
  };
  registerSupplement(dir, "run_test", { stage: "change_approval", change_request: { round: 1, revision: 2 } }, decision,
    { taskId: "task_one", dispatchId: "ctx_one", terminalHandle: "term_one" });
  return { dir, decision };
}

function done(dir: string, id = "done", dispatch = "ctx_one") {
  persistMessage(dir, "run_test", {
    id,
    type: "worker_done",
    from_handle: "term_one",
    payload: { taskId: "task_one", dispatchId: dispatch, reportPath: "/report.md", outcome: "succeeded" },
  });
  claimInboxEntry(dir, id);
  return {
    id: "task_one",
    run_id: "run_test",
    status: "completed",
    result: JSON.stringify({ reportedBy: "term_one", outcome: "succeeded", dispatchId: "ctx_one" }),
  };
}

test("supplement registration records source gate and identities; archive is not receipt", () => {
  const { dir } = fixture();
  const task = done(dir);
  resolveInboxEntry(dir, "done", "archived");
  expect(listSupplements(dir)[0]).toMatchObject({
    schema: 2,
    run_id: "run_test",
    task: "task_one",
    dispatch: "ctx_one",
    terminal: "term_one",
    purpose: "prepare",
    source_stage: "change_approval",
    state_version: "version",
    change_revision: 2,
    return_stage: "implement",
    status: "completed_pending_receipt",
  });
  const before = readFileSync(join(dir, "workflow-state.json"), "utf8");
  receiveSupplement(dir, "run_test", {
    decision_id: "receive",
    supplement: "investigate",
    verdict: "accept",
    source_ids: ["done"],
  } as any, [task], () => nativeDispatch());
  expect(listSupplements(dir)[0]).toMatchObject({ status: "accepted", receipt: { decision_id: "receive", source_id: "done" } });
  expect(supplementTaskContext(dir, "implement")).toContain("/report.md");
  expect(supplementTaskContext(dir, "change_approval")).toBe("");
  expect(readFileSync(join(dir, "workflow-state.json"), "utf8")).toBe(before);
});

test("receipt rejects stale Dispatch and unconfirmed native settlement; discard is excluded", () => {
  const { dir } = fixture();
  const task = done(dir, "wrong", "ctx_old");
  const decision: any = { decision_id: "receive", supplement: "investigate", verdict: "accept", source_ids: ["wrong"] };
  expect(() => receiveSupplement(dir, "run_test", decision, [task], () => nativeDispatch())).toThrow(/identity/);
  done(dir);
  decision.source_ids = ["done"];
  expect(() => receiveSupplement(dir, "run_test", decision, [{ ...task, status: "running" }], () => nativeDispatch())).toThrow(/settled/);
  expect(() => receiveSupplement(dir, "run_test", decision, [{
    ...task,
    result: JSON.stringify({ reportedBy: "term_one", outcome: "failed", dispatchId: "ctx_one" }),
  }], () => nativeDispatch())).toThrow(/identity/);
  receiveSupplement(dir, "run_test", { ...decision, verdict: "discard" }, [task], () => nativeDispatch());
  expect(supplementTaskContext(dir, "implement")).toBe("");
});

test("legacy records are shown without new completion inference", () => {
  const { dir } = fixture();
  mkdirSync(join(dir, "coordinator-investigations"), { recursive: true });
  writeFileSync(join(dir, "coordinator-investigations", `${createHash("sha256").update("old").digest("hex")}.json`),
    JSON.stringify({ decision_id: "old", task: "task_old", dispatch: "ctx_old" }));
  expect(listSupplements(dir).find(x => x.decision_id === "old")?.status).toBe("legacy");
});

const nativeDispatch = (id = "ctx_one", status = "completed") => ({
  id,
  task_id: "task_one",
  run_id: "run_test",
  assignee_handle: "term_one",
  status,
  completed_at: "2026-11-06T10:00:00Z",
  termination_reason: null,
});

test("native completion without worker_done is recorded once with verified Run/Task/Dispatch", () => {
  const { dir } = fixture();
  const task = {
    id: "task_one",
    run_id: "run_test",
    status: "completed",
    dispatch_id: "ctx_one",
    result: JSON.stringify({ reportedBy: "term_one", outcome: "succeeded", dispatchId: "ctx_one" }),
  };
  const lookup = (taskId: string) => taskId === task.id ? nativeDispatch() : undefined;
  expect(reconcileNativeSupplementCompletions(dir, "run_test", [task], lookup)).toHaveLength(1);
  reconcileNativeSupplementCompletions(dir, "run_test", [task], lookup);
  const entry = listInbox(dir).find(x => x.type === "supplement_native_completion")!;
  expect(entry).toMatchObject({ run_id: "run_test", task_id: "task_one", dispatch_id: "ctx_one" });
  expect(entry.from).toBeUndefined();
  expect(entry.raw).toMatchObject({ native: true, original_task: { id: "task_one" }, original_dispatch: { id: "ctx_one" } });
  expect(listInbox(dir).filter(x => x.type === "supplement_native_completion")).toHaveLength(1);
});

test("native completion stays unknown for an old retry, missing result source, or nonterminal Task", () => {
  const { dir } = fixture();
  const task = { id: "task_one", run_id: "run_test", status: "completed", result: JSON.stringify({ reportedBy: "term_one", outcome: "succeeded" }) };
  expect(reconcileNativeSupplementCompletions(dir, "run_test", [task], () => nativeDispatch("ctx_old"))).toHaveLength(0);
  expect(reconcileNativeSupplementCompletions(dir, "run_test", [{ ...task, result: undefined }], () => nativeDispatch())).toHaveLength(0);
  expect(reconcileNativeSupplementCompletions(dir, "run_test", [{ ...task, status: "blocked" }], () => nativeDispatch("ctx_one", "dispatched"))).toHaveLength(0);
  expect(listInbox(dir)).toHaveLength(0);
});

test("cancelled native settlement allows discard but never accept", () => {
  const { dir } = fixture();
  const task = { id: "task_one", run_id: "run_test", status: "cancelled" };
  const lookup = () => nativeDispatch("ctx_one", "cancelled");
  reconcileNativeSupplementCompletions(dir, "run_test", [task], lookup);
  const entry = listInbox(dir).find(x => x.type === "supplement_native_completion")!;
  claimInboxEntry(dir, entry.id);
  const decision = { decision_id: "receive", supplement: "investigate", source_ids: [entry.id] };
  expect(() => receiveSupplement(dir, "run_test", { ...decision, verdict: "accept" }, [task], lookup)).toThrow(/cannot be accepted/);
  receiveSupplement(dir, "run_test", { ...decision, verdict: "discard" }, [task], lookup);
  expect(listSupplements(dir)[0].receipt?.verdict).toBe("discard");
});

test("accepted later change revision keeps an older supplement obsolete after approval clears the request", () => {
  const { dir } = fixture();
  const item = listSupplements(dir)[0];
  expect(obsoleteSupplementVersion(item, { changes: [{ round: 1, revision: 3, decision: "change_develop" }] })).toBe(true);
});

test("accepted supplement context reflects a later revision without rewriting the receipt", () => {
  const { dir } = fixture();
  const task = done(dir);
  const decision = { decision_id: "receive", supplement: "investigate", verdict: "accept", source_ids: ["done"] };
  const received = receiveSupplement(dir, "run_test", decision, [task], () => nativeDispatch());
  expect(received.receipt?.obsolete_version).toBe(false);

  const changed = { stage: "implement", changes: [{ round: 1, revision: 3, decision: "change_develop" }] };
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify(changed));
  expect(supplementTaskContext(dir, "implement")).toContain('"obsolete_version":true');
  expect(listSupplements(dir)[0].receipt?.obsolete_version).toBe(false);
});


test("CR: ordinary completion rejects an active Dispatch but preserves settled blocked results", () => {
  const { dir } = fixture(), task = { ...done(dir), status: "blocked" };
  const decision = { decision_id: "receive", supplement: "investigate", verdict: "accept", source_ids: ["done"] };
  expect(() => receiveSupplement(dir, "run_test", decision, [task], () => ({ ...nativeDispatch("ctx_one", "dispatched"), completed_at: null }))).toThrow(/settled/);
  receiveSupplement(dir, "run_test", decision, [task], () => nativeDispatch());
  expect(listSupplements(dir)[0].receipt?.verdict).toBe("accept");
});

function twoNativeTasks(dir: string) {
  const state = JSON.parse(readFileSync(join(dir, "workflow-state.json"), "utf8"));
  registerSupplement(dir, "run_test", state, { decision_id: "second", expected_state_version: "version", verification_scope: ["investigate"] },
    { taskId: "task_two", dispatchId: "ctx_two", terminalHandle: "term_two" });
  return ["one", "two"].map(name => ({ id: `task_${name}`, run_id: "run_test", dispatch_id: `ctx_${name}`, status: "completed",
    result: JSON.stringify({ reportedBy: `term_${name}`, outcome: "succeeded", dispatchId: `ctx_${name}` }) }));
}
const dispatchFor = (task: string) => {
  const name = task.replace("task_", "");
  return { ...nativeDispatch(`ctx_${name}`), task_id: task, assignee_handle: `term_${name}` };
};

test("CR: one native Dispatch lookup failure leaves independent completion available", () => {
  const { dir } = fixture(), tasks = twoNativeTasks(dir), errors: string[] = [];
  expect(() => reconcileNativeSupplementCompletions(dir, "run_test", tasks, task => {
    if (task === "task_one") throw new Error("isolated lookup unavailable");
    return dispatchFor(task);
  }, { onError: task => errors.push(task) })).not.toThrow();
  expect(listInbox(dir).some(item => item.type === "supplement_native_completion" && item.task_id === "task_two")).toBe(true);
  expect(errors).toContain("task_one");
});

test("CR: later native completions make progress after the shared read budget is exhausted", () => {
  const { dir } = fixture(), tasks = twoNativeTasks(dir);
  let spent = 0;
  const lookup = (task: string) => {
    const left = 5000 - spent; spent += Math.min(left, 3000);
    if (left < 3000) throw new Error("controlled read budget exhausted");
    return dispatchFor(task);
  };
  expect(() => reconcileNativeSupplementCompletions(dir, "run_test", tasks, lookup)).not.toThrow();
  spent = 0;
  reconcileNativeSupplementCompletions(dir, "run_test", tasks, lookup);
  expect(listInbox(dir).filter(item => item.type === "supplement_native_completion")).toHaveLength(2);
});

test("CR: retry order can continue past a persistently unavailable Dispatch", () => {
  const { dir } = fixture(), tasks = twoNativeTasks(dir);
  let attempts = 0;
  reconcileNativeSupplementCompletions(dir, "run_test", tasks, task => {
    if (attempts++ > 0 || task === "task_one") throw new Error("controlled unavailable or budget end");
    return dispatchFor(task);
  }, { afterTask: "task_one" });
  expect(listInbox(dir).some(item => item.type === "supplement_native_completion" && item.task_id === "task_two")).toBe(true);
});
