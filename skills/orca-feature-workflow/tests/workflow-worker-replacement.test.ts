import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function run(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "worker-replacement-"));
  const calls = join(dir, "calls.jsonl"), spec = join(dir, "spec.txt"), receipt = join(dir, "receipt.json"), prior = join(dir, "prior.json"), cli = join(dir, "orca");
  writeFileSync(spec, "Fix only the report. Carry applicable original tests.");
  writeFileSync(prior, JSON.stringify({run:"run_test", from:(mode==="transferred" ? "term_previous_coordinator" : "term_coordinator"), worktree:"path:/tmp/worktree", terminal:"term_old", task:"task_old", turn_started:true,
    worker_launch:{kind:"exec",agent:"codex",terminal:"term_old",worktree_path:"/tmp/worktree",process_incarnation:"pty-old:inc-old",ready:{satisfied:true,status:"running"}}}));
  writeFileSync(cli, `#!/usr/bin/env python3
import json,sys
args=sys.argv[1:]
with open(${JSON.stringify(calls)},'a') as f:f.write(json.dumps(args)+'\\n')
mode=${JSON.stringify(mode)}
a=' '.join(args[:2]);r={}
owner='term_previous_coordinator' if mode=='transferred' else 'term_coordinator'
if a=='terminal show':
 t=args[args.index('--terminal')+1];old=t=='term_old'
 r={'terminal':{'handle':t,'ptyId':'pty-old' if old else 'pty-new','incarnationId':'inc-old' if old else 'inc-new','connected':True,'writable':True,'worktreePath':'/tmp/worktree','agentIdentity':'codex'}}
elif a=='terminal wait':
 t=args[args.index('--terminal')+1]
 
 with open(${JSON.stringify(calls)}) as f: sent=any(json.loads(line)[:2]==['terminal','send'] for line in f)
 r={'wait':{'satisfied':(t=='term_new' and mode!='replacement_unready') or mode=='healthy' or (mode=='rename_unready' and not sent),'status':'running'}}
elif a=='terminal close':r={'close':{'ptyKilled':mode!='close_unknown'}}
elif a=='terminal create':r={'terminal':{'handle':'term_new','ptyId':'pty-new','incarnationId':'inc-new'}}
elif a=='terminal rename':pass
elif a=='terminal send':r={'send':{'accepted':True,'prompt':{'requestId':'req-new','stages':['turn_started']}}}
elif a=='orchestration run-show':r={'run':{'id':'run_test','coordinator_handle':('other' if mode=='wrong_coordinator' else 'term_coordinator')}}
elif a=='orchestration task-list':
 r={'tasks':[{'id':'task_old','run_id':'run_test','created_by_terminal_handle':('other' if mode=='wrong_owner' else owner),'status':'completed','result':{'reportedBy':'term_old','outcome':'succeeded'}}]}
 if mode=='active':r['tasks'].append({'id':'task_active','run_id':'run_test','status':'running','assignee_handle':'term_old'})
elif a=='orchestration dispatch-show':r={'dispatch':{'run_id':'run_test','task_id':'task_old','creator_handle':owner,'assignee_handle':'term_old','process_incarnation':'pty-old:inc-old'}}
elif a=='orchestration task-create':r={'task':{'id':'task_new'}}
elif a=='orchestration dispatch':r={'dispatch':{'id':'ctx_new'},'preamble':'new task preamble'}
else:print(json.dumps({'ok':False,'error':{'code':'unsupported'}}));sys.exit(1)
print(json.dumps({'ok':True,'result':r}))
`);
  chmodSync(cli, 0o755);
  const result=Bun.spawnSync([process.execPath,resolve(import.meta.dir,"../scripts/orca-dispatch.ts"),"--run","run_test","--from","term_coordinator","--worktree","path:/tmp/worktree","--spec-file",spec,"--receipt-file",receipt,"--agent","codex","--terminal","term_old","--author-receipt",prior,"--title","RD · report repair"],{env:{...process.env,ORCA_ADE_BIN:cli,ORCA_DISPATCH_STARTUP_SECONDS:"0"}});
  return {result,receipt:JSON.parse(readFileSync(receipt,"utf8")),calls:readFileSync(calls,"utf8").trim().split("\n").map(line=>JSON.parse(line)) as string[][]};
}

