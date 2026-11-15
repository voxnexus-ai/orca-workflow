import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claimInboxEntry, listInbox } from "../scripts/workflow-inbox";
import { submitCoordinatorDecision, workflowStateVersion } from "../scripts/workflow-coordinator";
import { authorizeSkip, currentSkipScope, proposeSkip, proposeSkipGroup, listSkipResults } from "../scripts/workflow-skip";

const scripts = resolve(import.meta.dir, "../scripts");
function fixture(closed: boolean, alreadyPlanned = false, missingInput = false, commitFailure = false, parallelCommitFailure = false) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-skip-inflight-")), repo = join(dir, "project");
  mkdirSync(repo);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "base"]).exitCode).toBe(0);
  const ctl = (...args: string[]) => Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), ...args, "--run-dir", dir]);
  const workflowArgs: string[] = [];
  if (missingInput) {
    const workflow = join(dir, "custom-workflow.yaml");
    writeFileSync(workflow, readFileSync(join(scripts, "../workflow.yaml"), "utf8")
      .replace("  create_pr:\n    type: delivery", `  create_pr:\n    input: [${parallelCommitFailure ? "e2e_results" : "unit_results"}]\n    type: delivery`)
      .replace("    next: e2e_verify\n  code_review:", parallelCommitFailure ? "    next: create_pr\n  code_review:" : "    next: e2e_verify\n  code_review:"));
    workflowArgs.push("--workflow", workflow);
  }
  expect(ctl("init", "--repo", repo, "--request", "省略正在运行的文档及复审", ...workflowArgs).exitCode).toBe(0);
  const stateFile = join(dir, "workflow-state.json"), state = JSON.parse(readFileSync(stateFile, "utf8"));
  const unitFile = join(dir, "unit.md"), unitBody = "unit fixture passed\n";
  if (commitFailure) {
    writeFileSync(unitFile, unitBody);
    state.artifacts[parallelCommitFailure ? "e2e_results" : "unit_results"] = { path: unitFile, sha256: createHash("sha256").update(unitBody).digest("hex") };
  }
  state.stage = parallelCommitFailure ? "implement" : "docs_update"; writeFileSync(stateFile, JSON.stringify(state));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const handoff = join(dir, "old-handoff.json"), receipt = join(dir, "dispatch.json");
  writeFileSync(handoff, JSON.stringify({ outcome: "done", artifacts: { related_docs: "old.md" } }));
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${repo}`, task: "task_original", dispatch: "ctx_original", terminal: "term_worker", state: "turn_started", turn_started: true }));
  writeFileSync(join(dir, "runner-pending.json"), JSON.stringify({ stage: "docs_update", task: "task_original", terminal: "term_worker", phase: "dispatched", handoff, dispatch_receipt: receipt, sent_at: new Date().toISOString() }));
  if (parallelCommitFailure) {
    const worker = { id: "TASK-01", task: "task_original", terminal: "term_worker", phase: "dispatched", handoff, dispatch_receipt: receipt, sent_at: new Date().toISOString() };
    writeFileSync(join(dir, "parallel-implementation.json"), JSON.stringify({ plan_sha256: "fixture-plan", packages: { "TASK-01": worker } }));
    unlinkSync(join(dir, "runner-pending.json"));
  }
  writeFileSync(join(dir, "coordinator-hold.json"), JSON.stringify({ decision_id: "hold" }));
  const stages = parallelCommitFailure ? ["implement"] : ["docs_update", "docs_review"], scope = currentSkipScope(dir, repo);
  const proposal = stages.length === 1 ? proposeSkip(dir, stages[0], "缺少本轮实施", scope) : proposeSkipGroup(dir, stages, "没有本轮文稿或复审", scope);
  authorizeSkip(dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation", text: "停止作者，跳过文档和复审",
    at: new Date().toISOString(), source_id: "user", coordinator_reading: { decision: "approve_skip", ...(stages.length === 1 ? { stage: stages[0] } : { stages }) } }, scope);
  if (alreadyPlanned) {
    state.stage = "test_acceptance"; writeFileSync(stateFile, JSON.stringify(state));
    const plan = ctl("skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "用户授权停止文档任务");
    expect(plan.exitCode, plan.stderr.toString()).toBe(0);
    expect(JSON.parse(plan.stdout.toString()).outcome).toBe("planned");
    const plannedState = JSON.parse(readFileSync(stateFile, "utf8")); plannedState.stage = "docs_update";
    writeFileSync(stateFile, JSON.stringify(plannedState));
  }
  const queued = alreadyPlanned ? ctl("apply-planned-skip") : ctl(stages.length === 1 ? "skip-stage" : "skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "用户授权停止文档任务");
  expect(queued.exitCode, queued.stderr.toString()).toBe(0);
  expect(JSON.parse(queued.stdout.toString()).outcome).toBe("queued");
  const calls = join(dir, "calls.jsonl"), fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/usr/bin/env python3
import json,sys,os
args=sys.argv[1:]
with open(${JSON.stringify(calls)},'a') as f: f.write(json.dumps(args)+'\\n')
a=args[:2]
if a==['orchestration','task-list']: result={'tasks':[{'id':'task_original','status':('failed' if any('worker-stop' in line for line in open(${JSON.stringify(calls)})) else 'dispatched'),'run_id':'run_test'}]}
elif a==['orchestration','dispatch-show']: result={'dispatch':{'id':'ctx_original','task_id':'task_original','run_id':'run_test','creator_handle':'term_coordinator','assignee_handle':'term_worker','process_incarnation':'pty:generation1'}}
elif a==['orchestration','check']:
 marker=${JSON.stringify(join(dir, 'deliver-status'))}
 result={'messages':[]}
 if '--ack' in args:
  os.unlink(marker) if os.path.exists(marker) else None
 elif '--peek' not in args and os.path.exists(marker):
  result={'deliveryId':'delivery_commit_status','messages':[{'id':'msg_commit_status','run_id':'run_test','type':'escalation','from_handle':'term_coordinator','body':'inspect incomplete skip'}]}
elif a==['orchestration','run-show']: result={'run':{'coordinator_handle':'term_coordinator'}}
elif a==['terminal','show']: result={'terminal':{'handle':'term_worker','ptyId':'pty','incarnationId':'generation1','connected':True,'worktreePath':${JSON.stringify(repo)}}}
elif a==['terminal','close']:
 ${commitFailure ? `os.unlink(${JSON.stringify(unitFile)}) if os.path.exists(${JSON.stringify(unitFile)}) else None` : 'pass'}
 result={'close':{'ptyKilled':${closed ? "True" : "False"}}}
else: result={}
print(json.dumps({'ok':True,'result':result}))
`);
  chmodSync(fake, 0o755);
  const resume = () => Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", dir], {
    env: { ...process.env, ORCA_ADE_BIN: fake },
  });
  return { dir, handoff, stateFile, calls, resume, ctl, unitFile, unitBody };
}

