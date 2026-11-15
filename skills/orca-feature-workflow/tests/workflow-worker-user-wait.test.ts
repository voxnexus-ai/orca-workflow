import { expect,test } from "bun:test";
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {deliverUserQuestion,lateUserAnswers,markLateUserAnswer} from "../scripts/workflow-worker-user-wait";
import {workerUserWaitState} from "../scripts/workflow-worker-progress";
import {listInbox} from "../scripts/workflow-inbox";
function setup(){
 const dir=mkdtempSync(join(tmpdir(),"worker-user-wait-")), id="a123", worker={task:"task_1",dispatch:"ctx_1",terminal:"term_1"};
 mkdirSync(join(dir,"coordinator-questions"));
 writeFileSync(join(dir,"runner.json"),JSON.stringify({orca_run:"run_1"}));writeFileSync(join(dir,"workflow-state.json"),JSON.stringify({stage:"e2e_verify"}));
 const path=join(dir,"coordinator-questions",`${id}.json`);
 writeFileSync(path,JSON.stringify({id,run_id:"run_1",stage:"e2e_verify",status:"awaiting_user",text:"要选哪个方案？",waiting_workers:[worker]}));
 return {dir,id,worker,path,q:()=>JSON.parse(readFileSync(path,"utf8"))};
}
test("wait enqueue failure retains a durable original request and retry reuses it",()=>{
 const f=setup(), sent:any[]=[];
 const fail=(n:any)=>{sent.push({...n});expect(f.q().worker_notifications[0].request_id).toBe(n.request_id);throw Error("unknown enqueue");};
 expect(deliverUserQuestion(f.dir,f.id,"wait",fail).worker_notifications[0].enqueued).toBe(false);
 expect(listInbox(f.dir).filter(x=>x.type==="worker_user_wait_delivery")).toHaveLength(1);
 const send=(n:any)=>{sent.push({...n});return {message:{id:"sent"}};};
 deliverUserQuestion(f.dir,f.id,"wait",send);deliverUserQuestion(f.dir,f.id,"wait",send);
 expect(sent).toHaveLength(2);expect(sent[1].request_id).toBe(sent[0].request_id);expect(sent[1].text).toBe(sent[0].text);
});
test("user answer is persisted and forwarded before waiting is cleared",()=>{
 const f=setup();
 const q=deliverUserQuestion(f.dir,f.id,"answer",(n:any)=>{
  expect(f.q().status).toBe("replying");expect(workerUserWaitState(f.dir,"task_1","ctx_1").waiting).toBe(true);
  expect(n.text).toContain("选第二个");return {message:{id:"answer"}};
 },"选第二个");
 expect(q.status).toBe("answered");expect(workerUserWaitState(f.dir,"task_1","ctx_1").waiting).toBe(false);
});
test("failed answer delivery stays recoverable under the same question and exact answer",()=>{
 const f=setup(), sent:any[]=[];
 const q=deliverUserQuestion(f.dir,f.id,"answer",(n:any)=>{sent.push({...n});throw Error("unknown");},"继续");
 expect(q.status).toBe("replying");expect(listInbox(f.dir).filter(x=>x.type==="worker_user_wait_delivery")).toHaveLength(1);
 expect(()=>deliverUserQuestion(f.dir,f.id,"answer",()=>({}),"改成别的")).toThrow(/changed/);
 deliverUserQuestion(f.dir,f.id,"answer",(n:any)=>{sent.push({...n});return {message:{id:"answer"}};},"继续");
 expect(sent[1].request_id).toBe(sent[0].request_id);expect(sent[1].text).toBe(sent[0].text);expect(f.q().status).toBe("answered");
});
test("already settled workers transfer the answer to existing late-answer handling",()=>{
 const f=setup();let sent=0;
 deliverUserQuestion(f.dir,f.id,"answer",()=>{sent++;return {};},"按新口径整理",[f.worker]);
 expect(sent).toBe(0);expect(lateUserAnswers(f.dir,"task_1","ctx_1")).toEqual([{id:f.id,question:"要选哪个方案？",answer:"按新口径整理"}]);
 markLateUserAnswer(f.dir,f.id,"task_1","ctx_1");expect(lateUserAnswers(f.dir,"task_1","ctx_1")).toEqual([]);
});

