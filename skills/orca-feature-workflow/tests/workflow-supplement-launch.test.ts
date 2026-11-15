import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { submitCoordinatorDecision, pendingCoordinatorDecisions, workflowStateVersion } from "../scripts/workflow-coordinator";
import { listSupplements } from "../scripts/workflow-supplement";
import { listNotifications } from "../scripts/workflow-notification";
import { createHash } from "node:crypto";
const keyOf = (id: string) => createHash("sha256").update(id).digest("hex");

function fixture(mode = "unknown") {
  const dir = mkdtempSync(resolve(tmpdir(), "supplement-launch-"));
  const put = (name: string, value: unknown) => writeFileSync(resolve(dir, name), JSON.stringify(value));
  put("workflow-state.json", { run_id: "controller", stage: "clarify", artifacts: {} });
  put("runner.json", { orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, resident: false, question_router_enabled: true });
  put("coordinator-hold.json", { reason: "fixture holds the main workflow" });
  put("native.json", { state: "running" });
  put("mode.json", mode);
  const fake = resolve(dir, "fake-orca");
  writeFileSync(fake, `#!/usr/bin/env bun
import {readFileSync,appendFileSync} from "node:fs";
const dir=${JSON.stringify(dir)}, args=process.argv.slice(2), verb=args.slice(0,2).join(" ");
const read=n=>JSON.parse(readFileSync(dir+"/"+n,"utf8"));
appendFileSync(dir+"/calls.jsonl",JSON.stringify(args)+"\\n");
const send=(result)=>console.log(JSON.stringify({ok:true,result}));
if(verb==="orchestration worker-start") {
  if(read("mode.json")==="explicit") {console.log(JSON.stringify({ok:false,error:{code:"invalid_argument",message:"bad setup choice"}}));console.error("setup stderr detail");process.exit(1);}
  if(read("mode.json")==="interrupted") {console.error("startup caller interrupted");process.kill(process.pid,"SIGTERM");}
  if(read("mode.json")==="ready") {send(read("native.json").receipt);process.exit(0);}
  if(read("mode.json")==="compact") {send({runId:"run_test",taskId:"task_original",dispatchId:"ctx_original",state:"ready"});process.exit(0);}
  if(read("mode.json")==="bare") {send({state:"ready"});process.exit(0);}
  console.log(JSON.stringify({ok:false,error:{code:"operation_unknown",message:"Original startup is still running",failedStage:"readiness",residualResources:[{kind:"terminal",id:"term_original"}]}}));process.exit(1);
}
else if(verb==="orchestration request-show") send({requestId:args[args.indexOf("--request")+1],method:"orchestration.workerStart",...read("native.json")});
else if(verb==="orchestration task-list") send({tasks:[{id:"task_original",run_id:"run_test",created_by_terminal_handle:"term_coordinator",dispatch_id:"ctx_original",status:"dispatched",...(read("native.json").taskPatch??{})}]});
else if(verb==="orchestration dispatch-show") send({dispatch:{id:"ctx_original",task_id:"task_original",run_id:"run_test",creator_handle:"term_coordinator",assignee_handle:"term_original",...(read("native.json").dispatchPatch??{})}});
else if(verb==="orchestration check") send({messages:[]});
else if(verb==="terminal send") send({send:{prompt:{requestId:"wake",stages:["input_accepted"]}}});
else {console.error("unexpected command "+verb);process.exit(99);}
`, { mode: 0o700 });
  const spec = "private long spec ".repeat(120);
  submitCoordinatorDecision(dir, { decision_id: "prepare-once", source_ids: [], coordinator_observation: "need sandbox evidence",
    expected_state_version: workflowStateVersion(dir), action: "dispatch", purpose: "prepare", reason: "prepare fixture",
    instruction: spec, affected_tasks: [], verification_scope: ["sandbox ready"] });
  const resume = () => Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir],
    { env: { ...process.env, ORCA_ADE_BIN: fake }, timeout: 10000 });
  const calls = () => existsSync(resolve(dir, "calls.jsonl")) ? readFileSync(resolve(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) : [];
  const completed = (extra = {}) => put("native.json", { state: "completed", receipt: { runId: "run_test", taskId: "task_original", dispatchId: "ctx_original",
    state: "ready", stage: "input_accepted", effects: [{ kind: "terminal", role: "agent", action: "created", id: "term_original" }] }, ...extra });
  return { dir, put, resume, calls, completed, spec };
}

