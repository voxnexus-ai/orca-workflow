import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasOutstandingMail, mailWatchOnce } from "../scripts/workflow-mail-watch";
import { claimCoordinatorMessage } from "../scripts/workflow-coordinator";
import { acknowledgeNotification, ensureNotification, listNotifications, notifyNotification } from "../scripts/workflow-notification";
import { persistMessage } from "../scripts/workflow-inbox";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mail-poll-")), dir = join(root, "run");
  mkdirSync(join(dir, "mail"), { recursive: true });
  const state = (stage: string) => writeFileSync(join(dir, "workflow-state.json"), JSON.stringify({ run_id: "r", stage }));
  const request = (extra = {}) => writeFileSync(join(dir, "mail", "alert-aaaaaaaaaaaa.json"), JSON.stringify({ run_id: "r", stage: "blocked", kind: "alert", to: "owner@example.test", status: "sent", claimed_at: new Date().toISOString(), gmail_thread_id: "t", gmail_message_id: "s", ...extra }));
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ mail_to: "owner@example.test", orca_run: "r" }));
  state("blocked"); request();
  return { root, dir, state, request };
}
test("an email reply ends polling even while the Run stays at the same stage", () => {
  const f = fixture();
  expect(hasOutstandingMail(f.root)).toBe(true);
  f.request({ reply: { message_id: "answer", received_at: new Date().toISOString() } });
  writeFileSync(join(f.dir, "mail-handoffs.json"), JSON.stringify({ "alert-aaaaaaaaaaaa.json": "answer" }));
  expect(hasOutstandingMail(f.root)).toBe(false);
});
test("a conversation answer closes the request without changing the stage", () => {
  const f = fixture(); f.request({ polling_closed: { channel: "conversation", reason: "user answered" } });
  expect(hasOutstandingMail(f.root)).toBe(false);
});
test("a cancelled Run has no work even with unsent mail and supervision enabled", () => {
  const f = fixture(); f.state("cancelled"); f.request({ status: "pending_agent_send" });
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ mail_to: "owner@example.test", question_router_enabled: true }));
  expect(hasOutstandingMail(f.root)).toBe(false);
});

test("close-poll records a conversation answer through the supported command", () => {
  const f = fixture();
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/workflow-mail.ts"), "close-poll", "--run-dir", f.dir,
    "--request", join(f.dir, "mail", "alert-aaaaaaaaaaaa.json"), "--reason", "user answered in terminal"]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).polling_closed.channel).toBe("conversation");
  expect(hasOutstandingMail(f.root)).toBe(false);
});


test("unconfigured Runs and cancelled Runs never launch the mail agent", async () => {
  const { mailWatchOnce } = await import("../scripts/workflow-mail-watch");
  const f = fixture();
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r" }));
  expect(hasOutstandingMail(f.root)).toBe(false);
  expect(mailWatchOnce(f.root, Date.now(), "/missing-must-not-launch")).toEqual([]);
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r", mail_to: "owner@example.test" }));
  f.state("cancelled"); f.request({ status: "sending" });
  expect(mailWatchOnce(f.root, Date.now(), "/missing-must-not-launch")).toEqual([]);
});