test("an authorized in-flight skip stops only its worker and excludes the old and late hand-ins", () => {
  const f = fixture(true), result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(state.stage).toBe("create_pr");
  expect(state.history.filter(item => item.outcome === "skipped").map(item => item.from)).toEqual(["docs_update", "docs_review"]);
  const argv = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(argv.filter(item => item[0] === "orchestration" && item[1] === "worker-stop").map(item => item[item.indexOf("--dispatch") + 1])).toEqual(["ctx_original"]);
  expect(argv.filter(item => item[0] === "terminal" && item[1] === "close").map(item => item[item.indexOf("--terminal") + 1])).toEqual(["term_worker"]);
  expect(existsSync(f.handoff)).toBe(false);
  expect(readdirSync(join(f.dir, "handoffs")).some(name => name.startsWith("skipped-"))).toBe(true);
  const pending = JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8"));
  expect(pending.accepted).toBe(true);
  expect(pending.skipped).toBe("task_original");
  writeFileSync(f.handoff, JSON.stringify({ outcome: "done", artifacts: { related_docs: "late.md" } }));
  expect(f.resume().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("create_pr");
  expect(readFileSync(f.calls, "utf8")).not.toContain('"task-create"');
});

test("uncertain worker termination preserves the stage and cannot become a skipped pass", () => {
  const f = fixture(false);
  f.resume();
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("docs_update");
  expect(listSkipResults(f.dir)).toEqual([]);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).accepted).not.toBe(true);
});