test("supplement startup explicit errors retain JSON code, message and stderr ahead of long spec", () => {
  const f = fixture("explicit"), result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const record = JSON.parse(readFileSync(resolve(f.dir, "coordinator-decisions", keyOf("prepare-once") + ".json"), "utf8"));
  expect(record.status).toBe("rejected");
  expect(record.result_reason).toContain("invalid_argument"); expect(record.result_reason).toContain("bad setup choice");
  expect(record.result_reason).toContain("setup stderr detail"); expect(record.result_reason).not.toContain("private long spec");
  const launch = JSON.parse(readFileSync(resolve(f.dir, "coordinator-launches", keyOf("prepare-once") + ".json"), "utf8"));
  expect(launch.diagnostic).toMatchObject({ code: "invalid_argument", error: { code: "invalid_argument", message: "bad setup choice" }, stderr: "setup stderr detail\n", exit_code: 1 });
});

test("unknown supplement startup stays pending and restart adopts only the original verified request", () => {
  const f = fixture();
  const first = f.resume(); expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1); expect(listSupplements(f.dir)).toHaveLength(0);
  f.put("workflow-state.json", { run_id: "controller", stage: "implement", artifacts: {}, observation: "state changed while startup was uncertain" });
  const second = f.resume(); expect(second.exitCode, second.stderr.toString()).toBe(0);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1);
  f.completed();
  const recovered = f.resume(); expect(recovered.exitCode, recovered.stderr.toString()).toBe(0);
  expect(listSupplements(f.dir)[0]).toMatchObject({ decision_id: "prepare-once", run_id: "run_test", task: "task_original", dispatch: "ctx_original", terminal: "term_original", source_stage: "clarify" });
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(0);
  const starts = f.calls().filter(args => args[1] === "worker-start"); expect(starts).toHaveLength(1);
  const requestId = starts[0][starts[0].indexOf("--retry-request") + 1];
  const launch = JSON.parse(readFileSync(resolve(f.dir, "coordinator-launches", keyOf("prepare-once") + ".json"), "utf8"));
  expect(launch.caller_timeout_ms).toBeGreaterThan(launch.worker_timeout_ms);
  expect(starts[0][starts[0].indexOf("--timeout-ms") + 1]).toBe(String(launch.worker_timeout_ms));
  expect(launch.observation.receipt.effects).toHaveLength(1);
  expect(launch.diagnostic.error).toMatchObject({ failedStage: "readiness", residualResources: [{ kind: "terminal", id: "term_original" }] });
  expect(f.calls().filter(args => args[1] === "request-show").every(args => args[args.indexOf("--request") + 1] === requestId)).toBe(true);
});

test("a definitive failed original request retains structured failure and never starts another worker", () => {
  const f = fixture(); f.resume();
  f.put("native.json", { state: "completed", receipt: { runId: "run_test", taskId: "task_original", dispatchId: "ctx_original", state: "failed",
    failedStage: "setup", lastError: { code: "setup_failed", message: "hook exited 42" }, effects: [{ kind: "worktree", id: "child_original" }], residualResources: [{ kind: "worktree", id: "child_original" }] } });
  const result = f.resume(); expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(0); expect(listSupplements(f.dir)).toHaveLength(0);
  const record = JSON.parse(readFileSync(resolve(f.dir, "coordinator-decisions", keyOf("prepare-once") + ".json"), "utf8"));
  expect(record.status).toBe("rejected"); expect(record.result_reason).toContain("setup_failed");
  const launch = JSON.parse(readFileSync(resolve(f.dir, "coordinator-launches", keyOf("prepare-once") + ".json"), "utf8"));
  expect(launch.observation.receipt).toMatchObject({ lastError: { code: "setup_failed" }, failedStage: "setup", effects: [{ kind: "worktree", id: "child_original" }], residualResources: [{ kind: "worktree", id: "child_original" }] });
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
});

test("completed journal with outcome_unknown or absent original request never permits a new start", () => {
  const f = fixture(); f.resume();
  for (const observation of [{ state: "completed", receipt: { state: "outcome_unknown", stage: "input_accepted", effects: [{ kind: "terminal", role: "agent", id: "term_original" }] } }, { state: "absent" }]) {
    f.put("native.json", observation);
    const result = f.resume(); expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1); expect(listSupplements(f.dir)).toHaveLength(0);
  }
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
});

test.each(["compact", "bare"])("a %s initial ready response waits for the original full receipt without another start", (mode) => {
  const f = fixture(mode); f.completed();
  const first = f.resume(); expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1); expect(listSupplements(f.dir)).toHaveLength(0);
  const second = f.resume(); expect(second.exitCode, second.stderr.toString()).toBe(0);
  expect(listSupplements(f.dir)[0]?.terminal).toBe("term_original");
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
});

