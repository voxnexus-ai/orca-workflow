#!/usr/bin/env bun
// Track Orca ask/reply and bridge only user-directed questions to mail.
import { coordinatorOwnsTask } from "./workflow-coordinator-identity";
import { workflowOf } from "./workflow-flow";
import { asksUserByMail, initiatorFields, initiatorOf } from "./workflow-approval";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { ensureMailWatch, requestSummary } from "./workflow-mail-watch";
import { stageAgent } from "./workflow-agents";
import { createManagedWorktree } from "./workflow-worktree";
import { outOfQuota } from "./workflow-quota";
import { acquireDirLock } from "./workflow-run-lock";
import { callOrca } from "./workflow-orca-call";
import { listInbox, receiveRunMessages } from "./workflow-inbox";

type Question = {
  id: string; run_id: string; stage: string; task_id: string; dispatch_id: string;
  from: string; text: string; options: string[]; status: "needs_routing" | "researching" | "awaiting_user" | "replying" | "answered" | "orphaned" | "answered_late" | "unattributed" | "dismissed";
  applied_late?: boolean;
  created_at: string; route?: "user"; answer?: string;
  answer_channel?: "coordinator" | "conversation" | "email" | "initiator"; answer_initiator_session?: string; answer_user_authorization_text?: string;
  answer_message_id?: string; reply_request_id?: string; orca_reply_id?: string;
  answer_thread_id?: string;
  answered_at?: string;
  mail_request?: string;
  research?: { receipt: string; spec: string; handoff: string; terminal_closed_at?: string };
  expert?: { attempt?: number; receipt: string; spec: string; handoff: string; patch: string; worktree?: string; branch?: string; snapshot?: string;
    outcome?: string; cleaned_at?: string; worktree_left?: string };
};
const fail = (message: string): never => { throw new Error(message); };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  const temp = resolve(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function orca(ade: string, args: string[]) {
  const read = args[1] === "check" && args.includes("--peek") && !args.includes("--ack") || ["task-list", "dispatch-show"].includes(args[1]);
  return callOrca(ade, args, read);
}

function questionPath(runDir: string, id: string) {
  if (!/^msg_[A-Za-z0-9_-]+$/.test(id)) fail("invalid Orca question ID");
  return resolve(runDir, "questions", `${id}.json`);
}
function withLock<T>(path: string, action: () => T): T {
  const lock = `${path}.lock`;
  const release = acquireDirLock(lock) ?? fail("question is being handled by another process");
  try { return action(); } finally { release(); }
}
function allowedTasks(runDir: string) {
  const result = new Map<string, string>();
  const pending = resolve(runDir, "runner-pending.json");
  if (existsSync(pending)) {
    const item = read(pending);
    if (!item.accepted && item.task && item.dispatch_receipt && existsSync(item.dispatch_receipt)) {
      const receipt = read(item.dispatch_receipt);
      if (receipt.task === item.task && receipt.dispatch) result.set(item.task, receipt.dispatch);
    }
  }
  const parallel = resolve(runDir, "parallel-implementation.json");
  if (existsSync(parallel)) {
    for (const item of Object.values(read(parallel).packages ?? {}) as any[]) {
      // A package still waiting for its turn to be confirmed is known by its receipt: its worker may already ask.
      if (!["dispatched", "dispatching"].includes(item.phase) || !item.dispatch_receipt || !existsSync(item.dispatch_receipt)) continue;
      const receipt = read(item.dispatch_receipt);
      if (receipt.task && receipt.dispatch && (!item.task || receipt.task === item.task)) result.set(receipt.task, receipt.dispatch);
    }
  }
  return result;
}

export function scanOrcaQuestions(runDir: string, ade = process.env.ORCA_ADE_BIN || "orca-ide"): Question[] {
  const config = read(resolve(runDir, "runner.json"));
  const state = read(resolve(runDir, "workflow-state.json"));
  const known = allowedTasks(runDir);
  // A worker that finished (or died) with its question unanswered cannot receive a reply any more.
  // Its question stops holding up the runner here; the runner holds that worker's handoff instead.
  // Orca is asked for the Tasks only when a question still waiting for its answer is found.
  let settledTasks: Set<string> | undefined;
  const settled = { has: (task: string) => (settledTasks ??= new Set((orca(ade, ["orchestration", "task-list", "--run", config.orca_run]).tasks ?? [])
    .filter((item: any) => ["completed", "failed", "blocked"].includes(item.status)).map((item: any) => item.id))).has(task) };
  const stillOpen = (question: Question, path: string) => {
    if (question.status === "unattributed") return true;
    if (["answered", "orphaned", "answered_late", "dismissed"].includes(question.status)) return false;
    if (!settled.has(question.task_id)) return true;
    write(path, { ...question, status: "orphaned" });
    return false;
  };
  const result = orca(ade, ["orchestration", "check", "--terminal", config.coordinator,
    "--run", config.orca_run, "--peek", "--types", "question"]);
  const open: Question[] = [];
  // A batch may have been acknowledged after the unified inbox saved it. The question bridge must
  // still be able to route that question after a restart, even when Orca no longer peeks it.
  const messages = new Map<string, any>();
  for (const entry of listInbox(runDir)) if (entry.type === "question") messages.set(entry.id, entry.raw);
  for (const message of result.messages ?? []) messages.set(message.id, message);
  for (const message of messages.values()) {
    if (message.type !== "question" || message.run_id !== config.orca_run) continue;
    let payload: any;
    try { payload = JSON.parse(message.payload); } catch { payload = undefined; }
    const path = questionPath(runDir, message.id);
    // Asked before its Task was known (a package whose turn was not yet confirmed): once the Task is known,
    // it is an ordinary question again.
    if (existsSync(path) && (read(path) as Question).status === "unattributed" && payload && known.get(payload.taskId) === payload.dispatchId &&
        message.from_handle === `dispatch:${payload.dispatchId}` && message.to_handle === `run:${config.orca_run}`) {
      write(path, { ...(read(path) as Question), task_id: payload.taskId, dispatch_id: payload.dispatchId, options: Array.isArray(payload.options) ? payload.options : [], status: "needs_routing" });
    }
    // Not from a Task this Run waits on (a finished worker's leftover, a malformed message): it is never
    // answered as if it were, and it does not stop the Run; the coordinator looks at it and dismisses it.
    if (!payload || known.get(payload.taskId) !== payload.dispatchId || message.from_handle !== `dispatch:${payload.dispatchId}` ||
        message.to_handle !== `run:${config.orca_run}`) {
      if (!existsSync(path)) write(path, { id: message.id, run_id: config.orca_run, stage: state.stage, task_id: payload?.taskId ?? "", dispatch_id: payload?.dispatchId ?? "",
        from: message.from_handle, text: message.body, options: [], status: "unattributed", created_at: message.created_at } satisfies Question);
      const stored = read(path) as Question;
      if (stillOpen(stored, path)) open.push(stored);
      continue;
    }
    if (!existsSync(path)) write(path, { id: message.id, run_id: config.orca_run, stage: state.stage,
      task_id: payload.taskId, dispatch_id: payload.dispatchId, from: message.from_handle,
      text: message.body, options: Array.isArray(payload.options) ? payload.options : [],
      status: "needs_routing", created_at: message.created_at } satisfies Question);
    const question = read(path) as Question;
    if (question.run_id !== config.orca_run || question.task_id !== payload.taskId || question.dispatch_id !== payload.dispatchId ||
        question.text !== message.body) fail(`stored question ${message.id} differs from Orca`);
    if (stillOpen(question, path)) open.push(question);
  }
  const directory = resolve(runDir, "questions");
  if (existsSync(directory)) for (const name of readdirSync(directory).filter(x => /^msg_[A-Za-z0-9_-]+\.json$/.test(x))) {
    let question = read(resolve(directory, name)) as Question;
    // Asked before its Task was known: an ordinary question once it is.
    if (question.status === "unattributed" && question.task_id && known.get(question.task_id) === question.dispatch_id && question.from === `dispatch:${question.dispatch_id}`) {
      question = { ...question, status: "needs_routing" };
      write(resolve(directory, name), question);
    }
    if (question.status === "unattributed" && question.run_id === config.orca_run && !open.some(item => item.id === question.id)) { open.push(question); continue; }
    if (question.run_id === config.orca_run && question.stage === state.stage &&
        known.get(question.task_id) === question.dispatch_id && !open.some(item => item.id === question.id) &&
        stillOpen(question, resolve(directory, name))) open.push(question);
  }
  return open;
}

// The runner tracks workers by Task state, so worker_done reports and heartbeats pile up unread in the
// coordinator's mailbox, and Orca keeps prompting the coordinator about them. Acknowledge each batch
// once every question in it is on disk; a batch with an unrecorded question waits for the next scan.
// A worker's answer to the runner's nudge for progress: a message marked "nudge-reply". Kept before the
// mailbox batch is acknowledged, so the runner can tell an answered nudge from an unanswered one.
// The phase sits in the payload (a JSON string); a heartbeat's sender is the worker's terminal.
export const isNudgeReply = (message: any) => {
  let payload: any = {};
  try { payload = typeof message?.payload === "string" ? JSON.parse(message.payload) : message?.payload ?? {}; } catch { /* not JSON */ }
  return message?.type === "heartbeat" && String(payload?.phase ?? "").startsWith("nudge-reply");
};
export const nudgeReplyOf = (message: any) => {
  let payload: any = {};
  try { payload = typeof message.payload === "string" ? JSON.parse(message.payload) : message.payload ?? {}; } catch { /* not JSON */ }
  return { from: String(message.from_handle ?? ""), dispatch: String(payload?.dispatchId ?? ""), at: String(message.created_at ?? "") };
};
export function loadNudgeReplies(runDir: string): Array<{ from: string; dispatch?: string; at: string }> {
  const path = resolve(runDir, "nudge-replies.json");
  let legacy: Array<{ from: string; dispatch?: string; at: string }> = [];
  try { if (existsSync(path)) legacy = JSON.parse(readFileSync(path, "utf8")); } catch { /* legacy file was incomplete */ }
  const saved = listInbox(runDir).filter(entry => isNudgeReply(entry.raw)).map(entry => nudgeReplyOf(entry.raw));
  return [...new Map([...legacy, ...saved].map(reply => [`${reply.from}\0${reply.dispatch}\0${reply.at}`, reply])).values()].slice(-200);
}

export function drainOrcaMailbox(runDir: string, ade = process.env.ORCA_ADE_BIN || "orca-ide") {
  let acknowledged = 0;
  for (let round = 0; round < 10; round++) {
    const entries = receiveRunMessages(runDir, ade);
    if (!entries.length) break;
    acknowledged += entries.length;
  }
  return acknowledged;
}

// The coordinator looked at a question no pending Task of this Run asked and leaves it unanswered.
export function dismissQuestion(runDir: string, id: string) {
  const path = questionPath(runDir, id);
  if (!existsSync(path)) fail(`unknown question ${id}; run scan first`);
  const question = read(path) as Question;
  if (question.status !== "unattributed" || question.task_id && allowedTasks(runDir).get(question.task_id) === question.dispatch_id) {
    fail(`question ${id} belongs to a worker this Run waits on; answer it instead`);
  }
  write(path, { ...question, status: "dismissed" });
  return { status: "dismissed", question_id: id };
}

function getQuestion(runDir: string, id: string): [string, Question, any] {
  const path = questionPath(runDir, id);
  if (!existsSync(path)) fail(`unknown question ${id}; run scan first`);
  const question = read(path) as Question;
  const config = read(resolve(runDir, "runner.json"));
  if (question.run_id !== config.orca_run) fail("question belongs to another Run");
  return [path, question, config];
}
export function replyToQuestion(runDir: string, id: string, answer: string, channel: Question["answer_channel"],
  messageId?: string, threadId?: string, ade = process.env.ORCA_ADE_BIN || "orca-ide", initiatorSession?: string, userAuthorization?: string) {
  const [path] = getQuestion(runDir, id);
  return withLock(path, () => {
    const [currentPath, question, config] = getQuestion(runDir, id);
    if (!answer.trim() || !["coordinator", "conversation", "email", "initiator"].includes(channel ?? "")) fail("answer and valid channel are required");
    if (question.status === "answered" || question.status === "answered_late") return { status: "already_answered", answer: question.answer, channel: question.answer_channel };
    if (question.status === "unattributed" || question.status === "dismissed") fail(`question ${id} was not asked by a worker this Run waits on; look at it and dismiss it`);
    const state = read(resolve(runDir, "workflow-state.json"));
    // The initiator answers in the user's place only from the session recorded when the Run started.
    let from: { answer_initiator_session?: string; answer_user_authorization_text?: string } = {};
    if (channel === "initiator") {
      try {
        const fields = initiatorFields(initiatorOf(state, initiatorSession), userAuthorization);
        from = { answer_initiator_session: fields.initiator_session, ...(fields.user_authorization_text ? { answer_user_authorization_text: fields.user_authorization_text } : {}) };
      } catch (error) { fail((error as Error).message); }
    }
    // A worker the Run no longer waits on (finished, or its package already settled) cannot get a reply:
    // the answer is kept for the redo, never refused.
    const late = question.status === "orphaned" || state.stage !== question.stage || allowedTasks(runDir).get(question.task_id) !== question.dispatch_id;
    // A reply call that was cut off: send the same answer again under the same retry ID, so Orca delivers it once.
    if (question.status === "replying" && !late) {
      const replied = orca(ade, ["orchestration", "reply", "--id", id, "--body", question.answer!,
        "--run", config.orca_run, "--from", config.coordinator, "--retry-request", question.reply_request_id!]);
      question.status = "answered"; question.orca_reply_id = replied.message?.id; question.answered_at = new Date().toISOString();
      write(currentPath, question);
      return { status: "answered", question_id: id, reply_id: question.orca_reply_id, channel: question.answer_channel, delivered: question.answer,
        ...(answer !== question.answer ? { not_delivered: answer, note: "the worker got the earlier answer; pass the new one on yourself if it still matters" } : {}) };
    }
    if (!late && ["conversation", "email", "initiator"].includes(channel) && question.status !== "awaiting_user") fail("question was not routed to the user");
    if (channel === "email") {
      if (!messageId) fail("email answer requires a Gmail message ID");
      if (!question.mail_request || !existsSync(question.mail_request) || read(question.mail_request).status !== "sent") fail("question email was not recorded as sent");
      if (!threadId || read(question.mail_request).gmail_thread_id !== threadId) fail("Gmail reply must belong to the question's sent thread");
      if (read(question.mail_request).gmail_message_id === messageId) fail("original sent message is not a user reply");
    }
    if (late) {
      // The asking worker is gone; the runner hands this answer to the author when it redoes the stage.
      write(currentPath, { ...question, status: "answered_late", answer, answer_channel: channel, answer_message_id: messageId, answer_thread_id: threadId, ...from, answered_at: new Date().toISOString() });
      return { status: "answered_late", question_id: id, channel,
        ...(state.stage !== question.stage ? { note: `the Run has moved on from ${question.stage}, so no worker redoes it with this answer: act on it yourself (tell the user, or resume --back-to)` } : {}) };
    }
    question.status = "replying"; question.answer = answer; question.answer_channel = channel;
    question.answer_message_id = messageId; question.answer_thread_id = threadId; Object.assign(question, from); question.reply_request_id = randomUUID();
    write(currentPath, question);
    const replied = orca(ade, ["orchestration", "reply", "--id", id, "--body", answer,
      "--run", config.orca_run, "--from", config.coordinator, "--retry-request", question.reply_request_id!]);
    question.status = "answered"; question.orca_reply_id = replied.message?.id; question.answered_at = new Date().toISOString();
    write(currentPath, question);
    return { status: "answered", question_id: id, reply_id: question.orca_reply_id, channel };
  });
}

// Questions of one Task whose worker finished without the answer, not yet taken into a redo.
export function heldQuestions(runDir: string, taskId: string): Question[] {
  const directory = resolve(runDir, "questions");
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(x => /^msg_[A-Za-z0-9_-]+\.json$/.test(x)).map(name => read(resolve(directory, name)) as Question)
    .filter(question => question.task_id === taskId && (question.status === "orphaned" || question.status === "answered_late" && !question.applied_late));
}
// Questions of a task the user or coordinator may still answer (not answered, dismissed or unattributed).
export function openQuestions(runDir: string, taskId: string): Question[] {
  const directory = resolve(runDir, "questions");
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter(x => /^msg_[A-Za-z0-9_-]+\.json$/.test(x)).map(name => read(resolve(directory, name)) as Question)
    .filter(question => question.task_id === taskId && !["answered", "answered_late", "dismissed", "unattributed"].includes(question.status));
}

// An answer may arrive while the runner is stopped or between two scans. Match the active attempt,
// not just its Task, so an old answer cannot postpone another worker's progress check.
export function latestQuestionAnswerAt(runDir: string, task: string, dispatch: string, run: string): number {
  const directory = resolve(runDir, "questions");
  if (!dispatch || !existsSync(directory)) return 0;
  let latest = 0;
  for (const name of readdirSync(directory).filter(x => /^msg_[A-Za-z0-9_-]+\.json$/.test(x))) {
    const question = read(resolve(directory, name)) as Question;
    if (question.status !== "answered" || question.run_id !== run || question.task_id !== task ||
        question.dispatch_id !== dispatch || question.from !== `dispatch:${dispatch}`) continue;
    const at = Date.parse(question.answered_at ?? "");
    if (Number.isFinite(at)) latest = Math.max(latest, at);
  }
  return latest;
}
export function markAppliedLate(runDir: string, id: string) {
  const path = questionPath(runDir, id);
  write(path, { ...read(path), applied_late: true });
}

// note: what the coordinator adds for the user, such as the Expert's proposal in plain words.
export function routeQuestionToUser(runDir: string, id: string, note?: string) {
  const [path] = getQuestion(runDir, id);
  return withLock(path, () => {
    const [currentPath, question, config] = getQuestion(runDir, id);
    if (["answered", "replying", "answered_late"].includes(question.status)) fail("question has already been answered");
    if (question.status === "unattributed" || question.status === "dismissed") fail(`question ${id} was not asked by a worker this Run waits on; look at it and dismiss it`);
    const state = read(resolve(runDir, "workflow-state.json"));
    // A worker that has finished meanwhile still gets its question asked: the answer is kept for its redo.
    if (state.stage !== question.stage) fail("question no longer belongs to the current stage");
    const content = resolve(runDir, "questions", `${id}.txt`);
    if (!existsSync(content) || note?.trim()) writeFileSync(content, ["【需要你回答】实现过程中有个问题要你来定", `需求：${state.request ?? "（见对话）"}`, "",
      `问题：${question.text}`, ...(question.options.length ? ["选项：", ...question.options.map((x, i) => `  ${i + 1}. ${x}`)] : []), "",
      ...(note?.trim() ? [`协调者说明：${note.trim()}`, ""] : []),
      "直接回复这封邮件写明你的选择或答案，或在对话里告诉协调者都可以。收到回答后，提问的 worker 会按你的答案继续。"].join("\n") + "\n", { mode: 0o600 });
    // The question always goes to the user in conversation; email is added only when a recipient is set and
    // the user started the Run (a session that started it is asked by the coordinator instead).
    let mail: string | undefined;
    if (config.mail_to && asksUserByMail(state)) {
      // A note added later (the Expert's proposal) goes out as a mail of its own, even after the question's first mail.
      const subject = { question_id: id, question_sha256: hash(question.text), stage: question.stage, ...(note?.trim() ? { note_sha256: hash(note.trim()) } : {}) };
      mail = resolve(runDir, "mail", `question-${question.stage}-${hash(JSON.stringify(subject)).slice(0, 12)}.json`);
      // Mail requests carry the controller Run id; question.run_id is the Orca Run id.
      if (!existsSync(mail)) write(mail, { kind: "question", run_id: state.run_id, stage: question.stage, title: `【需要你回答】实现中的问题｜${requestSummary(state)}`,
        to: config.mail_to, content_path: content, subject, status: "pending_agent_send", created_at: new Date().toISOString(),
        send_after: new Date(Date.now() + (config.mail_delay_seconds ?? 300) * 1000).toISOString() });
    }
    if (question.status !== "orphaned") question.status = "awaiting_user";
    question.route = "user"; question.mail_request = mail;
    write(currentPath, question);
    if (mail) ensureMailWatch(runDir);
    return { status: question.status, question_id: id, question: question.text, options: question.options, mail_request: mail };
  });
}

export function startResearch(runDir: string, id: string, instructions: string, ade = process.env.ORCA_ADE_BIN || "orca-ide") {
  const [path] = getQuestion(runDir, id);
  return withLock(path, () => {
    const [currentPath, question, config] = getQuestion(runDir, id);
    if (question.research) return { status: "research_already_started", question_id: id, research: question.research };
    if (question.status !== "needs_routing" || !instructions.trim()) fail("question is not available for research or instructions are empty");
    const state = read(resolve(runDir, "workflow-state.json"));
    if (state.stage !== question.stage || allowedTasks(runDir).get(question.task_id) !== question.dispatch_id) fail("question no longer belongs to the active worker and stage");
    const spec = resolve(runDir, "questions", `${id}-research.txt`);
    const handoff = resolve(runDir, "questions", `${id}-research.json`);
    const receipt = resolve(runDir, "dispatch-receipts", `${id}-research.json`);
    writeFileSync(spec, `Read-only investigation for Orca question ${id} in Run ${question.run_id}.\nOriginal question: ${question.text}\nInstructions: ${instructions}\nDo not answer the original Worker or the user. Do not change project files. Atomically write ${handoff} as JSON with {"answer":"...","evidence":["..."],"needs_user":false}; set needs_user true if the evidence cannot determine the user's intent. Then report worker_done exactly once using your live Orca preamble.\n`, { mode: 0o600 });
    let workflow: any = {};
    try { workflow = Bun.YAML.parse(readFileSync(workflowOf(state), "utf8")); } catch { /* defaults */ }
    // The configured agent, or the other while it is out of quota (both out: nothing is reserved or dispatched).
    const choice = stageAgent(workflow, config, "research", outOfQuota);
    question.status = "researching";
    question.research = { spec, handoff, receipt };
    write(currentPath, question); // Reserve before any Orca mutation; unknown outcomes need inspection.
    const call = spawnSync(process.execPath, [resolve(import.meta.dir, "orca-dispatch.ts"), "--run", config.orca_run,
      "--from", config.coordinator, "--worktree", `path:${config.worktree}`, "--spec-file", spec,
      "--receipt-file", receipt, "--agent", choice.agent, ...(choice.model ? ["--model", choice.model] : []), "--title", `Research · ${requestSummary(state)}`,
      "--unattended", ...(config.container_sandbox_fallback && choice.agent === "codex" ? ["--container-sandbox-fallback"] : [])],
    { encoding: "utf8", timeout: 120000, env: { ...process.env, ORCA_ADE_BIN: ade } });
    if (call.error || call.status !== 0) fail(`research dispatch outcome needs inspection: ${receipt}`);
    const dispatched = read(receipt);
    if (dispatched.state !== "turn_started" || !dispatched.task || !dispatched.dispatch || !dispatched.terminal) fail(`research dispatch outcome needs inspection: ${receipt}`);
    return { status: "researching", question_id: id, task: dispatched.task, dispatch: dispatched.dispatch, receipt };
  });
}

export function researchStatus(runDir: string, id: string, ade = process.env.ORCA_ADE_BIN || "orca-ide") {
  const [path, question, config] = getQuestion(runDir, id);
  if (!question.research) fail("question has no research Task");
  const receipt = read(question.research.receipt);
  if (receipt.run !== config.orca_run || receipt.from !== config.coordinator || receipt.worktree !== `path:${config.worktree}` ||
      !receipt.task || !receipt.dispatch || !receipt.terminal) fail("research dispatch receipt does not match this Run");
  const task = (orca(ade, ["orchestration", "task-list", "--run", config.orca_run]).tasks ?? []).find((x: any) => x.id === receipt.task);
  const dispatch = orca(ade, ["orchestration", "dispatch-show", "--task", receipt.task]).dispatch;
  if (!task || task.run_id !== config.orca_run || dispatch?.id !== receipt.dispatch || dispatch.run_id !== config.orca_run || dispatch.task_id !== receipt.task ||
      !coordinatorOwnsTask(task, dispatch, config.coordinator) || dispatch.assignee_handle !== receipt.terminal) fail("research Task or Dispatch identity differs from its receipt");
  if (["failed", "blocked"].includes(task.status)) return { status: "research_failed", task: receipt.task, receipt: question.research.receipt };
  if (task.status !== "completed") return { status: "research_running", task: receipt.task };
  let report: any;
  try { report = JSON.parse(task.result); } catch { fail("research Task lacks a structured Orca result"); }
  if (report.reportedBy !== receipt.terminal || report.outcome !== "succeeded" || !existsSync(question.research.handoff)) fail("research handoff does not match completed Orca Task");
  const handoff = read(question.research.handoff);
  if (typeof handoff.answer !== "string" || !Array.isArray(handoff.evidence) || typeof handoff.needs_user !== "boolean") fail("research handoff is incomplete");
  if (!question.research.terminal_closed_at) {
    orca(ade, ["terminal", "close", "--terminal", receipt.terminal, "--tab"]);
    question.research.terminal_closed_at = new Date().toISOString();
    write(path, question);
  }
  return { status: "research_ready", task: receipt.task, answer: handoff.answer, evidence: handoff.evidence, needs_user: handoff.needs_user };
}

// The Run's code as it is now, uncommitted and new files included, as a commit no branch, stash or index points to.
// Anything going wrong falls back to HEAD and says so: the Expert can still read the Run's directory.
function snapshotOf(worktree: string, index: string): { commit: string; note?: string } {
  const who = { GIT_AUTHOR_NAME: "Orca workflow", GIT_AUTHOR_EMAIL: "workflow@orca.local", GIT_COMMITTER_NAME: "Orca workflow", GIT_COMMITTER_EMAIL: "workflow@orca.local" };
  const git = (args: string[], env: Record<string, string> = {}) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  const head = git(["rev-parse", "HEAD"]).stdout.trim();
  const temp = { GIT_INDEX_FILE: index };
  const tree = git(["read-tree", "HEAD"], temp).status === 0 && git(["add", "-A"], temp).status === 0 ? git(["write-tree"], temp) : undefined;
  const commit = tree?.status === 0 ? git(["commit-tree", tree.stdout.trim(), "-p", head, "-m", "Expert snapshot"], who) : undefined;
  try { rmSync(index, { force: true }); } catch { /* left in the Run directory */ }
  return commit?.status === 0 && commit.stdout.trim() ? { commit: commit.stdout.trim() }
    : { commit: head, note: "uncommitted changes could not be copied; read them in the Run's directory" };
}

// Close the Expert's terminal, remove its copy and the branch Orca made for it, once. Whatever will not go is reported, never fatal.
function cleanUpExpert(runDir: string, path: string, question: Question, ade: string) {
  const expert = question.expert!;
  if (expert.cleaned_at) return;
  const config = read(resolve(runDir, "runner.json"));
  const receipt = existsSync(expert.receipt) ? read(expert.receipt) : {};
  if (receipt.terminal) try { orca(ade, ["terminal", "close", "--terminal", receipt.terminal, "--tab"]); } catch { /* already closed */ }
  if (expert.worktree) {
    try { orca(ade, ["worktree", "rm", "--worktree", `path:${expert.worktree}`, "--force"]); }
    catch (error) { expert.worktree_left = `${expert.worktree} (${(error as Error).message.slice(0, 200)})`; }
  }
  if (expert.branch) spawnSync("git", ["-C", config.worktree, "branch", "-D", expert.branch], { encoding: "utf8" });
  expert.cleaned_at = new Date().toISOString();
  write(path, question);
}

// A worker failed to fix one problem in three rounds and the key problem is still open: an Expert works on it in a
// throwaway copy of the Run's code and proposes a solution, which the coordinator takes to the user.
export function startExpert(runDir: string, id: string, instructions: string, ade = process.env.ORCA_ADE_BIN || "orca-ide") {
  const [path] = getQuestion(runDir, id);
  return withLock(path, () => {
    const [currentPath, question, config] = getQuestion(runDir, id);
    if (!["needs_routing", "researching", "awaiting_user"].includes(question.status) || !instructions.trim()) fail("question is not open or instructions are empty");
    const prior = question.expert;
    if (prior && !prior.cleaned_at && existsSync(prior.receipt)) {
      const receipt = read(prior.receipt);
      if (receipt.state === "turn_started") return { status: "expert_already_started", question_id: id, expert: prior };
      // Orca may already hold a Task for it: never a second one; the coordinator looks with expert-status or gives it up with expert-stop.
      if (receipt.task_creation_attempted) return { status: "expert_dispatch_unknown", question_id: id, receipt: prior.receipt };
      // Nothing reached Orca: set the broken start aside and try again in the same copy.
      if (receipt.terminal) try { orca(ade, ["terminal", "close", "--terminal", receipt.terminal, "--tab"]); } catch { /* already closed */ }
      renameSync(prior.receipt, `${prior.receipt}.${Date.now()}.aside`);
    }
    const state = read(resolve(runDir, "workflow-state.json"));
    let workflow: any = {};
    try { workflow = Bun.YAML.parse(readFileSync(workflowOf(state), "utf8")); } catch { /* defaults */ }
    // A workflow file without an Expert (a project's own, or one written before it) uses the Research agent instead.
    let choice, roleNote: string | undefined;
    try { choice = stageAgent(workflow, config, "expert", outOfQuota); }
    catch (error) {
      if (!String((error as Error).message).includes("must belong to exactly one")) throw error;
      choice = stageAgent(workflow, config, "research", outOfQuota); roleNote = "no Expert in this workflow file; the Research agent works as the Expert";
    }
    // Asked again after an Expert has finished: a new attempt with its own files and copy.
    const attempt = prior?.cleaned_at ? (prior.attempt ?? 1) + 1 : prior?.attempt ?? 1;
    const base = resolve(runDir, "questions", `${id}-expert-${attempt}`);
    const expert: NonNullable<Question["expert"]> = { attempt, spec: `${base}.txt`, handoff: `${base}.json`, patch: `${base}.patch`,
      receipt: resolve(runDir, "dispatch-receipts", `${id}-expert-${attempt}.json`) };
    question.expert = expert;
    write(currentPath, question); // Reserve before the copy and any Orca mutation.
    const snapshot = snapshotOf(config.worktree, `${base}.index`);
    const copy = createManagedWorktree({ source: config.worktree, name: `expert-${hash(`${question.run_id}/${id}/${attempt}`).slice(0, 10)}`, receipt: `${base}-worktree.json` });
    const branch = spawnSync("git", ["-C", copy.worktree, "symbolic-ref", "--short", "-q", "HEAD"], { encoding: "utf8" }).stdout.trim();
    // A retry finds the copy already switched away from its branch: the branch named the first time is kept.
    const named = branch || (prior && !prior.cleaned_at ? prior.branch : undefined);
    expert.worktree = copy.worktree; expert.snapshot = snapshot.commit; if (named) expert.branch = named;
    write(currentPath, question);
    const checkout = spawnSync("git", ["-C", copy.worktree, "checkout", "-q", "--detach", snapshot.commit], { encoding: "utf8" });
    if (checkout.status !== 0) fail(`the Expert's copy ${copy.worktree} could not switch to ${snapshot.commit}: ${checkout.stderr.slice(0, 300)}`);
    writeFileSync(expert.spec, [
      `Technical expert for Orca question ${id} in Run ${question.run_id}. A worker could not fix one problem in three rounds of repair and retest, and the key problem is still not solved.`,
      `The worker's report: ${question.text}`, `The coordinator's instructions: ${instructions}`,
      `You work in ${copy.worktree}, a throwaway copy of the Run's code at commit ${snapshot.commit}${snapshot.note ? ` (${snapshot.note})` : ""}. The Run's own directory is ${config.worktree}: read it if you need to, never change it. Do not commit or push. Do not answer the worker or the user: the coordinator takes your proposal to the user. Do not ask the coordinator questions either: what you cannot settle goes into not_verified or your proposal.`,
      "Find the root cause with the superpowers systematic-debugging skill; where a library, platform, service or model interface is involved, look up known causes and solutions on the web first. Try the fix in your copy and run the tests it reaches, to show it works.",
      `Write the change of your fix, new files included, as a diff (git -C ${copy.worktree} add -A, then git -C ${copy.worktree} diff --cached ${snapshot.commit}) to ${expert.patch}. Atomically write ${expert.handoff} as JSON: {"root_cause":"...","solution":"...","alternatives":[{"approach":"...","why_not":"..."}],"changes_architecture":false,"cost":"...","verified":[{"command":"...","result":"..."}],"not_verified":["..."],"patch":"${expert.patch} or null","evidence":["..."]}. Write the text in plain Chinese the user can follow. Then report worker_done exactly once using your live Orca preamble.`,
    ].join("\n") + "\n", { mode: 0o600 });
    const call = spawnSync(process.execPath, [resolve(import.meta.dir, "orca-dispatch.ts"), "--run", config.orca_run,
      "--from", config.coordinator, "--worktree", `path:${copy.worktree}`, "--spec-file", expert.spec,
      "--receipt-file", expert.receipt, "--agent", choice.agent, ...(choice.model ? ["--model", choice.model] : []), "--title", `Expert · ${requestSummary(state)}`,
      "--unattended", ...(config.container_sandbox_fallback && choice.agent === "codex" ? ["--container-sandbox-fallback"] : [])],
    { encoding: "utf8", timeout: 120000, env: { ...process.env, ORCA_ADE_BIN: ade } });
    const dispatched = existsSync(expert.receipt) ? read(expert.receipt) : {};
    if (call.error || call.status !== 0 || dispatched.state !== "turn_started" || !dispatched.task) {
      return { status: dispatched.task_creation_attempted ? "expert_dispatch_unknown" : "expert_not_started", question_id: id, receipt: expert.receipt,
        note: "run expert-start again to retry, or expert-stop to give it up", error: (call.stderr ?? "").slice(-300) };
    }
    if (question.status === "needs_routing") { question.status = "researching"; write(currentPath, question); }
    return { status: "expert_working", question_id: id, task: dispatched.task, agent: choice.agent, model: choice.model, worktree: copy.worktree,
      ...(snapshot.note || roleNote ? { note: [roleNote, snapshot.note].filter(Boolean).join("; ") } : {}) };
  });
}

// What the Expert handed in, as it is: the coordinator judges a proposal with missing parts, nothing is refused here.
// Once the Task has ended, its terminal is closed and the copy removed.
export function expertStatus(runDir: string, id: string, ade = process.env.ORCA_ADE_BIN || "orca-ide") {
  const [path] = getQuestion(runDir, id);
  return withLock(path, () => {
    const [currentPath, question, config] = getQuestion(runDir, id);
    const expert = question.expert ?? fail("question has no Expert Task");
    const receipt = existsSync(expert.receipt) ? read(expert.receipt) : {};
    if (!expert.cleaned_at) {
      if (!receipt.task) return { status: "expert_not_started", receipt: expert.receipt, note: "run expert-start again to retry, or expert-stop to give it up" };
      if (receipt.run !== config.orca_run || receipt.from !== config.coordinator || receipt.worktree !== `path:${expert.worktree}`) fail("Expert dispatch receipt does not match this Run");
      const task = (orca(ade, ["orchestration", "task-list", "--run", config.orca_run]).tasks ?? []).find((x: any) => x.id === receipt.task);
      if (task && !["completed", "failed", "blocked", "cancelled"].includes(task.status)) return { status: "expert_working", task: receipt.task };
      expert.outcome = task?.status ?? "missing";
      cleanUpExpert(runDir, currentPath, question, ade);
    }
    return expertHandIn(expert);
  });
}

// The coordinator gives up on an Expert that hangs or is no longer needed; what it handed in so far is returned.
export function stopExpert(runDir: string, id: string, ade = process.env.ORCA_ADE_BIN || "orca-ide") {
  const [path] = getQuestion(runDir, id);
  return withLock(path, () => {
    const [currentPath, question] = getQuestion(runDir, id);
    const expert = question.expert ?? fail("question has no Expert Task");
    if (!expert.cleaned_at) { expert.outcome = "stopped"; cleanUpExpert(runDir, currentPath, question, ade); }
    return expertHandIn(expert);
  });
}

function expertHandIn(expert: NonNullable<Question["expert"]>) {
  let proposal: any;
  try { proposal = read(expert.handoff); } catch { /* not written, or not JSON */ }
  const missing = ["root_cause", "solution", "changes_architecture", "verified"].filter(key => proposal?.[key] === undefined);
  return { status: expert.outcome === "completed" ? "expert_done" : expert.outcome === "stopped" ? "expert_stopped" : "expert_failed",
    proposal: proposal ?? null, ...(missing.length ? { missing } : {}), patch: existsSync(expert.patch) ? expert.patch : null,
    ...(expert.worktree_left ? { worktree_left: expert.worktree_left } : {}) };
}

if (import.meta.main) {
  const args = process.argv.slice(2), command = args[0] ?? "help";
  const arg = (key: string) => { const at = args.indexOf(`--${key}`); return at < 0 ? undefined : args[at + 1]; };
  const requireArg = (key: string) => arg(key) || fail(`missing --${key}`);
  const runDir = resolve(arg("run-dir") ?? ".");
  try {
    if (command === "scan") console.log(JSON.stringify(scanOrcaQuestions(runDir)));
    else if (command === "dismiss") console.log(JSON.stringify(dismissQuestion(runDir, requireArg("id"))));
    else if (command === "user") console.log(JSON.stringify(routeQuestionToUser(runDir, requireArg("id"), arg("note"))));
    else if (command === "research-start") console.log(JSON.stringify(startResearch(runDir, requireArg("id"), requireArg("instructions"))));
    else if (command === "research-status") console.log(JSON.stringify(researchStatus(runDir, requireArg("id"))));
    else if (command === "expert-start") console.log(JSON.stringify(startExpert(runDir, requireArg("id"), requireArg("instructions"))));
    else if (command === "expert-status") console.log(JSON.stringify(expertStatus(runDir, requireArg("id"))));
    else if (command === "expert-stop") console.log(JSON.stringify(stopExpert(runDir, requireArg("id"))));
    else if (command === "answer") console.log(JSON.stringify(replyToQuestion(runDir, requireArg("id"), requireArg("text"), requireArg("channel") as Question["answer_channel"], arg("message-id"), arg("thread-id"), undefined, arg("initiator-session"), arg("user-authorization-text"))));
    else if (command === "help") console.log("workflow-questions scan|research-start|research-status|expert-start|expert-status|expert-stop|user|answer|dismiss --run-dir DIR [--id ORCA_MSG_ID] [--instructions RESEARCH] [--note FOR_THE_USER] [--text ANSWER --channel coordinator|conversation|email|initiator --message-id ID --thread-id ID --initiator-session SESSION]");
    else fail(`unknown command ${command}`);
  } catch (error) { console.error(`workflow-questions: ${(error as Error).message}`); process.exitCode = 1; }
}