test("a fenced fallback still needs actual termination when skip is retried", () => {
 const f = fixture(false);
 expect(f.resume().exitCode).toBe(0);
 const argv1 = readFileSync(f.calls,"utf8").trim().split("\n").map(line=>JSON.parse(line));
 expect(argv1.filter(item=>item[0]==="terminal"&&item[1]==="close")).toHaveLength(1);
 expect(JSON.parse(readFileSync(f.stateFile,"utf8")).stage).toBe("docs_update");
 const q=f.ctl("skip-stages","--stage","docs_update","--stage","docs_review","--reason","再次停止并省略");
 expect(q.exitCode,q.stderr.toString()).toBe(0);
 expect(f.resume().exitCode).toBe(0);
 const argv2=readFileSync(f.calls,"utf8").trim().split("\n").map(line=>JSON.parse(line));

 expect(argv2.filter(item=>item[0]==="terminal"&&item[1]==="close")).toHaveLength(2);
});

test("an existing skip plan settles an active worker and applies while coordinator hold remains", () => {
  const f = fixture(true, true);
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(state.stage).toBe("create_pr");
  expect(state.skip_intents).toHaveLength(1);
  expect(state.skip_intents[0].remaining).toEqual([]);
  expect(listSkipResults(f.dir).map(item => item.stage).sort()).toEqual(["docs_review", "docs_update"]);
  expect(existsSync(join(f.dir, "coordinator-hold.json"))).toBe(true);
});


test("rejected skip validates downstream inputs before stopping or archiving its worker", () => {
  const f = fixture(true, false, true);
  const before = readFileSync(f.stateFile, "utf8");
  const pendingBefore = readFileSync(join(f.dir, "runner-pending.json"), "utf8");
  const handoffBefore = readFileSync(f.handoff, "utf8");
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
  const argv = existsSync(f.calls) ? readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  expect(argv.filter(item => item[0] === "orchestration" && item[1] === "worker-stop")).toHaveLength(0);
  expect(argv.filter(item => item[0] === "terminal" && item[1] === "close")).toHaveLength(0);
  expect(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).toBe(pendingBefore);
  expect(readFileSync(f.handoff, "utf8")).toBe(handoffBefore);
  expect(listSkipResults(f.dir)).toEqual([]);
  expect(result.stdout.toString() + result.stderr.toString()).toContain("missing artifact unit_results");
});


test("active-worker skip preflight validates without submitting another decision or changing state", () => {
  const f = fixture(true);
  const before = readFileSync(f.stateFile, "utf8");
  const pendingBefore = readFileSync(join(f.dir, "runner-pending.json"), "utf8");
  const decisions = readdirSync(join(f.dir, "coordinator-decisions")).sort();
  const result = f.ctl("skip-stages", "--stage", "docs_update", "--stage", "docs_review", "--reason", "预检授权文档跳过", "--check-only");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ outcome: "validated", stage: "create_pr" });
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
  expect(readFileSync(join(f.dir, "runner-pending.json"), "utf8")).toBe(pendingBefore);
  expect(readdirSync(join(f.dir, "coordinator-decisions")).sort()).toEqual(decisions);
  expect(listSkipResults(f.dir)).toEqual([]);
  expect(existsSync(f.handoff)).toBe(true);
  expect(existsSync(join(f.dir, "skip-stops"))).toBe(false);
});

test("skip preflight refuses a pending change journal without recovering or deleting it", () => {
  const f = fixture(true);
  const journal = join(f.dir, "change-application.json");
  writeFileSync(journal, "unrecovered change journal\n");
  const before = readFileSync(f.stateFile, "utf8");
  const result = f.ctl("skip-stages", "--stage", "docs_update", "--stage", "docs_review", "--reason", "预检", "--check-only");
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("pending change application recovered first");
  expect(result.stderr.toString()).not.toContain("workflowctl recovery:");
  expect(readFileSync(journal, "utf8")).toBe("unrecovered change journal\n");
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
  expect(existsSync(f.handoff)).toBe(true);
});


