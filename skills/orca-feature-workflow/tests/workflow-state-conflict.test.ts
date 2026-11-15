import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acknowledgeNotification, listNotifications } from "../scripts/workflow-notification";
import { reconcileNativeSupplementCompletions } from "../scripts/workflow-supplement";
import { observeWorkflowStateConflicts } from "../scripts/workflow-state-conflict";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-state-conflict-"));
  const context: any = { run: "run-1", stage: "change_approval", gateInstance: "gate-1", coordinator: "coordinator", held: false,
    beforeMerge: true, changeRound: 1, changeRevision: 2, approvalRevision: 2 };
  const observe = (facts: any) => observeWorkflowStateConflicts(dir, context, facts);
  return { dir, context, observe };
}
function notices(dir: string) { return listNotifications(dir).filter(item => item.kind === "state_conflict"); }
function writeJson(path: string, value: unknown) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(value)); }
function completion(dir: string, item: any) {
  const id = "done-" + item.task;
  writeJson(join(dir, "inbox", createHash("sha256").update(id).digest("hex") + ".json"), {
    id, run_id: item.run_id, task_id: item.task, dispatch_id: item.dispatch, from: item.terminal,
    type: "worker_done", raw: { payload: { outcome: "succeeded" } }, received_at: new Date().toISOString()
  });
}
function supplement(dir: string, item: any) {
  writeJson(join(dir, "coordinator-investigations", createHash("sha256").update(item.decision_id).digest("hex") + ".json"), item);
}

test("a failed first Task snapshot does not create an empty baseline or report every Task as new", () => {
  const f = setup();
  f.observe({ tasks: { ok: false, error: "unavailable" } });
  expect(notices(f.dir)).toHaveLength(0);
  f.observe({ tasks: { ok: true, items: [{ id: "existing", run_id: "run-1", status: "completed" }] } });
  expect(notices(f.dir)).toHaveLength(0);
  const saved = JSON.parse(readFileSync(join(f.dir, "runner-state-conflict-baselines.json"), "utf8"));
  expect(Object.values(saved)[0]).toMatchObject({ gate_instance: "gate-1", task_ids: ["existing"] });
});

test("a Task appearing after the successful gate baseline creates one unknown-destination notice", () => {
  const f = setup();
  f.observe({ tasks: { ok: true, items: [{ id: "known", run_id: "run-1", status: "completed" }] } });
  f.observe({ tasks: { ok: true, items: [{ id: "known", run_id: "run-1", status: "completed" }, { id: "new", run_id: "run-1", status: "running" }] } });
  f.observe({ tasks: { ok: true, items: [{ id: "known", run_id: "run-1", status: "completed" }, { id: "new", run_id: "run-1", status: "running" }] } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].status).toBe("pending");
  expect(notices(f.dir)[0].body).toContain("unknown destination");
  expect(notices(f.dir)[0].body).not.toContain("违规");
});

test("registered supplemental completion remains advisory until explicitly received", () => {
  const f = setup(), item = { schema: 2, decision_id: "supp-1", run_id: "run-1", task: "task-1", dispatch: "dispatch-1",
    terminal: "worker", change_round: 1, change_revision: 2, status: "running" };
  supplement(f.dir, item); completion(f.dir, item);
  f.observe({ tasks: { ok: true, items: [{ id: "task-1", run_id: "run-1", status: "completed" }] } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].body).toContain("not been explicitly received");
  supplement(f.dir, { ...item, receipt: { decision_id: "receive-1", source_id: "done-task-1", verdict: "accept", at: new Date().toISOString(), result_paths: [], obsolete_version: false } });
  f.observe({ tasks: { ok: true, items: [{ id: "task-1", run_id: "run-1", status: "completed" }] } });
  expect(notices(f.dir)[0].status).toBe("obsolete");
});

test("a settled native Task alone exposes its registered supplement as unreceived", () => {
  const f = setup(), item = { schema: 2, decision_id: "native-supp", run_id: "run-1", task: "native-task", dispatch: "native-dispatch",
    terminal: "worker", status: "running" };
  supplement(f.dir, item);
  const tasks = [{ id: "native-task", run_id: "run-1", status: "completed", dispatch_id: null,
    result: { reportedBy: "worker", outcome: "succeeded" } }];
  reconcileNativeSupplementCompletions(f.dir, "run-1", tasks, () => ({ id: "native-dispatch", task_id: "native-task", run_id: "run-1",
    assignee_handle: "worker", status: "completed", completed_at: "2026-11-06T00:00:00Z" }));
  f.observe({ tasks: { ok: true, items: tasks } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].body).toContain("not been explicitly received");
});