test("stuck settled author is stopped before one fresh named replacement receives the follow-up",()=>{
 const f=run("stuck");expect(f.result.exitCode,f.result.stderr.toString()).toBe(0);
 const close=f.calls.findIndex(a=>a[0]=="terminal"&&a[1]=="close"),create=f.calls.findIndex(a=>a[0]=="terminal"&&a[1]=="create");
 expect(close).toBeGreaterThan(-1);expect(create).toBeGreaterThan(close);
 expect(f.receipt.terminal).toBe("term_new");expect(f.receipt.replaced_author.task).toBe("task_old");
 expect(f.calls.filter(a=>a[0]=="orchestration"&&a[1]=="task-create")).toHaveLength(1);
 const rename=f.calls.findIndex(a=>a.includes("/rename RD · report repair"));expect(rename).toBeGreaterThan(create);
 expect(f.calls.slice(create,rename).some(a=>a[0]=="terminal"&&a[1]=="wait")).toBe(true);
 expect(f.calls.find(a=>a[0]=="orchestration"&&a[1]=="task-create")!.join(" ")).toContain("task_old");
});
for(const mode of ["active","wrong_owner","wrong_coordinator","close_unknown"]) test(`replacement refuses ${mode} without a new task`,()=>{
 const f=run(mode);expect(f.result.exitCode).toBe(1);expect(f.calls.filter(a=>a[0]=="terminal"&&a[1]=="create")).toHaveLength(0);
 expect(f.calls.filter(a=>a[0]=="orchestration"&&a[1]=="task-create")).toHaveLength(0);
 if(mode!="close_unknown")expect(f.calls.filter(a=>a[0]=="terminal"&&a[1]=="close")).toHaveLength(0);
});
test("healthy retained author is reused and named after readiness",()=>{
 const f=run("healthy");expect(f.result.exitCode,f.result.stderr.toString()).toBe(0);
 expect(f.calls.filter(a=>a[0]=="terminal"&&["close","create"].includes(a[1]))).toHaveLength(0);
 const wait=f.calls.findIndex(a=>a[0]=="terminal"&&a[1]=="wait"),rename=f.calls.findIndex(a=>a.includes("/rename RD · report repair"));expect(rename).toBeGreaterThan(wait);
});

test("current coordinator can replace an author created before a coordinator handoff",()=>{
 const f=run("transferred");expect(f.result.exitCode,f.result.stderr.toString()).toBe(0);expect(f.receipt.terminal).toBe("term_new");
});

test("replacement bootstrap failure remains eligible for the resident retry gate",()=>{
 const f=run("replacement_unready");expect(f.result.exitCode).toBe(1);
 expect(f.receipt.replaced_author.stopped).toBe(true);
 expect(f.receipt.terminal).toBe("term_new");
 expect(f.receipt.bootstrap_instance).toBe("pty-new:inc-new");
 expect(f.receipt.task_creation_attempted).toBe(false);
 expect(f.receipt.failure_kind).toBe("bootstrap_readiness");
 expect(f.calls.filter(a=>a[0]==="terminal"&&a[1]==="close")).toHaveLength(1);
 expect(f.calls.filter(a=>a[0]==="terminal"&&a[1]==="create")).toHaveLength(1);
 expect(f.calls.filter(a=>a[0]==="orchestration"&&a[1]==="task-create")).toHaveLength(0);
});

test("naming wait failure before Task remains a recoverable bootstrap reservation",()=>{
 const f=run("rename_unready");expect(f.result.exitCode).toBe(1);
 expect(f.receipt.task_creation_attempted).toBe(false);
 expect(f.receipt.failure_kind).toBe("bootstrap_readiness");
 expect(f.calls.filter(a=>a[0]==="orchestration"&&a[1]==="task-create")).toHaveLength(0);
});