test("a skip commit failure after worker stop stays durable and never automatically redispatches", () => {
  const f = fixture(true, false, true, true);
  const holdFile = join(f.dir, "coordinator-hold.json");
  unlinkSync(holdFile);
  const before = readFileSync(f.stateFile, "utf8");
  const result = f.resume();
  const calls = () => readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls().filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
  expect(calls().filter(a => a[0] === "orchestration" && a[1] === "task-create")).toHaveLength(0);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8"))).toMatchObject({ skipped: "task_original", accepted: true });
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ mode: "awaiting_decision", reason: "skip_commit_incomplete" });
  expect(calls().filter(a => a[0] === "orchestration" && a[1] === "worker-stop")).toHaveLength(1);
  expect(readdirSync(join(f.dir, "handoffs")).filter(n => n.startsWith("skipped-"))).toHaveLength(1);
  expect(f.resume().exitCode).toBe(0);
  expect(calls().filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
  expect(calls().filter(a => a[0] === "orchestration" && a[1] === "worker-stop")).toHaveLength(1);
  expect(listSkipResults(f.dir)).toEqual([]);
  // The original unit receipt is restored; a new public decision can finish the authorized skip.
  writeFileSync(f.unitFile, f.unitBody);
  writeFileSync(holdFile, JSON.stringify({ decision_id: "fixture-hold-after-recovery" }));
  expect(f.ctl("skip-stages", "--stage", "docs_update", "--stage", "docs_review", "--reason", "材料恢复后按原授权完成").exitCode).toBe(0);
  expect(f.resume().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("create_pr");
  expect(calls().filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
  expect(readdirSync(join(f.dir, "handoffs")).filter(n => n.startsWith("skipped-"))).toHaveLength(1);
});


test("an uncommitted parallel skip does not recreate its packages after restart", () => {
  const f = fixture(true, false, true, true, true);
  unlinkSync(join(f.dir, "coordinator-hold.json"));
  const before = readFileSync(f.stateFile, "utf8");
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
  expect(existsSync(join(f.dir, "parallel-implementation.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ reason: "skip_commit_incomplete" });
  expect(f.resume().exitCode).toBe(0);
  expect(existsSync(join(f.dir, "parallel-implementation.json"))).toBe(false);
  const calls = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(a => a[0] === "orchestration" && a[1] === "worker-stop")).toHaveLength(1);
  expect(calls.filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
  expect(calls.filter(a => a[0] === "orchestration" && a[1] === "task-create")).toHaveLength(0);
  expect(readdirSync(join(f.dir, "skip-stops")).filter(n => n.endsWith("-parallel.json"))).toHaveLength(1);
  expect(listSkipResults(f.dir)).toEqual([]);
});


test("resident skip commit failure keeps receiving and resolving messages across restart", async () => {
  const f = fixture(true, false, true, true);
  unlinkSync(join(f.dir, "coordinator-hold.json"));
  expect(f.resume().exitCode).toBe(0);
  const config = join(f.dir, "runner.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), question_router_enabled: true, resident: true, poll_seconds: 0.05 }));
  const start = () => Bun.spawn([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ORCA_ADE_BIN: join(f.dir, "fake-orca"), ORCA_WORKFLOW_QUOTA_FILE: join(f.dir, "quota.json") } });
  const until = async (check: () => boolean) => { for (let i = 0; i < 1500 && !check(); i++) await Bun.sleep(40); expect(check()).toBe(true); };
  let child = start();
  try {
    writeFileSync(join(f.dir, "deliver-status"), "status");
    await until(() => listInbox(f.dir).some(item => item.id === "msg_commit_status"));
    claimInboxEntry(f.dir, "msg_commit_status");
    submitCoordinatorDecision(f.dir, { decision_id: "archive-commit-status", source_ids: ["msg_commit_status"], expected_state_version: workflowStateVersion(f.dir),
      action: "archive", reason: "read the incomplete commit status", affected_tasks: [], verification_scope: ["same Run keeps receiving without redispatch"] });
    await until(() => !!listInbox(f.dir).find(item => item.id === "msg_commit_status")?.resolved_at);
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM"); await child.exited;
    // A restart resumes the wait it left: the mode it recorded already says so and is not rewritten.
    // The restarted runner's own receiving rounds show it is up.
    const callsBefore = readFileSync(f.calls, "utf8").trim().split("\n").length;
    child = start();
    await until(() => readFileSync(f.calls, "utf8").trim().split("\n").length >= callsBefore + 4);
    await Bun.sleep(200);
    expect(child.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ reason: "skip_commit_incomplete" });
    const calls = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
    expect(calls.filter(a => a[0] === "orchestration" && a[1] === "task-create")).toHaveLength(0);
    expect(calls.filter(a => a[0] === "orchestration" && a[1] === "worker-stop")).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(f.dir, "runner-pending.json"), "utf8"))).toMatchObject({ skipped: "task_original" });
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); await child.exited; }
}, 300_000);


