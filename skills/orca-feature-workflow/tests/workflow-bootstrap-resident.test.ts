import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync, unlinkSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claimInboxEntry, listInbox } from "../scripts/workflow-inbox";
import { submitCoordinatorDecision, workflowStateVersion, pendingCoordinatorDecisions } from "../scripts/workflow-coordinator";

async function until(check: () => boolean, attempts = 3000) {
  for (let i = 0; i < attempts && !check(); i++) await Bun.sleep(20);
  expect(check()).toBe(true);
}
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
function setup(variant = "resident") {
  const dir = mkdtempSync(join(tmpdir(), "bootstrap-resident-"));
  const receipt = join(dir, "receipt.json"), pending = join(dir, "runner-pending.json"), calls = join(dir, "calls");
  writeFileSync(join(dir,"workflow-state.json"),JSON.stringify({run_id:"controller",request:"bootstrap",stage:"docs_update",artifacts:{}}));
  writeFileSync(join(dir,"runner.json"),JSON.stringify({run_dir:dir,orca_run:"run_test",coordinator:"term_coordinator",worktree:dir,poll_seconds:0.05,question_router_enabled:true,resident:variant!=="nonresident",worker_agent:"codex"}));
  const failed:any={run:"run_test",from:"term_coordinator",worktree:`path:${dir}`,terminal:"term_old",created_instance:"pty:inc",state:"failed_needs_inspection",failure_kind:"bootstrap_readiness",task_creation_attempted:false,readiness:[{error:"timeout"},{error:"timeout"}],error:"readiness failed"};
  if(variant==="unknown") delete failed.task_creation_attempted;
  if(variant==="identity") failed.run="run_other";
  if(variant==="identity-unconfirmed" || variant==="identity-forged") {
    failed.bootstrap_failure="identity_unconfirmed";
    failed.expected_agent="codex";
    failed.readiness=[{satisfied:true,status:"running"}];
    failed.identity_checks=Array.from({length:10},()=>({instance:variant==="identity-forged"?"other:instance":"pty:inc",connected:true,writable:true,agent:null,worktree:dir}));
  }
  writeFileSync(receipt,JSON.stringify(failed));
  writeFileSync(pending,JSON.stringify({stage:"docs_update",handoff:join(dir,"handoff.json"),task_file:join(dir,"task.txt"),dispatch_receipt:receipt,phase:"dispatching",sent_at:new Date().toISOString()}));
  const fake=join(dir,"orca");
  writeFileSync(fake,`#!/usr/bin/env python3
import json,sys
from pathlib import Path
a=sys.argv[1:];cmd=' '.join(a[:2]);d=Path(${JSON.stringify(dir)})
with open(d/'calls','a') as f:f.write(json.dumps(a)+'\\n')
r={}
if cmd=='orchestration check':
 r={'messages':[]}
 if '--ack' not in a and (d/'deliver').exists():r={'deliveryId':'delivery_test','messages':[{'id':'msg_progress','run_id':'run_test','type':'escalation','body':'check bootstrap','from_handle':'term_coordinator'}]}
elif cmd=='orchestration task-list':
 r={'tasks':[{'id':'task_new','run_id':'run_test','created_by_terminal_handle':'term_coordinator','status':'dispatched'}] if (d/'created-task').exists() else []}
 if (d/'occupying-task').exists():
  status=(d/'occupying-task').read_text()
  task={'id':'task_held','run_id':'run_test','created_by_terminal_handle':'term_coordinator','status':'completed' if status=='unproven-completed' else status,'assignee_handle':'term_old','dispatch_id':'ctx_held','spec':'a different earlier brief'}
  if status=='completed':task['result']=json.dumps({'provenance':'worker_report','reportedBy':'term_old','outcome':'succeeded'})
  r['tasks'].append(task)
elif cmd=='orchestration task-create':
 (d/'created-task').write_text('true');r={'task':{'id':'task_new'}}
elif cmd=='orchestration dispatch':r={'dispatch':{'id':'ctx_new','assignee_handle':'term_new'},'preamble':'real assigned brief'}
elif cmd=='orchestration dispatch-show':
 held=a[a.index('--task')+1]=='task_held'
 r={'dispatch':{'id':'ctx_held' if held else 'ctx_new','task_id':'task_held' if held else 'task_new','run_id':'run_test','creator_handle':'term_coordinator','assignee_handle':'term_old' if held else 'term_new','last_heartbeat_at':'2026-10-08T00:00:00Z'}}
elif cmd=='terminal read':r={'terminal':{'tail':[]}}
elif cmd=='terminal show':r={'terminal':{'handle':a[a.index('--terminal')+1],'ptyId':'pty','incarnationId':'inc','connected':True,'writable':True,'worktreePath':str(d),'agentIdentity':'codex'}}
elif cmd=='terminal send':r={'send':{'prompt':{'stages':['input_accepted','turn_started'],'requestId':'notice'}}}
elif cmd=='terminal create':r={'terminal':{'handle':'term_new','ptyId':'pty','incarnationId':'inc'}}
elif cmd=='terminal rename':r={}
elif cmd=='terminal wait':r={'wait':{'satisfied':(d/'ready').exists(),'status':'running'}}
else:sys.exit(99)
print(json.dumps({'ok':True,'result':r}))
`);chmodSync(fake,0o755);
  const start=()=>Bun.spawn([process.execPath,resolve(import.meta.dir,"../scripts/workflow-runner.ts"),"resume","--run-dir",dir],{stdout:"pipe",stderr:"pipe",env:{...process.env,ORCA_ADE_BIN:fake,ORCA_DISPATCH_STARTUP_SECONDS:"0",ORCA_WORKFLOW_QUOTA_FILE:join(dir,"quota.json")}});
  const log=()=>existsSync(calls)?readFileSync(calls,"utf8").trim().split("\n").map(x=>JSON.parse(x) as string[]):[];
  const waiting=()=>existsSync(join(dir,"runner-mode.json"))&&JSON.parse(readFileSync(join(dir,"runner-mode.json"),"utf8")).reason==="dispatch_bootstrap_unready";
  return {dir,receipt,pending,start,log,waiting};
}
for (const variant of ["resident","first-dispatch","nonresident","unknown","identity"]) test(`bootstrap readiness reservation: ${variant}`,async()=>{
 const f=setup(variant);if(variant==="first-dispatch")unlinkSync(f.pending);let child=f.start();
 try {
  if(!["resident","first-dispatch"].includes(variant)) {expect(await child.exited).toBe(1);expect(existsSync(f.pending)).toBe(true);return;}
  await until(f.waiting);expect(child.exitCode).toBeNull();
  writeFileSync(join(f.dir,"deliver"),"true");await until(()=>listInbox(f.dir).some(x=>x.id==="msg_progress"));
  claimInboxEntry(f.dir,"msg_progress");
  submitCoordinatorDecision(f.dir,{decision_id:"archive",source_ids:["msg_progress"],expected_state_version:workflowStateVersion(f.dir),action:"archive",reason:"read progress",affected_tasks:[],verification_scope:["no Task"]});
  await until(()=>!!listInbox(f.dir).find(x=>x.id==="msg_progress")?.resolved_at);
  expect(f.log().filter(a=>a[1]==="create")).toHaveLength(variant==="first-dispatch"?1:0);
  expect(f.log().filter(a=>a[1]==="task-create"||a[1]==="dispatch")).toHaveLength(0);
  child.kill("SIGTERM");await child.exited;child=f.start();await until(f.waiting);await Bun.sleep(200);expect(child.exitCode).toBeNull();
  if(variant==="resident") expect(JSON.parse(readFileSync(f.pending,"utf8")).dispatch_receipt).toBe(f.receipt);
  expect(f.log().filter(a=>a[1]==="create")).toHaveLength(variant==="first-dispatch"?1:0);
  expect(f.log().filter(a=>a[1]==="task-create")).toHaveLength(0);
 }finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);

test("a ready terminal with incomplete identity keeps its pre-Task reservation for public recovery",async()=>{
 const f=setup("identity-unconfirmed"),child=f.start();
 try {
  await until(f.waiting);expect(child.exitCode).toBeNull();
  expect(f.log().filter(a=>a[1]==="task-create")).toHaveLength(0);
  const decision:any={decision_id:"retry-identity",source_ids:[],user_source:{text:"retry checked identity",channel:"coordinator",source_id:"identity-inspection",at:new Date().toISOString()},expected_state_version:workflowStateVersion(f.dir),action:"retry_bootstrap",reason:"same instance and no Task",affected_tasks:[],verification_scope:["identity receipt","no Task"],target_stage:"docs_update",dispatch_receipt:f.receipt,receipt_sha256:hash(f.receipt)};
  writeFileSync(join(f.dir,"ready"),"true");submitCoordinatorDecision(f.dir,decision);
  await until(()=>f.log().filter(a=>a[1]==="task-create").length===1);
  expect(child.exitCode).toBeNull();
 }finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);

test("a forged identity exhaustion receipt does not permit public recovery",async()=>{
 const f=setup("identity-forged"),child=f.start();
 expect(await child.exited).toBe(1);
 expect(f.log().filter(a=>a[1]==="task-create")).toHaveLength(0);
}, 300_000);

for(const success of [false,true]) test(`public bootstrap recovery retries once (${success?"ready":"unready"})`,async()=>{
 const f=setup();const child=f.start();
 try {
  await until(f.waiting);
  const decision:any={decision_id:"retry-one",source_ids:[],user_source:{text:"retry bootstrap only",channel:"coordinator",source_id:"bootstrap-inspection",at:new Date().toISOString()},expected_state_version:workflowStateVersion(f.dir),action:"retry_bootstrap",reason:"checked failed exec and native Tasks",affected_tasks:[],verification_scope:["no Task/text", "same stage"],target_stage:"docs_update",dispatch_receipt:f.receipt,receipt_sha256:hash(f.receipt)};
  if(success)writeFileSync(join(f.dir,"ready"),"true");
  submitCoordinatorDecision(f.dir,decision);
  await until(()=>f.log().filter(a=>a[0]==="terminal"&&a[1]==="create").length===1);
  await until(()=>JSON.parse(readFileSync(f.pending,"utf8")).dispatch_receipt!==f.receipt&&(success?JSON.parse(readFileSync(f.pending,"utf8")).phase==="dispatched":f.waiting()));
  await until(()=>pendingCoordinatorDecisions(f.dir).length===0);
  expect(submitCoordinatorDecision(f.dir,decision).status).toBe("applied");
  await Bun.sleep(300);expect(child.exitCode).toBeNull();
  expect(f.log().filter(a=>a[0]==="terminal"&&a[1]==="create")).toHaveLength(1);
  expect(f.log().filter(a=>a[1]==="task-create")).toHaveLength(success?1:0);
  expect(f.log().filter(a=>a[1]==="dispatch")).toHaveLength(success?1:0);
  expect(f.log().filter(a=>a[0]==="terminal"&&a[1]==="send"&&a[a.indexOf("--terminal")+1]!=="term_coordinator"&&!a.some(x=>typeof x==="string"&&x.startsWith("/rename ")))).toHaveLength(success?1:0);
  expect(JSON.parse(readFileSync(join(f.dir,"workflow-state.json"),"utf8")).stage).toBe("docs_update");
 }finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);

test("an unready parallel package keeps its reservation while another package reconciles",async()=>{
 const f=setup();
 const plan=join(f.dir,"plan.md");const tasks=[{id:"TASK-01",description:"first",depends_on:[],owned_paths:["one.ts"],validation:["check"]},{id:"TASK-02",description:"second",depends_on:[],owned_paths:["two.ts"],validation:["check"]}];
 writeFileSync(plan,"```workflow-work-packages\n"+JSON.stringify({version:1,integration_owner:"coordinator",tasks})+"\n```\n");
 writeFileSync(join(f.dir,"workflow-state.json"),JSON.stringify({run_id:"controller",request:"parallel bootstrap",stage:"implement",artifacts:{plan:{path:plan,sha256:hash(plan)}}}));
 const first=JSON.parse(readFileSync(f.pending,"utf8"));first.id="TASK-01";
 const secondReceipt=join(f.dir,"second-receipt.json");
 writeFileSync(secondReceipt,JSON.stringify({run:"run_test",from:"term_coordinator",worktree:`path:${f.dir}`,terminal:"term_new",task:"task_new",dispatch:"ctx_new",state:"turn_started",turn_started:true}));
 writeFileSync(join(f.dir,"created-task"),"true");
 writeFileSync(join(f.dir,"parallel-implementation.json"),JSON.stringify({plan_sha256:hash(plan),baseline_dirty:{},packages:{"TASK-01":first,"TASK-02":{id:"TASK-02",phase:"dispatching",dispatch_receipt:secondReceipt,sent_at:new Date().toISOString(),handoff:join(f.dir,"second-handoff.json"),task_file:join(f.dir,"second-task.txt")}}}));
 unlinkSync(f.pending);const child=f.start();
 const progress=()=>JSON.parse(readFileSync(join(f.dir,"parallel-implementation.json"),"utf8"));
 try {
  await until(f.waiting);expect(child.exitCode).toBeNull();
  expect(progress().packages["TASK-02"]).toMatchObject({phase:"dispatched",task:"task_new"});
  expect(progress().packages["TASK-01"]).toMatchObject({phase:"dispatching",dispatch_receipt:f.receipt});
  expect(progress().packages["TASK-01"].task).toBeUndefined();
  const common={source_ids:[],user_source:{text:"coordinate",channel:"coordinator",source_id:"parallel-inspection",at:new Date().toISOString()},expected_state_version:workflowStateVersion(f.dir),reason:"parallel exact reservation",affected_tasks:[],verification_scope:["same package"]};
  submitCoordinatorDecision(f.dir,{...common,decision_id:"older-back",action:"back",target_stage:"plan"});
  submitCoordinatorDecision(f.dir,{...common,decision_id:"retry-parallel",action:"retry_bootstrap",target_stage:"implement",package_id:"TASK-01",dispatch_receipt:f.receipt,receipt_sha256:hash(f.receipt)});
  await until(()=>f.log().filter(a=>a[0]==="terminal"&&a[1]==="create").length===1);
  await until(()=>progress().packages["TASK-01"].dispatch_receipt!==f.receipt&&f.waiting());
  expect(child.exitCode).toBeNull();
  expect(progress().packages["TASK-02"]).toMatchObject({phase:"dispatched",task:"task_new"});
  expect(pendingCoordinatorDecisions(f.dir).some(d=>d.decision_id==="older-back")).toBe(true);
  expect(f.log().filter(a=>a[1]==="task-create"||a[1]==="dispatch")).toHaveLength(0);
 }finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);

for (const status of ["blocked", "unknown", "completed", "unproven-completed"]) test(`bootstrap retry checks terminal Task occupancy: ${status}`,async()=>{
 const f=setup();writeFileSync(join(f.dir,"occupying-task"),status);writeFileSync(join(f.dir,"ready"),"true");const child=f.start();
 try {
  await until(f.waiting);
  const decision:any={decision_id:"retry-occupied",source_ids:[],user_source:{text:"retry only when the original terminal is not occupied",channel:"coordinator",source_id:"occupancy-inspection",at:new Date().toISOString()},expected_state_version:workflowStateVersion(f.dir),action:"retry_bootstrap",reason:"verify authoritative Task and Dispatch",affected_tasks:[],verification_scope:["same terminal", "no duplicate Task"],target_stage:"docs_update",dispatch_receipt:f.receipt,receipt_sha256:hash(f.receipt)};
  submitCoordinatorDecision(f.dir,decision);await until(()=>pendingCoordinatorDecisions(f.dir).length===0);
  expect(submitCoordinatorDecision(f.dir,decision).status).toBe(status==="completed"?"applied":"rejected");
  if(status==="completed")await until(()=>f.log().filter(a=>a[1]==="task-create").length===1);
  else {
   expect(JSON.parse(readFileSync(f.pending,"utf8")).dispatch_receipt).toBe(f.receipt);
   expect(f.log().filter(a=>a[1]==="task-create"||a[1]==="dispatch"||a[0]==="terminal"&&a[1]==="create")).toHaveLength(0);
  }
  expect(child.exitCode).toBeNull();
 }finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);

test("parallel successful retry restores running mode",async()=>{
 const f=setup();const plan=join(f.dir,"plan.md");const tasks=[{id:"TASK-01",description:"first",depends_on:[],owned_paths:["one.ts"],validation:["check"]},{id:"TASK-02",description:"second",depends_on:[],owned_paths:["two.ts"],validation:["check"]}];
 writeFileSync(plan,"```workflow-work-packages\n"+JSON.stringify({version:1,integration_owner:"coordinator",tasks})+"\n```\n");
 writeFileSync(join(f.dir,"workflow-state.json"),JSON.stringify({run_id:"controller",request:"parallel bootstrap",stage:"implement",artifacts:{plan:{path:plan,sha256:hash(plan)}}}));
 const first=JSON.parse(readFileSync(f.pending,"utf8"));first.id="TASK-01";
 writeFileSync(join(f.dir,"parallel-implementation.json"),JSON.stringify({plan_sha256:hash(plan),baseline_dirty:{},packages:{"TASK-01":first,"TASK-02":{id:"TASK-02",phase:"completed"}}}));unlinkSync(f.pending);
 const child=f.start();const progress=()=>JSON.parse(readFileSync(join(f.dir,"parallel-implementation.json"),"utf8"));
 try {await until(f.waiting);writeFileSync(join(f.dir,"ready"),"true");submitCoordinatorDecision(f.dir,{decision_id:"retry",source_ids:[],user_source:{text:"retry",channel:"coordinator",source_id:"inspect",at:new Date().toISOString()},expected_state_version:workflowStateVersion(f.dir),action:"retry_bootstrap",target_stage:"implement",package_id:"TASK-01",dispatch_receipt:f.receipt,receipt_sha256:hash(f.receipt),reason:"checked",affected_tasks:[],verification_scope:["one retry"]});await until(()=>progress().packages["TASK-01"].phase==="dispatched");await until(()=>JSON.parse(readFileSync(join(f.dir,"runner-mode.json"),"utf8")).mode==="running");expect(JSON.parse(readFileSync(join(f.dir,"runner-mode.json"),"utf8")).mode).toBe("running");}
 finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);

for(const cut of ["journal-before-clear","clear-before-dispatch","new-reservation-before-settlement"])test(`bootstrap retry recovery across durable cut: ${cut}`,async()=>{
 const f=setup();const reservation=JSON.parse(readFileSync(f.pending,"utf8"));
 const decision:any={decision_id:"durable-retry",source_ids:[],user_source:{text:"retry inspected reservation",channel:"coordinator",source_id:"durable-inspection",at:new Date().toISOString()},expected_state_version:workflowStateVersion(f.dir),action:"retry_bootstrap",target_stage:"docs_update",dispatch_receipt:f.receipt,receipt_sha256:hash(f.receipt),reason:"retry once",affected_tasks:[],verification_scope:["durable recovery"]};
 submitCoordinatorDecision(f.dir,decision);
 // Initial recovery fixture models a process dying after its authorization journal was persisted.
 const id=createHash("sha256").update(decision.decision_id).digest("hex");
 const journal=join(f.dir,"bootstrap-retries",`${id}.json`);mkdirSync(join(f.dir,"bootstrap-retries"),{recursive:true});
 writeFileSync(journal,JSON.stringify({decision_id:decision.decision_id,receipt:f.receipt,receipt_sha256:decision.receipt_sha256,reservation,stage:"docs_update",at:new Date().toISOString()}));
 let replacement:string|undefined;
 if(cut==="clear-before-dispatch")unlinkSync(f.pending);
 if(cut==="new-reservation-before-settlement") {
  replacement=join(f.dir,"replacement.json");writeFileSync(replacement,readFileSync(f.receipt));
  writeFileSync(f.pending,JSON.stringify({...reservation,dispatch_receipt:replacement}));
 }
 let child=f.start();
 try {
  await until(()=>pendingCoordinatorDecisions(f.dir).length===0&&f.waiting(),3000);
  expect(child.exitCode).toBeNull();expect(submitCoordinatorDecision(f.dir,decision).status).toBe("applied");
  expect(f.log().filter(a=>a[0]==="terminal"&&a[1]==="create")).toHaveLength(replacement?0:1);
  if(replacement)expect(JSON.parse(readFileSync(f.pending,"utf8")).dispatch_receipt).toBe(replacement);
  child.kill("SIGTERM");await child.exited;child=f.start();await until(f.waiting,3000);await Bun.sleep(150);
  expect(child.exitCode).toBeNull();expect(f.log().filter(a=>a[0]==="terminal"&&a[1]==="create")).toHaveLength(replacement?0:1);
  expect(f.log().filter(a=>a[1]==="task-create"||a[1]==="dispatch")).toHaveLength(0);
 }finally{if(child.exitCode===null)child.kill("SIGTERM");await child.exited;}
}, 300_000);
