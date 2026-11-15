import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

for (const mode of ["missing_context", "accepted_context", "cleanup_exact", "cleanup_replaced", "shared_reference", "active_task", "mismatched_outcome"] as const) test(`legacy author transfers safely: ${mode}`, () => {
  const dir = mkdtempSync(join(tmpdir(), "author-transfer-")), repo = join(dir, "repo"); mkdirSync(repo);
  const runner = resolve(import.meta.dir, "../scripts/workflow-runner.ts"), ctl = resolve(import.meta.dir, "../scripts/workflowctl.ts");
  expect(Bun.spawnSync([process.execPath, ctl, "init", "--run-dir", dir, "--repo", repo, "--request", "local transfer test"]).exitCode).toBe(0);
  const state = join(dir, "workflow-state.json");
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), stage: "report" }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1 }));
  const original = { terminal: "term_legacy", task: "task_original", agent: "codex" };
  const oldReceipt = join(dir,"old-receipt.json"), oldHandoff = join(dir,"handoffs","accepted-old.json");
  if (mode !== "missing_context") {
    mkdirSync(join(dir,"handoffs"), {recursive:true});
    writeFileSync(oldReceipt,JSON.stringify({run:"run_test",worktree:`path:${repo}`,task:original.task,terminal:original.terminal}));
    writeFileSync(oldHandoff,JSON.stringify({stage:"create_pr",outcome:"done",accepted_at:new Date().toISOString(),dispatch_receipt:oldReceipt}));
  }
  writeFileSync(join(dir, "authors.json"), JSON.stringify({ Maintainer: original, ...(mode === "shared_reference" ? {PM:original} : {}) }));
  const fake = join(dir, "fake-orca"), calls = join(dir, "calls");
  writeFileSync(fake, `#!/usr/bin/env python3
import sys,json
from pathlib import Path
a=sys.argv[1:]
with open(${JSON.stringify(calls)},'a') as f:f.write(json.dumps(a)+'\\n')
cmd=' '.join(a[:2]); r={}
if cmd=='terminal show':
 t=a[a.index('--terminal')+1];r={'terminal':{'handle':t,'connected':True,'writable':True,'agentIdentity':'codex','worktreePath':${JSON.stringify(repo)},'ptyId':t+'-pty','incarnationId':('replaced' if t=='term_legacy' and ${JSON.stringify(mode)}=='cleanup_replaced' else 'first')}}
elif cmd=='terminal create':r={'terminal':{'handle':'term_new','ptyId':'term_new-pty','incarnationId':'first'}}
elif cmd=='terminal rename':pass
elif cmd=='terminal wait':r={'wait':{'satisfied':True,'status':'running'}}
elif cmd=='orchestration task-create':r={'task':{'id':'task_new'}}
elif cmd=='orchestration dispatch':r={'dispatch':{'id':'ctx_new'},'preamble':'test'}
elif cmd=='terminal send':r={'send':{'prompt':{'stages':['input_accepted','turn_started'],'requestId':'req_new'}}}
elif cmd=='orchestration task-list':
 r={'tasks':[{'id':'task_new','run_id':'run_test','created_by_terminal_handle':'term_coordinator','status':'blocked'}]}
 if ${JSON.stringify(mode)} in ['cleanup_exact','cleanup_replaced','shared_reference','active_task','mismatched_outcome']:r['tasks'].append({'id':'task_original','run_id':'run_test','created_by_terminal_handle':'term_coordinator','status':'completed','result':json.dumps({'reportedBy':'term_legacy','outcome':'failed' if ${JSON.stringify(mode)}=='mismatched_outcome' else 'succeeded'})})
 if ${JSON.stringify(mode)}=='active_task':r['tasks'].append({'id':'task_other','run_id':'run_test','status':'dispatched','assignee_handle':'term_legacy'})
elif cmd=='orchestration dispatch-show':
 old=a[a.index('--task')+1]=='task_original';r={'dispatch':{'id':'ctx_old' if old else 'ctx_new','task_id':'task_original' if old else 'task_new','run_id':'run_test','creator_handle':'term_coordinator','assignee_handle':'term_legacy' if old else 'term_new','process_incarnation':'term_legacy-pty:first'}}
elif cmd=='terminal close':r={'close':{'ptyKilled':True}}
elif cmd=='orchestration run-show':r={'run':{'id':'run_test','coordinator_handle':'term_coordinator'}}
else:sys.exit(99)
print(json.dumps({'ok':True,'result':r}))
`); chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, runner, "resume", "--run-dir", dir], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  const log = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(log.filter(a => a[0]==="terminal" && a[1]==="create")).toHaveLength(1);
  expect(log.filter(a => a[0]==="terminal" && a[1]==="send").every(a => a[a.indexOf("--terminal")+1]!=="term_legacy")).toBe(true);
  expect(log.filter(a => a[1]==="task-create")).toHaveLength(1);
  const transfer = readdirSync(join(dir, "author-transfers")); expect(transfer).toHaveLength(1);
  const record = JSON.parse(readFileSync(join(dir, "author-transfers", transfer[0]), "utf8"));
  expect(record.original).toMatchObject(original);
  expect(log.filter(a=>a[0]==="terminal" && a[1]==="close")).toHaveLength(mode === "cleanup_exact" ? 1 : 0);
  expect(record.cleanup).toBe(mode === "cleanup_exact" ? "closed" : "needs_identity_check");
  const pending = JSON.parse(readFileSync(join(dir, "runner-pending.json"), "utf8"));
  expect(pending.task).toBe("task_new"); expect(pending.terminal).toBe("term_new");
  const taskBody = readFileSync(pending.task_file ?? readdirSync(join(dir,"tasks")).map(n=>join(dir,"tasks",n))[0],"utf8");
  if (mode !== "missing_context") expect(taskBody).toContain(oldHandoff);
  else expect(taskBody).toContain('"missing_accepted_handoff":true');
  expect(taskBody).toContain("task_original"); expect(taskBody).not.toContain("已验收的交付");
  expect(JSON.parse(readFileSync(pending.dispatch_receipt,"utf8")).worker_launch.kind).toBe("exec");
  expect(result.stdout.toString()).toContain("author_transfer_required");
});
