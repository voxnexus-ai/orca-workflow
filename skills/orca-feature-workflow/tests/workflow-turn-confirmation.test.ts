import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { submitCoordinatorDecision, workflowStateVersion } from "../scripts/workflow-coordinator";
import { claimInboxEntry, listInbox } from "../scripts/workflow-inbox";

async function until(check: () => boolean) {
  for (let i = 0; i < 3000 && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}

for (const variant of ["previous", "retry", "parallel", "parallel-ready", "parallel-nonresident", "identity-change", "missing-task"] as const) test(`startup confirmation timeout keeps receiver alive (${variant}) and recovers the original Task`, async () => {
  const retried = variant !== "retry", parallel = variant.startsWith("parallel");
  const dir = mkdtempSync(join(tmpdir(), "turn-confirmation-"));
  const receipt = join(dir, "receipt.json"), pending = join(dir, "runner-pending.json");
  writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({run_id:"controller",request:"request",stage:"docs_update",artifacts:{}}));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({run_dir:dir,orca_run:"run_test",coordinator:"term_coordinator",worktree:dir,poll_seconds:0.05,question_router_enabled:true,resident:variant!=="parallel-nonresident"}));
  writeFileSync(receipt, JSON.stringify({run:"run_test",from:"term_coordinator",worktree:`path:${dir}`,terminal:"term_worker",task:"task_original",dispatch:"ctx_original",state:"send_outcome_unknown",prompt_retried:retried,request_id:"original_request",preamble:"original task prompt"}));
  writeFileSync(pending, JSON.stringify({stage:"docs_update",task:"task_original",terminal:"term_worker",phase:"dispatching",dispatch_receipt:receipt,sent_at:new Date(Date.now()-60000).toISOString(),handoff:join(dir,"handoff.json")}));
  const loadPending = () => JSON.parse(readFileSync(parallel ? join(dir,"parallel-implementation.json") : pending,"utf8"));
  if (parallel) {
    const plan = join(dir,"plan.md");
    const tasks=[
      {id:"TASK-01",description:"first",depends_on:[],owned_paths:["one.ts"],validation:["check"]},
      {id:"TASK-02",description:"second",depends_on:[],owned_paths:["two.ts"],validation:["check"]}
    ];
    if (variant === "parallel-ready") tasks.push({id:"TASK-03",description:"third",depends_on:[],owned_paths:["three.ts"],validation:["check"]});
    writeFileSync(plan, "```workflow-work-packages\n" + JSON.stringify({version:1,integration_owner:"coordinator",tasks}) + "\n```\n");
    const digest = createHash("sha256").update(readFileSync(plan)).digest("hex");
    writeFileSync(join(dir,"workflow-state.json"),JSON.stringify({run_id:"controller",request:"request",stage:"implement",artifacts:{plan:{path:plan,sha256:digest}}}));
    writeFileSync(join(dir,"second-receipt.json"), JSON.stringify({...JSON.parse(readFileSync(receipt,"utf8")),task:"task_second",dispatch:"ctx_second",terminal:"term_second",state:"turn_started",turn_started:true}));
    const first = JSON.parse(readFileSync(pending,"utf8"));
    writeFileSync(join(dir,"parallel-implementation.json"),JSON.stringify({plan_sha256:digest,baseline_dirty:{},packages:{
      "TASK-01":{...first,id:"TASK-01"},
      "TASK-02":{id:"TASK-02",phase:"dispatching",dispatch_receipt:join(dir,"second-receipt.json"),sent_at:new Date().toISOString(),handoff:join(dir,"second-handoff.json"),task_file:join(dir,"second-task.txt")}
    }}));
    if (variant === "parallel-ready") {
      const progress=loadPending(); progress.packages["TASK-03"]={id:"TASK-03",phase:"pending",dispatch_receipt:join(dir,"third-receipt.json"),handoff:join(dir,"third-handoff.json"),task_file:join(dir,"third-task.txt")};
      writeFileSync(join(dir,"parallel-implementation.json"),JSON.stringify(progress));
    }
    // The initial fixture reserves both Tasks; this test does not create workers.
    unlinkSync(pending);
  }
  if (variant === "missing-task") {
    const reservation=loadPending(); delete reservation.task; delete reservation.terminal; delete reservation.phase;
    writeFileSync(pending,JSON.stringify(reservation));
  }
  const fake=join(dir,"orca"), calls=join(dir,"calls");
  writeFileSync(fake, `#!/usr/bin/env python3
import json,sys
from pathlib import Path
a=sys.argv[1:];cmd=' '.join(a[:2]);d=Path(${JSON.stringify(dir)})
with open(d/'calls','a') as f:f.write(json.dumps(a)+'\\n')
r={}
if cmd=='orchestration check':
 r={'messages':[]}
 if '--ack' not in a and (d/'deliver').exists():r={'deliveryId':'delivery_test','messages':[{'id':'msg_after_timeout','run_id':'run_test','type':'escalation','body':'still working','from_handle':'term_worker'}]}
elif cmd=='orchestration task-list':r={'tasks':[{'id':t,'run_id':'run_test','created_by_terminal_handle':'term_coordinator','status':'dispatched'} for t in ['task_original','task_second','task_third']]}
elif cmd=='orchestration dispatch-show':
 second=a[a.index('--task')+1]=='task_second'
 third=a[a.index('--task')+1]=='task_third'
 count=int((d/'dispatch-count').read_text())+1 if (d/'dispatch-count').exists() else 1
 (d/'dispatch-count').write_text(str(count))
 r={'dispatch':{'id':'ctx_third' if third else ('ctx_second' if second else 'ctx_original'),'task_id':'task_third' if third else ('task_second' if second else 'task_original'),'run_id':'run_test','creator_handle':'term_coordinator','assignee_handle':'term_wrong' if ${JSON.stringify(variant)}=='identity-change' and count>=2 else ('term_third' if third else ('term_second' if second else 'term_worker')),'last_heartbeat_at':'2026-10-08T00:00:00Z' if second or (d/'heartbeat').exists() else None}}
elif cmd=='terminal read':r={'terminal':{'tail':[]}}
elif cmd=='terminal show':r={'terminal':{'handle':a[a.index('--terminal')+1],'connected':True,'writable':True,'worktreePath':str(d),'agentIdentity':'claude' if a[a.index('--terminal')+1]=='term_third' else 'codex','ptyId':'pty_third','incarnationId':'inc_third'}}
elif cmd=='terminal send':r={'send':{'prompt':{'stages':['input_accepted'] if a[a.index('--terminal')+1]=='term_worker' else ['input_accepted','turn_started'],'requestId':'original_request' if a[a.index('--terminal')+1]=='term_worker' else 'notice_request'}}}
elif cmd=='terminal create':r={'terminal':{'handle':'term_third','ptyId':'pty_third','incarnationId':'inc_third'}}
elif cmd=='terminal rename':r={}
elif cmd=='terminal wait':r={'wait':{'satisfied':True,'status':'running'}}
elif cmd=='orchestration task-create':r={'task':{'id':'task_third'}}
elif cmd=='orchestration dispatch':r={'dispatch':{'id':'ctx_third','assignee_handle':'term_third'},'preamble':'third task'}
else:sys.exit(99)
print(json.dumps({'ok':True,'result':r}))
`);chmodSync(fake,0o755);
  const child=Bun.spawn([process.execPath,resolve(import.meta.dir,"../scripts/workflow-runner.ts"),"resume","--run-dir",dir],{stdout:"pipe",stderr:"pipe",env:{...process.env,ORCA_ADE_BIN:fake,ORCA_WORKFLOW_TURN_WAIT_SECONDS:"0"}});
  try {
    if (variant === "parallel-nonresident" || variant === "identity-change") {
      expect(await child.exited).toBe(1);
      const error=await new Response(child.stderr).text();
      expect(error).toContain(variant === "identity-change" ? "Task/Dispatch changed" : "has not confirmed the original agent turn");
      expect((parallel ? loadPending().packages["TASK-01"] : loadPending()).phase).toBe("dispatching");
      return;
    }
    await Bun.sleep(500);
    expect(child.exitCode, child.exitCode === null ? undefined : await new Response(child.stderr).text()).toBeNull();
    await until(()=>existsSync(join(dir,"runner-mode.json")) && JSON.parse(readFileSync(join(dir,"runner-mode.json"),"utf8")).reason==="dispatch_turn_unconfirmed");
    if (variant !== "missing-task") expect((parallel ? loadPending().packages["TASK-01"] : loadPending()).task).toBe("task_original");
    else expect(JSON.parse(readFileSync(receipt,"utf8")).task).toBe("task_original");
    if (parallel) expect(loadPending().packages["TASK-02"].phase).toBe("dispatched");
    if (variant === "parallel-ready") expect(loadPending().packages["TASK-03"]).toMatchObject({phase:"dispatched",task:"task_third"});
    writeFileSync(join(dir,"deliver"),"true");
    await until(()=>listInbox(dir).some(x=>x.id==="msg_after_timeout"));
    claimInboxEntry(dir, "msg_after_timeout");
    submitCoordinatorDecision(dir,{decision_id:"archive-progress",source_ids:["msg_after_timeout"],expected_state_version:workflowStateVersion(dir),action:"archive",reason:"retain progress",affected_tasks:[],verification_scope:["same Task"]});
    await until(()=>!!listInbox(dir).find(x=>x.id==="msg_after_timeout")?.resolved_at);
    if (variant === "parallel-ready") {
      const log=readFileSync(calls,"utf8").trim().split("\n").map(s=>JSON.parse(s));
      expect(log.filter(a=>a[1]==="task-create")).toHaveLength(1);
      expect(log.filter(a=>a[1]==="dispatch")).toHaveLength(1);
      expect((loadPending().packages["TASK-01"])).toMatchObject({phase:"dispatching",task:"task_original"});
      return; // The only new Task belongs to the independent ready package.
    }
    writeFileSync(join(dir,"heartbeat"),"true");
    await until(()=>(parallel ? loadPending().packages["TASK-01"] : loadPending()).phase==="dispatched");
    await until(()=>JSON.parse(readFileSync(join(dir,"runner-mode.json"),"utf8")).mode==="running");
    expect(JSON.parse(readFileSync(receipt,"utf8"))).toMatchObject({task:"task_original",dispatch:"ctx_original",state:"turn_started",turn_started:true});
    expect(child.exitCode).toBeNull();
    const log=readFileSync(calls,"utf8").trim().split("\n").map(s=>JSON.parse(s));
    expect(log.filter(a=>a[1]==="task-create" || a[1]==="dispatch" || a[1]==="close")).toHaveLength(0);
    expect(log.filter(a=>a[0]==="terminal" && a[1]==="send" && a[a.indexOf("--terminal")+1]==="term_worker")).toHaveLength(retried ? 0 : 1);
    expect(log.filter(a=>a[0]==="terminal" && a[1]==="send" && a[a.indexOf("--terminal")+1]==="term_worker").every(a=>a[a.indexOf("--retry-request")+1]==="original_request")).toBe(true);
  } finally {if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);
