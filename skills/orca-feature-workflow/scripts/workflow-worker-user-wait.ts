// Delivery for a coordinator's user question. Requests are persisted before enqueue and replay with the same ID/text.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { persistMessage } from "./workflow-inbox";
import { acquireDirLock } from "./workflow-run-lock";

type Worker = { task: string; dispatch: string; terminal: string };
type Notice = Worker & { request_id: string; text: string; enqueued?: boolean; message_id?: string; error?: string };
const requestId = (id: string) => { const h = createHash("sha256").update(id).digest("hex"); return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`; };
const pathOf = (dir: string, id: string) => { if (!/^[a-f0-9]+$/.test(id)) throw Error("invalid user question ID"); return resolve(dir, "coordinator-questions", `${id}.json`); };
const save = (path: string, value: any) => { const temp = `${path}.${process.pid}.tmp`; writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", {mode:0o600}); renameSync(temp,path); };
export function deliverUserQuestion(dir: string, id: string, kind: "wait" | "answer", send: (notice: Notice) => any,
  answer?: string, settled: Worker[] = [], source?: Record<string, string>) {
  const path = pathOf(dir,id), release = acquireDirLock(`${path}.lock`);
  if (!release) throw Error(`user question ${id} is busy; retry the same question ID`);
  try {
    const q = JSON.parse(readFileSync(path,"utf8"));
    if (!q.waiting_workers?.length) throw Error("this user question has no associated workers");
    if (kind === "wait" && q.status !== "awaiting_user") throw Error("only an unanswered user question can send a wait instruction");
    if (kind === "answer") {
      if (!answer?.trim()) throw Error("answering an associated worker question needs --text with the user's answer");
      if (q.answer_text && q.answer_text !== answer) throw Error("user answer changed; do not replay a different answer under the same request");
      if (q.status === "answered") return q;
      if (!["awaiting_user", "replying"].includes(q.status)) throw Error("user question is not awaiting an answer");
      q.status = "replying"; q.answer_text = answer;
      // Who answered (the initiator's session and the user's authorization), recorded once with the answer.
      if (source && !q.answer_recorded_at) Object.assign(q, source);
      q.answer_receipt ??= randomUUID();
      q.answer_recorded_at ??= new Date().toISOString();
      q.late_workers = [...new Map([...(q.late_workers ?? []), ...settled].map((w: Worker) => [`${w.task}:${w.dispatch}`,w])).values()];
    }
    const key = kind === "wait" ? "worker_notifications" : "answer_notifications";
    q[key] ??= q.waiting_workers.map((worker: Worker): Notice => ({ ...worker, request_id: requestId(`${kind}:${id}:${worker.task}:${worker.dispatch}`),
      text: kind === "wait" ? `The coordinator asked the user: ${q.text}\nYour Task is recorded as waiting for user question ${id}. Wait for the coordinator's answer; keep receiving messages. Do not assume an answer, start dependent work, or hand in before the answer. Do not cancel or retry an unknown product operation.`
        : `User question ${id}: ${q.text}\nUser answer: ${answer}\nApply this answer to the original Task, preserving the original evidence and approval gates. Other unanswered user questions still require waiting for their dependent work; this answer does not release them. After actually applying this answer, include "user_answer_receipts":["${q.answer_receipt}"] in your strict JSON handoff, without Markdown wrapping (retain receipts for all answers applied). Do not include this receipt before applying the answer. Report actual current execution, or formally hand in when finished.` }));
    save(path,q);
    for (const notice of q[key] as Notice[]) {
      if (notice.enqueued || kind === "answer" && q.late_workers?.some((w: Worker) => w.task === notice.task && w.dispatch === notice.dispatch)) continue;
      try {
        const result = send(notice);
        if (kind === "answer" && result?.settled) {
          q.late_workers = [...(q.late_workers ?? []), {task:notice.task,dispatch:notice.dispatch,terminal:notice.terminal}];
        } else {
          notice.enqueued = true; notice.message_id = result?.message?.id;
          (notice as Notice & {enqueued_at:string}).enqueued_at = new Date().toISOString();
        }
        delete notice.error;
      }
      catch (error) {
        notice.enqueued = false; notice.error = String(error).slice(0,500);
        persistMessage(dir,q.run_id,{id:`user-question-delivery:${kind}:${id}:${notice.task}:${notice.dispatch}`,run_id:q.run_id,type:"worker_user_wait_delivery",
          body:`User question ${id}, ${kind} instruction to ${notice.task}/${notice.dispatch} could not be confirmed. The request is saved in the original question. Inspect current facts and retry the same question ID; do not create another question or a fresh send. Error: ${notice.error}`});
      }
      save(path,q);
    }
    if (kind === "answer" && q[key].every((n: Notice) => n.enqueued || q.late_workers?.some((w: Worker) => w.task === n.task && w.dispatch === n.dispatch))) {
      q.status = "answered"; q.answered_at = new Date().toISOString(); save(path,q);
    }
    return q;
  } finally { release(); }
}

export function lateUserAnswers(dir: string, task: string, dispatch: string, handoff?: { path?: string; settled: boolean }): Array<{ id: string; question: string; answer: string }> {
  const folder = resolve(dir,"coordinator-questions");
  if (!existsSync(folder)) return [];
  const run=JSON.parse(readFileSync(resolve(dir,"runner.json"),"utf8")).orca_run;
  return readdirSync(folder).filter((n: string) => /^[a-f0-9]+\.json$/.test(n)).flatMap((n: string) => {
    const q = JSON.parse(readFileSync(resolve(folder,n),"utf8"));
    if (q.run_id !== run || !["answered","replying"].includes(q.status) || !q.answer_text || q.applied_late?.includes(`${task}:${dispatch}`) ||
        !q.waiting_workers?.some((w: Worker) => w.task === task && w.dispatch === dispatch)) return [];
    let applied = false;
    if (handoff?.path && existsSync(handoff.path)) {
      try {
        const payload = JSON.parse(readFileSync(handoff.path,"utf8"));
        applied = typeof q.answer_receipt === "string" && Array.isArray(payload.user_answer_receipts) && payload.user_answer_receipts.includes(q.answer_receipt);
      } catch { /* no application evidence: keep the answer for the existing late-answer path */ }
    }
    if (applied || !handoff?.settled && !q.late_workers?.some((w: Worker) => w.task === task && w.dispatch === dispatch)) return [];
    return [{id:q.id,question:q.text,answer:q.answer_text}];
  });
}
export function markLateUserAnswer(dir: string,id: string,task: string,dispatch: string) {
  const path=pathOf(dir,id), release=acquireDirLock(`${path}.lock`);
  // The late-answer record and accepted/discarded state are already durable before this advisory mark.
  // A concurrent answer delivery may own the question lock; do not crash the resident runner.
  if(!release)return false;
  try { const q=JSON.parse(readFileSync(path,"utf8"));q.applied_late=[...new Set([...(q.applied_late??[]),`${task}:${dispatch}`])];save(path,q); return true; }finally{release();}
}
