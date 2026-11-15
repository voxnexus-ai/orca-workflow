import { expect, test } from "bun:test";
import { verifyCoordinatorWorktree, coordinatorSendArgs, coordinatorSendReceipt, isCoordinatorWake, verifyCoordinatorRun, coordinatorOwnsTask, coordinatorOwnsDispatch } from "../scripts/workflow-coordinator-identity";

const coordinator = "orca_session_id:chat-one", worktree = "/project";
function runtime(other = false) {
  const calls: string[][] = [];
  const call = (...args: string[]) => {
    calls.push(args);
    if (args[0] === "status") return { caller: { orcaSessionId: coordinator, live: true } };
    if (args[0] === "worktree") return { worktrees: [{ path: other ? "/other" : worktree,
      agents: [{ paneKey: "structured-agent-session-chat-one:tab", structuredHostOwned: true }] }] };
    throw new Error("chat has no terminal");
  };
  return { calls, call };
}
test("chat coordinator is verified against host session and workspace without terminal lookup", () => {
  const f = runtime();
  verifyCoordinatorWorktree(coordinator, worktree, f.call);
  expect(f.calls.some(args => args[0] === "terminal")).toBe(false);
  expect(() => verifyCoordinatorWorktree(coordinator, worktree, runtime(true).call)).toThrow("worktree");
  expect(() => verifyCoordinatorWorktree("orca_session_id:another-chat", worktree, f.call)).toThrow("session");
});
test("unknown or non-live chat identity is refused instead of using the active terminal", () => {
  for (const caller of [undefined, { orcaSessionId: coordinator, live: false }])
    expect(() => verifyCoordinatorWorktree(coordinator, worktree, () => ({ caller }))).toThrow();
});
test("terminal coordinator keeps its existing worktree verification", () => {
  const calls: string[][] = [];
  verifyCoordinatorWorktree("term_one", worktree, (...args) => { calls.push(args); return { terminal: { worktreePath: worktree } }; });
  expect(calls).toEqual([["terminal", "show", "--terminal", "term_one"]]);
});
test("chat notifications use durable mail with stable retry and never claim a started turn", () => {
  const args = coordinatorSendArgs({ coordinator, orca_run: "run_one" }, "read current queue", "retry-uuid");
  expect(args.slice(0, 2)).toEqual(["orchestration", "send"]);
  expect(args).toContain(coordinator);
  expect(args).toContain("retry-uuid");
  expect(args).not.toContain("--terminal");
  expect(coordinatorSendReceipt(coordinator, { message: { id: "msg_one" } }, "retry-uuid"))
    .toEqual({ requestId: "retry-uuid", stages: ["input_accepted"] });
  expect(coordinatorSendReceipt(coordinator, {}, "retry-uuid").stages).toEqual([]);
});
test("only a wake from the bound coordinator in its own Run is internal", () => {
  const raw = { type: "status", from_handle: coordinator, run_id: "run_one", payload: JSON.stringify({ workflow_coordinator_wake: true }) };
  const config = { coordinator, orca_run: "run_one" };
  expect(isCoordinatorWake(raw, config)).toBe(true);
  expect(isCoordinatorWake({ ...raw, from_handle: "another" }, config)).toBe(false);
  expect(isCoordinatorWake({ ...raw, run_id: "run_other" }, config)).toBe(false);
  expect(isCoordinatorWake({ ...raw, payload: "{}" }, config)).toBe(false);
});

test("session Run ownership uses authenticated run-current when coordinator_handle is null", () => {
  const calls: string[][] = [];
  const call = (...args: string[]) => { calls.push(args); return args[1] === "run-current" ? { run: { id: "run_one", coordinator_handle: null } } : { caller: { orcaSessionId: coordinator, live: true } }; };
  expect(verifyCoordinatorRun(coordinator, "run_one", call)).toBe(coordinator);
  expect(() => verifyCoordinatorRun(coordinator, "run_other", call)).toThrow("Run");
  expect(calls.some(args => args[1] === "run-current" && args.includes(coordinator))).toBe(true);
});
test("null task terminal requires exact dispatch session owner, Task and Run", () => {
  const task = { id: "task_one", run_id: "run_one", created_by_terminal_handle: null };
  const dispatch = { task_id: "task_one", run_id: "run_one", creator_handle: null, creator_orca_session_id: "chat-one" };
  expect(coordinatorOwnsTask(task, dispatch, coordinator)).toBe(true);
  expect(coordinatorOwnsTask(task, { ...dispatch, creator_orca_session_id: "another" }, coordinator)).toBe(false);
  expect(coordinatorOwnsTask(task, { ...dispatch, task_id: "task_other" }, coordinator)).toBe(false);
  expect(coordinatorOwnsTask(task, { ...dispatch, run_id: "run_other" }, coordinator)).toBe(false);
  expect(coordinatorOwnsTask(task, { ...dispatch, creator_orca_session_id: undefined }, coordinator)).toBe(false);
});

test("dispatch-only checks keep legacy tasks without a recorded creator compatible", () => {
  expect(coordinatorOwnsDispatch({ creator_handle: "term_one" }, "term_one")).toBe(true);
  expect(coordinatorOwnsDispatch({ creator_handle: "term_other" }, "term_one")).toBe(false);
  expect(coordinatorOwnsDispatch({ creator_handle: null, creator_orca_session_id: "chat-one" }, coordinator)).toBe(true);
  expect(coordinatorOwnsDispatch({ creator_handle: null }, coordinator)).toBe(false);
});
