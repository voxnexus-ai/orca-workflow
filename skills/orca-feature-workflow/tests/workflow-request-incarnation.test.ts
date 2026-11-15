import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("historical turn_started on a replaced process does not recover the current worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-request-incarnation-"));
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "run_test", request: "r", stage: "spec", repo_path: dir, artifacts: {} }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: dir, poll_seconds: 1 }));
  const receipt = join(dir, "receipt.json"), pending = join(dir, "runner-pending.json"), calls = join(dir, "calls"), fake = join(dir, "fake-orca");
  writeFileSync(receipt, JSON.stringify({ run: "run_test", from: "term_coordinator", worktree: `path:${dir}`, state: "send_outcome_unknown", task: "task_original", dispatch: "ctx_original", terminal: "term_original", request_id: "request_original", preamble: "original prompt", turn_started: false }));
  writeFileSync(pending, JSON.stringify({ stage: "spec", phase: "dispatching", handoff: join(dir, "handoff.json"), dispatch_receipt: receipt, task: "task_original", terminal: "term_original", sent_at: new Date().toISOString() }));
  writeFileSync(fake, `#!/usr/bin/env python3
import json,sys
args=sys.argv[1:]
with open(${JSON.stringify(calls)},'a') as f: f.write(json.dumps(args)+'\\n')
action=args[:2]
if action==['terminal','wait']: result={'wait':{'satisfied':True,'status':'running'}}
elif action==['orchestration','task-list']: result={'tasks':[{'id':'task_original','run_id':'run_test','created_by_terminal_handle':'term_coordinator','status':'dispatched','dispatch_id':'ctx_original','assignee_handle':'term_original'}]}
elif action==['orchestration','dispatch-show']: result={'dispatch':{'id':'ctx_original','run_id':'run_test','task_id':'task_original','creator_handle':'term_coordinator','assignee_handle':'term_original'}}
elif action==['terminal','send']: result={'send':{'prompt':{'stages':['input_accepted','turn_started'],'observation':'incarnation_replaced','requestId':'request_original','processIncarnation':'old-process'}},'mutation':{'replayed':True}}
else: result={}
print(json.dumps({'ok':True,'result':result}))
`);
  chmodSync(fake, 0o755);
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../scripts/workflow-runner.ts"), "resume", "--run-dir", dir], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake },
  });
  try {
    for (let i = 0; i < 2000; i++) {
      if (JSON.parse(readFileSync(receipt, "utf8")).prompt_retried || child.exitCode !== null) break;
      await Bun.sleep(30);
    }
    // Allow the public retry to return before checking its consumer's decision.
    await Bun.sleep(200);
    expect(JSON.parse(readFileSync(receipt, "utf8")).turn_started).not.toBe(true);
    expect(JSON.parse(readFileSync(pending, "utf8")).phase).toBe("dispatching");
    expect(existsSync(calls)).toBe(true);
    const argv = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(argv.filter(args => args[0] === "orchestration" && args[1] === "task-create")).toHaveLength(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
});
