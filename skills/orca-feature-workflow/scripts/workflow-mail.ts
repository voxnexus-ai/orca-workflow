#!/usr/bin/env bun
// File-backed handoff between the portable workflow runner and a coordinator
// agent with a Gmail connector. This program never holds mail credentials.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DECISIONS, changeSubject, mailAddress } from "./workflow-approval";
import { acquireDirLock } from "./workflow-run-lock";
import { coordinatorNoticeUnconfirmed, workerMessageQueued } from "./workflow-alert-scope";

const argv = process.argv.slice(2);
const command = argv[0] ?? "help";
const option = (name: string) => { const at = argv.indexOf(`--${name}`); return at < 0 ? undefined : argv[at + 1]; };
const need = (name: string) => option(name) || fail(`missing --${name}`);
const fail = (message: string): never => { throw new Error(message); };
const runDir = resolve(option("run-dir") ?? ".");
const mailDir = resolve(runDir, "mail");
const state = () => JSON.parse(readFileSync(resolve(runDir, "workflow-state.json"), "utf8"));
const config = () => JSON.parse(readFileSync(resolve(runDir, "runner.json"), "utf8"));
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function write(path: string, value: unknown) {
  const temp = resolve(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}
function requestPath() {
  const path = resolve(need("request"));
  if (dirname(path) !== mailDir || !path.endsWith(".json")) fail("request must be a JSON file in this Run's mail directory");
  return path;
}
function expectedSubject(request: any, current: any) {
  if (request.kind === "clarification") {
    const question = current.pending_question;
    if (current.stage !== "clarify" || !question || !existsSync(question.path) || sha256(readFileSync(question.path)) !== question.sha256) fail("clarification is no longer awaiting the user");
    return { question_sha256: question.sha256, question_path: question.path, stage: "clarify" };
  }
  if (request.kind === "alert") return { alert_sha256: sha256(readFileSync(request.content_path)) };
  if (request.kind === "coordinator_question") {
    const id = request.subject?.question_id;
    if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) fail("invalid coordinator question ID");
    const questionPath = resolve(runDir, "coordinator-questions", `${id}.json`);
    if (!existsSync(questionPath) || read(questionPath).status !== "awaiting_user") fail("coordinator question is no longer awaiting the user");
    return { question_id: id, question_sha256: sha256(read(questionPath).text) };
  }
  if (request.kind === "question") {
    const id = request.subject?.question_id;
    if (typeof id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(id)) fail("invalid question ID");
    const questionPath = resolve(runDir, "questions", `${id}.json`);
    if (!existsSync(questionPath)) fail("question no longer exists");
    const question = read(questionPath);
    if (question.run_id !== config().orca_run || question.stage !== current.stage || !["awaiting_user", "orphaned"].includes(question.status)) fail("question is no longer awaiting the user");
    return { question_id: id, question_sha256: sha256(question.text), stage: question.stage };
  }
  if (request.kind === "approval" && current.stage === "change_approval") { try { return changeSubject(current); } catch (error) { fail((error as Error).message); } }
  const keys = request.kind === "delivery_report" ? ["delivery"] : current.stage === "merge_approval" ? ["pr"] : ["spec", "plan"];
  const subject: Record<string, string> = Object.fromEntries(keys.map(key => {
    const artifact = current.artifacts[key] ?? fail(`missing ${key} artifact`);
    if (sha256(readFileSync(artifact.path)) !== artifact.sha256) fail(`${key} artifact changed since it was recorded`);
    return [key, artifact.sha256];
  }));
  if (request.kind === "approval" && current.stage === "merge_approval") {
    const pr = read(current.artifacts.pr.path);
    subject.pr_url = String(pr.url);
    subject.head_commit = String(pr.head_commit);
  }
  return subject;
}
function validate(request: any, path: string) {
  const current = state(), runner = config();
  if (request.run_id !== current.run_id || request.to !== runner.mail_to) fail("mail request belongs to a different Run or recipient");
  if (request.kind === "approval" && request.stage !== current.stage) fail("approval request is no longer at the current stage");
  if (["question", "clarification"].includes(request.kind) && request.stage !== current.stage) fail("question request is no longer at the current stage");
  if (request.kind === "delivery_report" && !current.artifacts.delivery) fail("delivery report is no longer present");
  if (request.kind === "alert" && request.stage !== current.stage && (!request.coordinator_notice || request.worker_task)) fail("alert no longer applies to the current stage");
  if (request.kind === "alert" && request.worker_task) {
    if (!workerMessageQueued(runDir, request.worker_task, request.worker_request_id)) fail("alert no longer applies to the queued worker message");
  }
  if (request.kind === "alert" && request.coordinator_notice) {
    if (!coordinatorNoticeUnconfirmed(runDir, request.coordinator_notice, request.notice_identity, request.coordinator_notice_id)) fail("alert no longer applies to the coordinator notice");
  }
  if (JSON.stringify(request.subject) !== JSON.stringify(expectedSubject(request, current))) fail("mail request refers to stale artifact versions");
  if (!existsSync(request.content_path)) fail("mail content is missing");
  const marker = `[WF ${request.run_id} ${basename(path).match(/-([0-9a-f]{12})\.json$/)?.[1] ?? fail("invalid request marker")}]`;
  return { current, marker };
}
function locked<T>(path: string, action: () => T): T {
  const lock = `${path}.lock`;
  const release = acquireDirLock(lock) ?? fail("mail request is being handled by another process");
  try { return action(); } finally { release(); }
}