test("a worker that settles during answer enqueue is handled as a late answer",()=>{
 const f=setup();
 const q=deliverUserQuestion(f.dir,f.id,"answer",()=>({settled:true}),"继续");
 expect(q.status).toBe("answered");expect(lateUserAnswers(f.dir,"task_1","ctx_1")).toEqual([{id:f.id,question:"要选哪个方案？",answer:"继续"}]);
});

test("a hand-in after answer enqueue still needs evidence the answer was applied",()=>{
 const f=setup(),handoff=join(f.dir,"handoff.json");
 deliverUserQuestion(f.dir,f.id,"answer",()=>({message:{id:"answer"}}),"选第二个");
 expect(lateUserAnswers(f.dir,"task_1","ctx_1")).toEqual([]); // still executing
 writeFileSync(handoff,JSON.stringify({outcome:"done"}));
 expect(lateUserAnswers(f.dir,"task_1","ctx_1",{path:handoff,settled:true})).toEqual([{id:f.id,question:"要选哪个方案？",answer:"选第二个"}]);
 expect(typeof f.q().answer_receipt).toBe("string");
 writeFileSync(handoff,JSON.stringify({outcome:"done",user_answer_receipts:[f.q().answer_receipt]}));
 expect(lateUserAnswers(f.dir,"task_1","ctx_1",{path:handoff,settled:true})).toEqual([]);
 expect(lateUserAnswers(f.dir,"task_1","other_dispatch",{path:handoff,settled:true})).toEqual([]);
});
test("an answer carries its question and preserves other unanswered dependencies",()=>{
 const f=setup();let text="";
 deliverUserQuestion(f.dir,f.id,"answer",n=>{text=n.text;return {};},"选第二个");
 expect(text).toContain("要选哪个方案？");
 expect(text).toContain("Other unanswered user questions still require waiting");
 expect(text).toContain("user_answer_receipts");
 expect(text).toContain(f.q().answer_receipt);
});
test("partial answer delivery releases only the worker that received it",()=>{
 const f=setup(),other={task:"task_2",dispatch:"ctx_2",terminal:"term_2"};
 writeFileSync(f.path,JSON.stringify({...f.q(),waiting_workers:[f.worker,other]}));
 const q=deliverUserQuestion(f.dir,f.id,"answer",n=>{if(n.task===other.task)throw Error("offline");return {};},"选第二个");
 expect(q.status).toBe("replying");
 expect(workerUserWaitState(f.dir,"task_1","ctx_1").waiting).toBe(false);
 expect(workerUserWaitState(f.dir,"task_2","ctx_2").waiting).toBe(true);
 expect(workerUserWaitState(f.dir,"task_1","ctx_1").answeredAt).toBeGreaterThan(0);
 const handoff=join(f.dir,"handoff.json");writeFileSync(handoff,JSON.stringify({outcome:"done"}));
 expect(lateUserAnswers(f.dir,"task_1","ctx_1",{path:handoff,settled:true})).toHaveLength(1);
});

test("late-answer bookkeeping does not crash the runner while another recipient is being notified",()=>{
 const f=setup();let marked:any;
 deliverUserQuestion(f.dir,f.id,"answer",()=>{
  marked=markLateUserAnswer(f.dir,f.id,"task_1","ctx_1");
  return {};
 },"继续");
 expect(marked).toBe(false);
 expect(f.q().answer_text).toBe("继续");
 expect(markLateUserAnswer(f.dir,f.id,"task_1","ctx_1")).toBe(true);
 expect(f.q().applied_late).toEqual(["task_1:ctx_1"]);
});

test("an applied answer receipt survives an uncertain send followed by a settled retry",()=>{
 const f=setup(), handoff=join(f.dir,"handoff.json");
 deliverUserQuestion(f.dir,f.id,"answer",()=>{throw Error("sent but response lost");},"按第二方案");
 writeFileSync(handoff,JSON.stringify({outcome:"done",user_answer_receipts:[f.q().answer_receipt]}));
 deliverUserQuestion(f.dir,f.id,"answer",()=>({settled:true}),"按第二方案");
 expect(lateUserAnswers(f.dir,"task_1","ctx_1",{path:handoff,settled:false})).toEqual([]);
});