test("an interrupted startup caller preserves diagnostics and only observes its reserved request", () => {
  const f = fixture("interrupted");
  const first = f.resume(); expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1);
  const launch = JSON.parse(readFileSync(resolve(f.dir, "coordinator-launches", keyOf("prepare-once") + ".json"), "utf8"));
  expect(launch.diagnostic.signal).toBe("SIGTERM"); expect(launch.diagnostic.stderr).toContain("startup caller interrupted");
  f.completed(); f.resume();
  expect(listSupplements(f.dir)).toHaveLength(1); expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
});

test("initial ready receipt uses effects terminal identity and verifies native ownership before registration", () => {
  const f = fixture("ready"); f.completed();
  const result = f.resume(); expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(listSupplements(f.dir)[0]).toMatchObject({ task: "task_original", dispatch: "ctx_original", terminal: "term_original" });
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
  expect(f.calls().some(args => args[1] === "dispatch-show")).toBe(true);
  const wrong = fixture("ready"); wrong.completed({ dispatchPatch: { creator_handle: "other" } }); wrong.resume();
  expect(listSupplements(wrong.dir)).toHaveLength(0); expect(pendingCoordinatorDecisions(wrong.dir)).toHaveLength(1);
});

test.each(["receipt", "task", "dispatch", "coordinator"])("unknown startup cannot adopt a completed request with wrong %s identity", (wrong) => {
  const f = fixture(); f.resume();
  f.completed(wrong === "receipt" ? { receipt: { runId: "other", taskId: "task_original", dispatchId: "ctx_original", state: "ready" } }
    : wrong === "task" ? { taskPatch: { run_id: "other" } }
    : { dispatchPatch: wrong === "dispatch" ? { id: "ctx_other" } : { creator_handle: "other" } });
  f.resume();
  expect(listSupplements(f.dir)).toHaveLength(0); expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1);
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
});

test.each(["complete", "cancelled"])("ended Run %s reconciles only an already reserved original startup", (stage) => {
  const f = fixture(); f.resume(); f.completed();
  f.put("workflow-state.json", { run_id: "controller", stage, artifacts: {} });
  const result = f.resume(); expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(listSupplements(f.dir)[0]).toMatchObject({ task: "task_original", dispatch: "ctx_original", source_stage: "clarify" });
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(0);
  expect(JSON.parse(readFileSync(resolve(f.dir, "workflow-state.json"), "utf8")).stage).toBe(stage);
  expect(listNotifications(f.dir).find(item => item.kind === "supplement_start")?.status).toBe("obsolete");
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
  const fresh = fixture(); fresh.put("workflow-state.json", { run_id: "controller", stage, artifacts: {} });
  expect(fresh.resume().exitCode).toBe(0);
  expect(fresh.calls().some(args => args[1] === "worker-start")).toBe(false);
});

test("unknown startup is a stable coordinator matter through terminal resume and retires on definitive failure", () => {
  const f = fixture(); f.resume();
  const before = listNotifications(f.dir).find(item => item.kind === "supplement_start");
  expect(before).toBeDefined();
  const launch = JSON.parse(readFileSync(resolve(f.dir, "coordinator-launches", keyOf("prepare-once") + ".json"), "utf8"));
  expect(before?.body).toContain(launch.request_id); expect(before?.body).toContain("operation_unknown");
  expect(before?.body).toContain(resolve(f.dir, "coordinator-launches", keyOf("prepare-once") + ".json"));
  f.put("workflow-state.json", { run_id: "controller", stage: "cancelled", artifacts: {} });
  f.put("native.json", { state: "absent" });
  expect(f.resume().exitCode).toBe(0); expect(f.resume().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(resolve(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ mode: "awaiting_decision", reason: "supplement_start_unknown", stage: "cancelled" });
  const matters = listNotifications(f.dir).filter(item => item.kind === "supplement_start");
  expect(matters).toHaveLength(1); expect(matters[0].id).toBe(before!.id);
  expect(matters[0].instance_id).toBe(before!.instance_id); expect(matters[0].attempts).toHaveLength(1);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(1);
  f.put("native.json", { state: "completed", receipt: { runId: "run_test", state: "failed", failedStage: "setup", lastError: "setup failed", effects: [] } });
  expect(f.resume().exitCode).toBe(0);
  expect(pendingCoordinatorDecisions(f.dir)).toHaveLength(0);
  expect(listNotifications(f.dir).find(item => item.id === before!.id)?.status).toBe("obsolete");
  expect(f.calls().filter(args => args[1] === "worker-start")).toHaveLength(1);
});