try {
  if (command === "list") {
    const requests = existsSync(mailDir) ? readdirSync(mailDir).filter(name => name.endsWith(".json")).map(name => ({ path: resolve(mailDir, name), ...read(resolve(mailDir, name)) })) : [];
    console.log(JSON.stringify(requests));
  } else if (command === "close-poll") {
    const path = requestPath(), reason = need("reason");
    const closed = locked(path, () => {
      const request = read(path);
      if (request.run_id !== state().run_id) fail("mail request belongs to a different Run");
      const next = { ...request, polling_closed: request.polling_closed ?? { channel: "conversation", reason, at: new Date().toISOString() } };
      write(path, next);
      return { path, polling_closed: next.polling_closed };
    });
    console.log(JSON.stringify(closed));
  } else if (command === "claim") {
    const path = requestPath();
    const claimed = locked(path, () => {
      const request = read(path);
      if (request.status !== "pending_agent_send") fail(`request status is ${request.status}; inspect Gmail before retrying`);
      if (request.send_after && Date.parse(request.send_after) > Date.now()) fail(`request is scheduled to be sent at ${request.send_after}`);
      const { marker } = validate(request, path);
      const token = randomUUID();
      write(path, { ...request, status: "sending", claim_token: token, claimed_at: new Date().toISOString(), marker });
      return { path, token, marker, to: request.to, kind: request.kind, stage: request.stage, subject: request.subject, title: request.title, content: readFileSync(request.content_path, "utf8") };
    });
    console.log(JSON.stringify(claimed));
  } else if (command === "sent") {
    const path = requestPath(), token = need("claim-token"), messageId = need("message-id"), threadId = need("thread-id");
    const updated = locked(path, () => {
      const request = read(path);
      if (request.status === "sent" && request.gmail_message_id === messageId && request.gmail_thread_id === threadId) return request;
      if (request.status !== "sending" || request.claim_token !== token) fail("claim token or status does not match");
      // The mail is out whatever happened meanwhile (e.g. answered in conversation): record it, so its
      // thread is read. Whether a reply still applies is checked where it is used.
      if (request.run_id !== state().run_id || request.to !== config().mail_to) fail("mail request belongs to a different Run or recipient");
      const next = { ...request, status: "sent", gmail_message_id: messageId, gmail_thread_id: threadId, sent_at: new Date().toISOString() };
      delete next.claim_token;
      write(path, next);
      return next;
    });
    console.log(JSON.stringify({ path, status: updated.status, gmail_message_id: updated.gmail_message_id, gmail_thread_id: updated.gmail_thread_id }));
  } else if (command === "reply") {
    const path = requestPath(), messageId = need("message-id"), threadId = need("thread-id");
    const internalDate = need("internal-date"), sender = need("from"), bodyFile = resolve(need("body-file"));
    if (dirname(bodyFile) !== mailDir || !bodyFile.endsWith(".txt")) fail("reply body must be a text file in this Run's mail directory");
    // No text (only an image, or nothing above the quote) is still a message from the user: recorded as it is.
    const body = readFileSync(bodyFile, "utf8").trim();
    const updated = locked(path, () => {
      const request = read(path);
      // Any mail the Run sent can carry a reply: the user talks to the coordinator in any thread.
      if (request.status !== "sent") fail("request was not sent");
      if (request.run_id !== state().run_id || request.to !== config().mail_to) fail("mail request belongs to a different Run or recipient");
      if (request.gmail_thread_id !== threadId) fail("reply is not in the sent thread");
      if (mailAddress(sender) !== mailAddress(request.to)) fail("reply sender is not the Run's recipient");
      if (request.gmail_message_id === messageId) fail("the sent message itself is not a reply");
      // Each Gmail message is recorded once, by its id; a newly seen one is what the user said last.
      if ([request.reply, ...(request.earlier_replies ?? [])].some(x => x?.message_id === messageId)) return request;
      // Gmail's internalDate (epoch ms), not a time the agent typed: that one may lack a zone or be off.
      if (!/^\d{12,14}$/.test(internalDate)) fail("reply needs Gmail's internalDate in epoch milliseconds");
      // Compare with the claim time: it precedes the real send, while sent_at may be recorded late after a crash.
      if (!(Number(internalDate) > Date.parse(request.claimed_at))) fail("reply is older than the mail it answers");
      // Replies are recorded oldest first; one that turns up after a newer one is not taken as the user's last word.
      if (request.reply?.internal_date && Number(internalDate) < request.reply.internal_date) fail("reply is older than the user's latest recorded reply");
      const next = { ...request, ...(request.reply ? { earlier_replies: [...(request.earlier_replies ?? []), request.reply] } : {}),
        reply: { message_id: messageId, thread_id: threadId, received_at: new Date(Number(internalDate)).toISOString(), internal_date: Number(internalDate),
          from: sender, body, recorded_at: new Date().toISOString() } };
      write(path, next);
      return next;
    });
    console.log(JSON.stringify({ path, reply: updated.reply }));
  } else if (command === "help") {
    console.log("workflow-mail list|claim|sent|reply --run-dir DIR [--request FILE] [--claim-token TOKEN --message-id ID --thread-id ID] [--internal-date EPOCH_MS --from ADDRESS --body-file FILE]");
  } else fail(`unknown command ${command}`);
} catch (error) { console.error(`workflow-mail: ${(error as Error).message}`); process.exitCode = 1; }