test("receiving a supplement from an obsolete change revision raises a separate old-version notice", () => {
  const f = setup(), item = { schema: 2, decision_id: "supp-old", run_id: "run-1", task: "task-old", dispatch: "dispatch-old",
    terminal: "worker", change_round: 1, change_revision: 1, status: "running", receipt: { decision_id: "receive-old", source_id: "done-old", verdict: "accept", at: new Date().toISOString(), result_paths: [], obsolete_version: true } };
  supplement(f.dir, item); completion(f.dir, item);
  f.observe({ tasks: { ok: true, items: [] } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].body).toContain("obsolete change version");
});

test("a completed approved revision still invalidates a pending supplement from an older revision", () => {
  const f = setup(), item = { schema: 2, decision_id: "supp-approved", run_id: "run-1", task: "task-approved", dispatch: "dispatch-approved",
    terminal: "worker", change_round: 1, change_revision: 1, status: "running" };
  supplement(f.dir, item);
  writeJson(join(f.dir, "workflow-state.json"), { stage: "implement", changes: [{ round: 1, decision: "change_develop", revision: 2 }] });
  f.observe({ tasks: { ok: true, items: [{ id: item.task, run_id: "run-1", status: "running" }] } });
  expect(notices(f.dir).some(record => record.source?.event === "supplement_old_revision")).toBe(true);
});

test("an externally merged registered PR is reported without changing the workflow stage", () => {
  const f = setup();
  f.observe({ pr: { ok: true, number: 17, state: "MERGED", mergeCommit: "abc123" } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].body).toContain("17");
  expect(notices(f.dir)[0].body).toContain("abc123");
  expect(existsSync(join(f.dir, "workflow-state.json"))).toBe(false);
});

test("an observation failure does not retire an existing fact, but a successful absent snapshot does", () => {
  const f = setup();
  f.observe({ pr: { ok: true, number: 17, state: "MERGED", mergeCommit: "abc123" } });
  const id = notices(f.dir)[0].id;
  f.observe({ pr: { ok: false, error: "offline" } });
  expect(notices(f.dir)[0].status).toBe("pending");
  f.observe({ pr: { ok: true, number: 17, state: "OPEN" } });
  expect(notices(f.dir).find(x => x.id === id)?.status).toBe("obsolete");
});

test("leaving a gate instance retires its conflict notices", () => {
  const f = setup();
  f.observe({ pr: { ok: true, number: 17, state: "MERGED", mergeCommit: "abc123" } });
  const old = notices(f.dir)[0];
  f.context.gateInstance = "gate-2";
  f.context.stage = "merge";
  f.context.beforeMerge = false;
  f.observe({});
  expect(notices(f.dir).find(record => record.id === old.id)?.status).toBe("obsolete");
});

test("a merged registered PR can still be reported when merge commit details are unavailable", () => {
  const f = setup();
  f.observe({ pr: { ok: true, url: "https://example.test/pr/17", number: 17, state: "MERGED" } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].key).toContain("unknown-merge");
  const instance = notices(f.dir)[0].instance_id;
  f.observe({ pr: { ok: true, url: "https://example.test/pr/17", number: 17, state: "MERGED", mergeCommit: "later-known" } });
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0].instance_id).toBe(instance);
});

test("ordinary implementation work and legacy supplements produce no conflict notice", () => {
  const f = setup();
  f.context.stage = "implement";
  f.observe({ tasks: { ok: true, items: [{ id: "task", run_id: "run-1", status: "running" }] } });
  supplement(f.dir, { decision_id: "legacy", run_id: "run-1", task: "old", dispatch: "old-dispatch", status: "completed" });
  expect(notices(f.dir)).toHaveLength(0);
});

// The observer has no elapsed-time trigger: a received fact stays the same matter across calls/restarts.
test("received conflict identity survives a repeated observation and registration ends an unknown Task fact", () => {
  const f = setup();
  f.observe({ tasks: { ok: true, items: [] } });
  const tasks = [{ id: "late", run_id: "run-1", status: "running" }];
  f.observe({ tasks: { ok: true, items: tasks } });
  const record = notices(f.dir)[0];
  acknowledgeNotification(f.dir, { run: "run-1", id: record.id, instance_id: record.instance_id, coordinator: "coordinator" });
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 86_400_000;
    observeWorkflowStateConflicts(f.dir, structuredClone(f.context), { tasks: { ok: true, items: tasks } });
  } finally { Date.now = originalNow; }
  expect(notices(f.dir)).toHaveLength(1);
  expect(notices(f.dir)[0]).toMatchObject({ id: record.id, instance_id: record.instance_id, status: "received" });
  supplement(f.dir, { schema: 2, decision_id: "registered", run_id: "run-1", task: "late", dispatch: "dispatch-late", terminal: "worker" });
  f.observe({ tasks: { ok: true, items: tasks } });
  expect(notices(f.dir)[0].status).toBe("obsolete");
});