test("pending coordinator feedback keeps a completed no-mail Run watched and sends only a pure wake", () => {
  const f = fixture();
  f.state("complete");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r", coordinator: "term_coordinator" }));
  const notice = ensureNotification(f.dir, { run: "r", key: "mail-failure:episode-1", kind: "mail_failure",
    body: "Gmail mailbox unavailable", coordinator: "term_coordinator" });
  const sent = join(f.root, "terminal-calls.txt"), orca = join(f.root, "orca");
  writeFileSync(orca, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sent}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'\n`);
  chmodSync(orca, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = orca;
  try {
    expect(hasOutstandingMail(f.root)).toBe(true);
    expect(mailWatchOnce(f.root, Date.now(), "/missing-agent")).toEqual([]);
    expect(readFileSync(sent, "utf8")).toContain("Read pending durable matters");
    expect(readFileSync(sent, "utf8")).not.toContain("Gmail mailbox unavailable");
    expect(listNotifications(f.dir).find(item => item.id === notice.id)).toMatchObject({ status: "pending", escalation: "unavailable_no_mail" });
    acknowledgeNotification(f.dir, { run: "r", id: notice.id, instance_id: notice.instance_id, coordinator: "term_coordinator" });
    expect(hasOutstandingMail(f.root)).toBe(false);
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("claiming a pending inbox notification stops later mail-watch wake and scoped fallback", () => {
  const f = fixture();
  f.state("complete");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r", coordinator: "term_coordinator", mail_to: "owner@example.test" }));
  persistMessage(f.dir, "r", { id: "msg_pending", type: "status", payload: { text: "pending inbox message" } });
  const notice = ensureNotification(f.dir, { run: "r", key: "inbox:msg_pending", kind: "inbox", body: "Inbox item needs handling",
    coordinator: "term_coordinator", source: { message_id: "msg_pending", type: "status" } });
  notifyNotification(f.dir, notice.id, { now: 1_000, mailAvailable: true, send: () => ({ stages: ["input_accepted"], requestId: "wake_req" }) });
  expect(claimCoordinatorMessage(f.dir, "msg_pending").claimed_at).toBeTruthy();
  expect(listNotifications(f.dir).find(item => item.id === notice.id)?.status).toBe("received");

  const calls = join(f.root, "mail-watch-terminal-calls.txt"), orca = join(f.root, "orca");
  const alertsBefore = readdirSync(join(f.dir, "mail")).filter(name => name.startsWith("alert-") && name.endsWith(".json")).length;
  writeFileSync(orca, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'\n`);
  chmodSync(orca, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = orca;
  try {
    expect(mailWatchOnce(f.root, 1_000 + 10 * 60_000, "/missing-agent")).toEqual([]);
    expect(existsSync(calls)).toBe(false);
    expect(readdirSync(join(f.dir, "mail")).filter(name => name.startsWith("alert-") && name.endsWith(".json"))).toHaveLength(alertsBefore);
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("mail polling retires an ended Run's reply notice before retry and preserves completion notices", () => {
  const f = fixture();
  f.state("complete");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r", coordinator: "term_coordinator", mail_to: "owner@example.test" }));
  const requestName = "approval-implementation_approval-123456789abc.json";
  writeFileSync(join(f.dir, "mail", requestName), JSON.stringify({ run_id: "r", kind: "approval", status: "sent",
    to: "owner@example.test", gmail_thread_id: "t1", gmail_message_id: "sent1", claimed_at: new Date().toISOString(),
    reply: { message_id: "reply1", body: "user reply text" } }));
  const replyNotice = ensureNotification(f.dir, { run: "r", key: `mail-reply:${requestName}:reply1`, kind: "mail_reply",
    body: "user reply text", coordinator: "term_coordinator", source: { type: "mail_reply", request: requestName, reply_id: "reply1" } });
  const completion = ensureNotification(f.dir, { run: "r", key: "completion:run-finished", kind: "completion",
    body: "Run completed", coordinator: "term_coordinator" });
  const calls = join(f.root, "terminal-calls.txt"), orca = join(f.root, "orca");
  writeFileSync(orca, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'\n`);
  chmodSync(orca, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = orca;
  try {
    expect(mailWatchOnce(f.root, Date.now() + 10 * 60_000, "/missing-agent")).toEqual([]);
    expect(listNotifications(f.dir).find(item => item.id === replyNotice.id)?.status).toBe("obsolete");
    expect(listNotifications(f.dir).find(item => item.id === replyNotice.id)?.attempts).toHaveLength(0);
    expect(listNotifications(f.dir).find(item => item.id === completion.id)?.status).toBe("pending");
    expect(listNotifications(f.dir).find(item => item.id === completion.id)?.attempts).toHaveLength(1);
    expect(readFileSync(calls, "utf8")).toContain("Read pending durable matters");
    expect(readFileSync(calls, "utf8")).not.toContain("user reply text");
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});

test("a completed Run sends only a due notification-scoped fallback email", () => {
  const f = fixture();
  f.state("complete");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ run_dir: f.dir, orca_run: "r", coordinator: "term_coordinator",
    mail_to: "owner@example.test", worktree: f.dir }));
  const now = Date.now() + 10 * 60_000;
  const notice = ensureNotification(f.dir, { run: "r", key: "mail-failure:episode", kind: "mail_failure", body: "mail failed", coordinator: "term_coordinator" });
  notifyNotification(f.dir, notice.id, { now: now - 10 * 60_000, mailAvailable: true, send: () => ({ stages: ["turn_started"] }) });

  const regularContent = join(f.dir, "mail", "regular.txt"), regular = join(f.dir, "mail", "question-complete-aaaaaaaaaaaa.json");
  writeFileSync(regularContent, "business question");
  writeFileSync(regular, JSON.stringify({ run_id: "r", kind: "question", stage: "complete", to: "owner@example.test",
    status: "pending_agent_send", content_path: regularContent, subject: {} }));
  const prompt = join(f.root, "agent-prompt.txt"), fakeAgent = join(f.root, "fake-mail-agent"), orca = join(f.root, "orca");
  writeFileSync(fakeAgent, `#!/bin/sh\ncat > '${prompt}'\npython3 - '${prompt}' <<'PY'\nimport json, re, sys\ntext = open(sys.argv[1]).read()\nwork = json.loads(re.search(r'Work \\(JSON\\): (.*)', text).group(1))\nresult = {"sent": [{"request": item["request"], "message_id": "fallback-sent", "thread_id": "fallback-thread"} for item in work["send"]], "replies": [], "errors": []}\nprint(json.dumps({"result": json.dumps(result)}))\nPY\n`);
  writeFileSync(orca, `#!/bin/sh\necho '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"]}}}}'\n`);
  chmodSync(fakeAgent, 0o755); chmodSync(orca, 0o755);
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = orca;
  try {
    expect(mailWatchOnce(f.root, now, fakeAgent)).toContainEqual({ run: "r", status: "checked" });
    const sentFallback = readdirSync(join(f.dir, "mail")).filter(name => name.endsWith(".json"))
      .map(name => JSON.parse(readFileSync(join(f.dir, "mail", name), "utf8")))
      .find(request => request.coordinator_notice === "notification");
    expect(sentFallback?.coordinator_notice_id).toBe(notice.instance_id);
    expect(sentFallback?.status).toBe("sent");
    expect(JSON.parse(readFileSync(regular, "utf8")).status).toBe("pending_agent_send");
    expect(readFileSync(prompt, "utf8")).not.toContain("business question");
  } finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
});
test("parked Runs and removed worktrees stop mail even with an unanswered alert", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "runner-park.json"), JSON.stringify({ status: "parked" }));
  expect(hasOutstandingMail(f.root)).toBe(false);
  const g = fixture();
  writeFileSync(join(g.dir, "runner.json"), JSON.stringify({ orca_run: "r", mail_to: "owner@example.test", worktree: join(g.root, "removed") }));
  expect(hasOutstandingMail(g.root)).toBe(false);
});
test("a newly sent request starts its own poll after an older request was answered", () => {
  const f = fixture(); f.request({ reply: { message_id: "answer" } });
  writeFileSync(join(f.dir, "mail-handoffs.json"), JSON.stringify({ "alert-aaaaaaaaaaaa.json": "answer" }));
  expect(hasOutstandingMail(f.root)).toBe(false);
  writeFileSync(join(f.dir, "mail", "alert-bbbbbbbbbbbb.json"), JSON.stringify({ run_id: "r", stage: "blocked", kind: "alert", to: "owner@example.test", status: "sent", claimed_at: new Date().toISOString(), gmail_thread_id: "t", gmail_message_id: "new" }));
  expect(hasOutstandingMail(f.root)).toBe(true);
});

test("answered and explicitly closed requests never revive their thread", () => {
  const f = fixture(); f.request({ polling_closed: { channel: "conversation" } });
  writeFileSync(join(f.dir, "mail", "alert-bbbbbbbbbbbb.json"), JSON.stringify({ run_id: "r", stage: "blocked", kind: "alert", to: "owner@example.test", status: "sent", claimed_at: new Date(Date.now() + 1000).toISOString(), gmail_thread_id: "t", gmail_message_id: "new", reply: { message_id: "answer" } }));
  writeFileSync(join(f.dir, "mail-handoffs.json"), JSON.stringify({ "alert-bbbbbbbbbbbb.json": "answer" }));
  expect(hasOutstandingMail(f.root)).toBe(false);
});

test("answering a newer independent question preserves an older unanswered question in its thread", () => {
  const f = fixture();
  mkdirSync(join(f.dir, "coordinator-questions"));
  const question = (id: string, extra: any) => {
    writeFileSync(join(f.dir, "coordinator-questions", `${id}.json`), JSON.stringify({ status: extra.status }));
    writeFileSync(join(f.dir, "mail", `coordinator_question-${id}.json`), JSON.stringify({ run_id: "r", stage: "blocked", kind: "coordinator_question", subject: { question_id: id }, to: "owner@example.test", status: "sent", claimed_at: new Date(extra.time).toISOString(), gmail_thread_id: "questions", gmail_message_id: id, ...extra.mail }));
  };
  // Remove the unrelated fixture alert by closing it.
  f.request({ polling_closed: { channel: "conversation" } });
  question("111111111111", { status: "awaiting_user", time: Date.now() - 1000 });
  question("222222222222", { status: "answered", time: Date.now(), mail: { polling_closed: { channel: "conversation" } } });
  expect(hasOutstandingMail(f.root)).toBe(true);
});

test("terminal source retirement keeps reports and completion but stops ended wait retry", () => {
  const f = fixture(); f.state("cancelled");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r", coordinator: "term_coordinator" }));
  const wait = ensureNotification(f.dir, { run: "r", key: "ended-wait", kind: "wait", body: "approval", coordinator: "term_coordinator", source: { stage: "implementation_approval", reason: "approval" } });
  const completion = ensureNotification(f.dir, { run: "r", key: "complete-proof", kind: "merge_completed", body: "merged", coordinator: "term_coordinator" });
  const old = process.env.ORCA_ADE_BIN; process.env.ORCA_ADE_BIN = "/missing-orca-test";
  try { mailWatchOnce(f.root, 1000000, "/missing-mail-must-not-run"); }
  finally { if (old === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = old; }
  expect(listNotifications(f.dir).find(x => x.id === wait.id)?.status).toBe("obsolete");
  expect(listNotifications(f.dir).find(x => x.id === completion.id)?.status).toBe("pending");
});

test("shared mail watcher notifies the recorded chat instead of inheriting another coordinator session", () => {
  const f = fixture(), coordinator = "orca_session_id:chat-target";
  f.state("complete");
  writeFileSync(join(f.dir, "runner.json"), JSON.stringify({ orca_run: "r", coordinator }));
  const notice = ensureNotification(f.dir, { run: "r", key: "chat-mail", kind: "mail_failure", body: "pending", coordinator });
  const calls = join(f.root, "chat-calls.jsonl"), fake = join(f.root, "orca");
  writeFileSync(fake, `#!/usr/bin/env bun
const args=process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(calls)},JSON.stringify({args,session:process.env.ORCA_AGENT_SESSION_ID})+'\\n');
if(args[0]!=='orchestration'||args[1]!=='send'||process.env.ORCA_AGENT_SESSION_ID!=='chat-target') process.exit(99);
console.log(JSON.stringify({ok:true,result:{message:{id:'msg_chat'}}}));`);
  chmodSync(fake, 0o755);
  const oldBin = process.env.ORCA_ADE_BIN, oldSession = process.env.ORCA_AGENT_SESSION_ID;
  process.env.ORCA_ADE_BIN = fake; process.env.ORCA_AGENT_SESSION_ID = "another-chat";
  try {
    expect(mailWatchOnce(f.root, Date.now(), "/missing-agent")).toEqual([]);
    const sent = JSON.parse(readFileSync(calls, "utf8").trim());
    expect(sent.session).toBe("chat-target");
    expect(sent.args).toContain("--retry-request");
    const stored = listNotifications(f.dir).find(item => item.id === notice.id)!;
    expect(stored.attempts.at(-1)?.state).toBe("accepted");
    expect(stored.status).toBe("pending");
  } finally {
    if (oldBin === undefined) delete process.env.ORCA_ADE_BIN; else process.env.ORCA_ADE_BIN = oldBin;
    if (oldSession === undefined) delete process.env.ORCA_AGENT_SESSION_ID; else process.env.ORCA_AGENT_SESSION_ID = oldSession;
  }
});