test("a newly authorized skip settles the prior stopped commit obligation", () => {
  const f = fixture(true, false, true, true);
  const holdFile = join(f.dir, "coordinator-hold.json");
  unlinkSync(holdFile);
  expect(f.resume().exitCode).toBe(0);
  const stopsDir = join(f.dir, "skip-stops");
  const stopPath = join(stopsDir, readdirSync(stopsDir).find(name => /^[a-f0-9]{64}\.json$/.test(name))!);
  const originalStop = JSON.parse(readFileSync(stopPath, "utf8"));
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ reason: "skip_commit_incomplete" });
  writeFileSync(f.unitFile, f.unitBody);
  const stages = ["docs_update", "docs_review"], scope = currentSkipScope(f.dir, join(f.dir, "project"));
  const proposal = proposeSkipGroup(f.dir, stages, "新的明确授权恢复原停止义务", scope);
  authorizeSkip(f.dir, proposal.id, { kind: "user_skip_authorization", actor: "owner", channel: "conversation",
    text: "材料恢复后，以这次新授权跳过文档和复审", at: new Date().toISOString(), source_id: "user-new-authorization",
    coordinator_reading: { decision: "approve_skip", stages } }, scope);
  expect(proposal.id).not.toBe(originalStop.skip_proposal);
  // A normal hold prevents downstream dispatch; it must not hide an unresolved old stop obligation.
  writeFileSync(holdFile, JSON.stringify({ decision_id: "hold-after-new-authorization" }));
  const applied = f.ctl("skip-stages", ...stages.flatMap(stage => ["--stage", stage]), "--reason", "按新授权恢复");
  expect(applied.exitCode, applied.stderr.toString()).toBe(0);
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  expect(state.stage).toBe("create_pr");
  expect(state.history.filter((item: any) => item.outcome === "skipped").map((item: any) => item.details.skip_proposal)).toEqual([proposal.id, proposal.id]);
  expect(listSkipResults(f.dir).filter(item => item.authorization.proposal_id === proposal.id).map(item => item.stage).sort()).toEqual([...stages].sort());
  expect(f.resume().exitCode).toBe(0);
  const calls = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
  expect(calls.filter(a => a[0] === "orchestration" && a[1] === "task-create")).toHaveLength(0);
  expect(calls.filter(a => a[0] === "orchestration" && a[1] === "worker-stop")).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ reason: "coordinator_hold" });
  expect(JSON.parse(readFileSync(stopPath, "utf8")).resolution).toBeDefined();
}, 300_000);


test("skip history without a formal result cannot settle a stopped commit obligation", () => {
  const f = fixture(true, false, true, true);
  unlinkSync(join(f.dir, "coordinator-hold.json"));
  expect(f.resume().exitCode).toBe(0);
  const stopsDir = join(f.dir, "skip-stops");
  const stopPath = join(stopsDir, readdirSync(stopsDir).find(name => /^[a-f0-9]{64}\.json$/.test(name))!);
  const originalStop = JSON.parse(readFileSync(stopPath, "utf8"));
  const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
  // Recovery must inspect evidence, not infer a formal commit from this history field alone.
  state.history.push({ at: new Date().toISOString(), from: "docs_update", to: "docs_review", outcome: "skipped",
    details: { skip_proposal: originalStop.skip_proposal } });
  state.stage = "docs_review";
  writeFileSync(f.stateFile, JSON.stringify(state));
  expect(listSkipResults(f.dir)).toEqual([]);
  expect(f.resume().exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(f.dir, "runner-mode.json"), "utf8"))).toMatchObject({ reason: "skip_commit_incomplete" });
  expect(JSON.parse(readFileSync(stopPath, "utf8")).resolution).toBeUndefined();
  const calls = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(a => a[0] === "terminal" && a[1] === "create")).toHaveLength(0);
  expect(calls.filter(a => a[0] === "orchestration" && a[1] === "task-create")).toHaveLength(0);
  expect(calls.filter(a => a[0] === "orchestration" && a[1] === "worker-stop")).toHaveLength(1);
}, 300_000);

test("a chat coordinator can stop its own Dispatch and skip without a task terminal creator", () => {
  const f = fixture(true), config = join(f.dir, "runner.json"), fake = join(f.dir, "fake-orca");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), coordinator: "orca_session_id:chat-one" }));
  writeFileSync(fake, readFileSync(fake, "utf8").replace("'creator_handle':'term_coordinator'", "'creator_handle':None,'creator_orca_session_id':'chat-one'"));
  const result = f.resume();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(readFileSync(f.stateFile, "utf8")).stage).toBe("create_pr");
  const calls: string[][] = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(args => args[0] === "orchestration" && args[1] === "worker-stop")).toHaveLength(1);
});
