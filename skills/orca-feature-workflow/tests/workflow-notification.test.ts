import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { acknowledgeNotification, ensureNotification, listNotifications, retireInactiveRunNotifications, notificationPending, notifyNotification, retireNotification } from "../scripts/workflow-notification";
import { claimInboxEntry, listInbox, persistMessage, settleByRunner } from "../scripts/workflow-inbox";

function fixture() {
  const dir = mkdtempSync(resolve(tmpdir(), "notification-"));
  const input = { run: "native-run", key: "matter:1", kind: "test", body: "Original business detail: approve and merge", coordinator: "term-1" };
  writeFileSync(resolve(dir, "runner.json"), JSON.stringify({ orca_run: input.run, coordinator: input.coordinator }));
  const matter = ensureNotification(dir, input), sent: any[] = [];
  const send = (text: string, requestId?: string, terminal?: string) => { sent.push({ text, requestId, terminal }); return { requestId: "req", stages: ["turn_started"] }; };
  const ack = (extra = {}) => acknowledgeNotification(dir, { run: input.run, id: matter.id, instance_id: matter.instance_id, coordinator: input.coordinator, ...extra });
  return { dir, input, matter, sent, send, ack };
}
test("transport turn start never acknowledges; capped backoff continues pure wake", () => {
  const f = fixture();
  for (const now of [0, 10, 30, 300010]) notifyNotification(f.dir, f.matter.id, { send: f.send, now, retryMs: 10 });
  expect(f.sent).toHaveLength(4);
  expect(f.sent.every(x => !x.text.includes(f.input.body) && x.text.includes("notifications"))).toBe(true);
  expect(listNotifications(f.dir)[0].status).toBe("pending");
  expect(listNotifications(f.dir)[0].next_attempt_ms).toBeLessThanOrEqual(600010);
});
test("unknown without receipt retries pure wake and cannot block another matter", () => {
  const f = fixture(), g = ensureNotification(f.dir, { ...f.input, key: "matter:2" });
  const unknown = () => { throw new Error("response lost"); };
  notifyNotification(f.dir, f.matter.id, { send: unknown, now: 0, retryMs: 10 });
  notifyNotification(f.dir, g.id, { send: f.send, now: 1, retryMs: 10 });
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 10, retryMs: 10 });
  expect(f.sent).toHaveLength(1); expect(f.sent[0].requestId).toBeUndefined();
  expect(listNotifications(f.dir).find(x => x.id === g.id)?.attempts).toHaveLength(2);
  expect(listNotifications(f.dir).find(x => x.id === f.matter.id)?.attempts[0].state).toBe("unknown");
});
test("attempt persists before send, known retry keeps exact text/request", () => {
  const f = fixture();
  const send = (text: string, requestId?: string) => {
    const record = listNotifications(f.dir)[0]; expect(record.attempts.at(-1)?.state).toBe("attempting");
    f.sent.push({ text, requestId }); return { requestId: "exact", stages: ["input_accepted"] };
  };
  notifyNotification(f.dir, f.matter.id, { send, now: 0, retryMs: 10 });
  notifyNotification(f.dir, f.matter.id, { send, now: 10, retryMs: 10 });
  expect(f.sent[1]).toEqual({ text: f.sent[0].text, requestId: "exact" });
});
test("ack across restart cancels retry and fallback, leaves unknown transport truthful", () => {
  const f = fixture();
  notifyNotification(f.dir, f.matter.id, { send: () => { throw new Error("unknown"); }, now: 0 });
  f.ack(); expect(ensureNotification(f.dir, f.input).status).toBe("received");
  let alerts = 0;
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 1e9, mailAvailable: true, onAlert: () => { alerts++; } });
  expect(f.sent).toHaveLength(0); expect(alerts).toBe(0);
  expect(listNotifications(f.dir)[0].attempts[0].state).toBe("unknown");
});
test("partial feedback stops only its matter; duplicate feedback is idempotent", () => {
  const f = fixture(), g = ensureNotification(f.dir, { ...f.input, key: "matter:2" });
  f.ack(); const first = f.ack(); expect(f.ack().received_at_ms).toBe(first.received_at_ms);
  notifyNotification(f.dir, f.matter.id, { send: f.send });
  notifyNotification(f.dir, g.id, { send: f.send });
  expect(f.sent).toHaveLength(1); expect(notificationPending(f.dir, g.id)).toBe(true);
});
test("wrong Run, instance and coordinator feedback make no mutation", () => {
  const f = fixture(), before = JSON.stringify(listNotifications(f.dir));
  for (const extra of [{ run: "other" }, { instance_id: "other" }, { coordinator: "other" }]) expect(() => f.ack(extra)).toThrow();
  expect(JSON.stringify(listNotifications(f.dir))).toBe(before);
});
test("feedback while send is executing wins over later transport writeback", () => {
  const f = fixture();
  notifyNotification(f.dir, f.matter.id, { send: () => { f.ack(); return { stages: ["turn_started"] }; }, now: 0 });
  expect(listNotifications(f.dir)[0].status).toBe("received");
  expect(listNotifications(f.dir)[0].escalation).toBe("cancelled_received");
});
test("coordinator replacement preserves matter identity and rejects old receiver", () => {
  const f = fixture();
  notifyNotification(f.dir, f.matter.id, { send: () => ({ requestId: "old", stages: ["input_accepted"] }), now: 0, retryMs: 10 });
  writeFileSync(resolve(f.dir, "runner.json"), JSON.stringify({ orca_run: f.input.run, coordinator: "term-2" }));
  expect(() => f.ack()).toThrow();
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 10, retryMs: 10 });
  expect(f.sent[0].terminal).toBe("term-2"); expect(f.sent[0].requestId).toBeUndefined();
  expect(listNotifications(f.dir)[0].instance_id).toBe(f.matter.instance_id);
  f.ack({ coordinator: "term-2" });
});
test("no mail remains pending with inspectable failure and unavailable escalation", () => {
  const f = fixture();
  const record = notifyNotification(f.dir, f.matter.id, { send: () => { throw new Error("offline"); }, now: 0, mailAvailable: false });
  expect(record.status).toBe("pending"); expect(record.escalation).toBe("unavailable_no_mail"); expect(record.last_error).toContain("offline");
});
test("corrupt records are visible faults and never authorize fresh business input", () => {
  const f = fixture(), path = resolve(f.dir, "notifications", `${f.matter.id}.json`);
  writeFileSync(path, "broken");
  expect(listNotifications(f.dir)[0].status).toBe("fault");
  expect(() => ensureNotification(f.dir, f.input)).toThrow();
  expect(() => notifyNotification(f.dir, f.matter.id, { send: f.send })).toThrow();
  expect(readFileSync(path, "utf8")).toBe("broken"); expect(f.sent).toHaveLength(0);
});
test("fact becoming obsolete cancels retries without pretending it was received", () => {
  const f = fixture(); retireNotification(f.dir, f.matter.id, "automatically handled");
  expect(ensureNotification(f.dir, f.input).status).toBe("obsolete");
  notifyNotification(f.dir, f.matter.id, { send: f.send }); expect(f.sent).toHaveLength(0);
  expect(listNotifications(f.dir)[0].received_at_ms).toBeUndefined();
});

test("Run wake aggregates independent matters and rate limits newly arriving ones", () => {
  const f = fixture(), second = ensureNotification(f.dir, { ...f.input, key: "second" });
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 0, retryMs: 10 });
  notifyNotification(f.dir, second.id, { send: f.send, now: 0, retryMs: 10 });
  const third = ensureNotification(f.dir, { ...f.input, key: "third" });
  notifyNotification(f.dir, third.id, { send: f.send, now: 1, retryMs: 10 });
  expect(f.sent).toHaveLength(1);
  expect(listNotifications(f.dir).find(x => x.id === second.id)?.attempts).toHaveLength(1);
  notifyNotification(f.dir, third.id, { send: f.send, now: 10, retryMs: 10 });
  expect(f.sent).toHaveLength(2); expect(notificationPending(f.dir, third.id)).toBe(true);
});
test("parseable identity corruption is a fault and cannot be acknowledged or sent", () => {
  const f = fixture(), path = resolve(f.dir, "notifications", `${f.matter.id}.json`);
  const wrong = { ...f.matter, key: "another" }; writeFileSync(path, JSON.stringify(wrong));
  expect(listNotifications(f.dir)[0].status).toBe("fault"); expect(() => f.ack()).toThrow();
  expect(() => notifyNotification(f.dir, f.matter.id, { send: f.send })).toThrow();
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(wrong); expect(f.sent).toHaveLength(0);
});
test("fallback queue is durable, idempotent and cancelled after feedback", () => {
  const f = fixture(); let queued = 0;
  const deps = { send: f.send, retryMs: 10, mailAvailable: true, onAlert: () => { queued++; } };
  notifyNotification(f.dir, f.matter.id, { ...deps, now: 0 });
  notifyNotification(f.dir, f.matter.id, { ...deps, now: 300000 });
  notifyNotification(f.dir, f.matter.id, { ...deps, now: 600000 });
  expect(queued).toBe(1); expect(listNotifications(f.dir)[0].escalation).toBe("queued");
  f.ack(); notifyNotification(f.dir, f.matter.id, { ...deps, now: 900000 }); expect(queued).toBe(1);
});
test("fallback enqueue failure is retained for status and retries safely", () => {
  const f = fixture(); const deps = { send: f.send, retryMs: 10, mailAvailable: true, onAlert: () => { throw new Error("disk fault"); } };
  notifyNotification(f.dir, f.matter.id, { ...deps, now: 0 });
  const record = notifyNotification(f.dir, f.matter.id, { ...deps, now: 300000 });
  expect(record.escalation).toBe("failed"); expect(record.last_error).toContain("disk fault");
});

test("default fresh wakes start five minutes apart and back off with a cap", () => {
  const f = fixture();
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 0 });
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 299999 }); expect(f.sent).toHaveLength(1);
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 300000 }); expect(f.sent).toHaveLength(2);
  expect(listNotifications(f.dir)[0].next_attempt_ms).toBe(900000);
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 899999 }); expect(f.sent).toHaveLength(2);
  for (const now of [900000, 2100000, 3900000, 5700000]) notifyNotification(f.dir, f.matter.id, { send: f.send, now });
  expect(listNotifications(f.dir)[0].next_attempt_ms).toBe(7500000);
});
test("status exposes notification corruption and unavailable alerts without a live runner", async () => {
  const f = fixture();
  writeFileSync(resolve(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller", stage: "complete" }));
  writeFileSync(resolve(f.dir, "notifications", `${f.matter.id}.json`), "corrupt");
  writeFileSync(resolve(f.dir, "merge-completed-notice.json"), "corrupt");
  mkdirSync(resolve(f.dir, "alert-failures"));
  writeFileSync(resolve(f.dir, "alert-failures", "no-mail.json"), JSON.stringify({ status: "unavailable_no_mail" }));
  const { workflowStatus } = await import("../scripts/workflow-status");
  const result: any = workflowStatus(f.dir);
  expect(result.coordinator_notifications[0].status).toBe("fault");
  expect(result.notification_faults[0].status).toBe("unavailable_no_mail");
  expect(result.merge_completion_notice.status).toBe("fault");
});

test("a genuinely new matter never inherits a retired matter transport request", () => {
  const f = fixture();
  notifyNotification(f.dir, f.matter.id, { send: () => ({ requestId: "old-stop", stages: ["input_accepted"] }), now: 0, retryMs: 10 });
  retireNotification(f.dir, f.matter.id, "runner recovered");
  const next = ensureNotification(f.dir, { ...f.input, key: "new-stop" });
  notifyNotification(f.dir, next.id, { send: f.send, now: 10, retryMs: 10 });
  expect(f.sent).toHaveLength(1); expect(f.sent[0].requestId).toBeUndefined();
});

test("ending an acknowledged matter preserves receipt and retires its business instance", () => {
  const f = fixture(), received = f.ack();
  const ended = retireNotification(f.dir, f.matter.id, "wait really ended");
  expect(ended.status).toBe("obsolete"); expect(ended.received_at_ms).toBe(received.received_at_ms);
  expect(f.ack().status).toBe("obsolete");
});

test("user routing is respected by the shared sender while the runner is stopped", () => {
  const f = fixture(), messageId = "msg_question";
  retireNotification(f.dir, f.matter.id, "unrelated fixture matter ended");
  mkdirSync(resolve(f.dir, "inbox")); mkdirSync(resolve(f.dir, "questions"));
  const source = { id: messageId, run_id: f.input.run, type: "question", task_id: "task", dispatch_id: "dispatch", received_at: new Date(0).toISOString(), raw: {} };
  writeFileSync(resolve(f.dir, "inbox", `${createHash("sha256").update(messageId).digest("hex")}.json`), JSON.stringify(source));
  const record = ensureNotification(f.dir, { ...f.input, key: `inbox:${messageId}`, kind: "inbox", source: { message_id: messageId } });
  writeFileSync(resolve(f.dir, "questions", `${messageId}.json`), JSON.stringify({ id: messageId, run_id: f.input.run, task_id: "task", dispatch_id: "dispatch", route: "user", status: "awaiting_user" }));
  expect(notificationPending(f.dir, record.id, record.instance_id)).toBe(false);
  const result = notifyNotification(f.dir, record.id, { send: f.send, now: 0 });
  expect(result.status).toBe("obsolete"); expect(f.sent).toHaveLength(0);
});

test("explicit feedback waits for a transient notification lock without inventing receipt", () => {
  const f = fixture();
  const { acquireDirLock } = require("../scripts/workflow-run-lock");
  const release = acquireDirLock(resolve(f.dir, "notifications", `${f.matter.id}.json.lock`));
  expect(release).toBeFunction();
  const originalSleep = Bun.sleepSync;
  let contended = false;
  // Controlled competing-owner release: the initial lock is definitely held. Advancing the
  // retry wait releases it, so this verifies actual contention rather than a lucky rerun.
  Bun.sleepSync = (() => { contended = true; expect(listNotifications(f.dir)[0].status).toBe("pending"); release!(); }) as typeof Bun.sleepSync;
  try {
    const receipt = f.ack();
    expect(contended).toBe(true); expect(receipt.status).toBe("received");
    notifyNotification(f.dir, f.matter.id, { send: f.send, now: 1e9 });
    expect(f.sent).toHaveLength(0);
  } finally { Bun.sleepSync = originalSleep; release!(); }
});

test("inbox notification ack cannot bypass the original source claim", () => {
  const f = fixture(), source = "msg_claim_required";
  mkdirSync(resolve(f.dir, "inbox"));
  writeFileSync(resolve(f.dir, "inbox", `${createHash("sha256").update(source).digest("hex")}.json`), JSON.stringify({ id: source, run_id: f.input.run, type: "status", raw: {}, received_at: new Date().toISOString() }));
  const notice = ensureNotification(f.dir, { ...f.input, kind: "inbox", key: `inbox:${source}`, source: { message_id: source } });
  const ack = () => acknowledgeNotification(f.dir, { run: f.input.run, id: notice.id, instance_id: notice.instance_id, coordinator: f.input.coordinator });
  expect(ack).toThrow("claiming the source"); expect(listNotifications(f.dir).find(x => x.id === notice.id)?.status).toBe("pending");
  const { claimInboxEntry } = require("../scripts/workflow-inbox"); claimInboxEntry(f.dir, source);
  expect(ack().status).toBe("received");
});

function questionFixture() {
  const dir = mkdtempSync(resolve(tmpdir(), "notification-question-")), id = "msg_routed";
  const run = "run_fixture", coordinator = "term_fixture";
  writeFileSync(resolve(dir, "runner.json"), JSON.stringify({ orca_run: run, coordinator, worktree: dir, resident: false }));
  writeFileSync(resolve(dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_fixture", stage: "spec", artifacts: {} }));
  persistMessage(dir, run, { id, run_id: run, type: "question", from_handle: "dispatch:ctx_fixture",
    payload: { taskId: "task_fixture", dispatchId: "ctx_fixture" }, body: "Choose A?" });
  mkdirSync(resolve(dir, "questions"));
  const questionPath = resolve(dir, "questions", `${id}.json`);
  writeFileSync(questionPath, JSON.stringify({ id, run_id: run, task_id: "task_fixture", dispatch_id: "ctx_fixture",
    stage: "spec", from: "dispatch:ctx_fixture", text: "Choose A?", options: ["A"], status: "needs_routing", created_at: new Date().toISOString() }));
  const notice = ensureNotification(dir, { run, key: `inbox:${id}`, kind: "inbox", coordinator, body: "question", source: { message_id: id } });
  const fake = resolve(dir, "deny-external-orca");
  writeFileSync(fake, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const call = (script: string, command: string, args: string[] = []) => Bun.spawnSync([process.execPath,
    resolve(import.meta.dir, "../scripts", script), command, "--run-dir", dir, ...args],
    { env: { ...process.env, ORCA_ADE_BIN: fake }, timeout: 10000 });
  const ack = (extra = {}) => acknowledgeNotification(dir, { run, id: notice.id, instance_id: notice.instance_id, coordinator, ...extra });
  const stored = () => listNotifications(dir)[0];
  return { dir, id, run, coordinator, notice, questionPath, call, ack, stored };
}

test.each(["claim", "runner"])("real user routing then %s preserves obsolete without crashing or inventing receipt", (entry) => {
  const f = questionFixture();
  const routed = f.call("workflow-questions.ts", "user", ["--id", f.id]);
  expect(routed.exitCode, routed.stderr.toString()).toBe(0);
  if (entry === "runner") {
    // A public claim writes this source fact before notification acknowledgement.
    // Isolate the runner branch so the broken public claim cannot mask its failure.
    claimInboxEntry(f.dir, f.id);
    writeFileSync(resolve(f.dir, "workflow-state.json"), JSON.stringify({ run_id: "controller_fixture", stage: "cancelled", artifacts: {} }));
  }
  const result = entry === "claim" ? f.call("workflow-coordinator.ts", "claim", ["--id", f.id]) : f.call("workflow-runner.ts", "resume");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(listInbox(f.dir)[0].claimed_at).toBeDefined();
  expect(JSON.parse(readFileSync(f.questionPath, "utf8")).status).toBe("awaiting_user");
  expect(f.stored()).toMatchObject({ status: "obsolete", escalation: "cancelled_obsolete" });
  expect(f.stored().received_at_ms).toBeUndefined(); expect(f.stored().received_by).toBeUndefined();
  expect(f.stored().next_attempt_ms).toBeUndefined();
  expect(f.ack().status).toBe("obsolete"); // repeated confirmation remains a no-op
  let sends = 0, alerts = 0;
  notifyNotification(f.dir, f.notice.id, { now: 1e12, send: () => { sends++; }, mailAvailable: true, onAlert: () => { alerts++; } });
  expect(sends).toBe(0); expect(alerts).toBe(0);
});

test("source-obsolete inbox still validates identities and runner settlement is not receipt", () => {
  const f = questionFixture(); settleByRunner(f.dir, f.id, "handled");
  for (const extra of [{ run: "other" }, { instance_id: "other" }, { coordinator: "other" }]) {
    expect(() => f.ack(extra)).toThrow("bound coordinator differs");
    expect(f.stored().status).toBe("pending");
  }
  expect(f.ack().status).toBe("obsolete");
  expect(f.stored().received_at_ms).toBeUndefined(); expect(f.stored().received_by).toBeUndefined();
  const before = f.stored();
  expect(f.ack()).toEqual(before);
  for (const extra of [{ run: "other" }, { instance_id: "other" }, { coordinator: "other" }]) expect(() => f.ack(extra)).toThrow();
  expect(f.stored()).toEqual(before);
});

test.each(["answered", "replying"])("source retirement survives the real answer bridge reaching %s", (status) => {
  const f = questionFixture();
  expect(f.call("workflow-questions.ts", "user", ["--id", f.id]).exitCode).toBe(0);
  expect(notifyNotification(f.dir, f.notice.id, { send: () => { throw new Error("retired source must not send"); } }).status).toBe("obsolete");
  const receipt = resolve(f.dir, "dispatch.json");
  writeFileSync(receipt, JSON.stringify({ task: "task_fixture", dispatch: "ctx_fixture" }));
  writeFileSync(resolve(f.dir, "runner-pending.json"), JSON.stringify({ task: "task_fixture", dispatch_receipt: receipt, accepted: false }));
  if (status === "answered") writeFileSync(resolve(f.dir, "deny-external-orca"), '#!/bin/sh\nif [ "$1 $2" = "orchestration reply" ]; then echo \'{"ok":true,"result":{"message":{"id":"msg_answer"}}}\'; else exit 99; fi\n', { mode: 0o700 });
  const answered = f.call("workflow-questions.ts", "answer", ["--id", f.id, "--text", "A", "--channel", "conversation"]);
  expect(answered.exitCode).toBe(status === "answered" ? 0 : 1);
  expect(JSON.parse(readFileSync(f.questionPath, "utf8")).status).toBe(status);
  expect(f.call("workflow-coordinator.ts", "claim", ["--id", f.id]).exitCode).toBe(0);
  const before = f.stored();
  expect(() => f.ack({ coordinator: "other" })).toThrow();
  expect(f.ack()).toEqual(before);
  expect(before.status).toBe("obsolete"); expect(before.received_at_ms).toBeUndefined(); expect(before.received_by).toBeUndefined();
});

test("ordinary obsolete explicit acknowledgement keeps its original receipt requirements", () => {
  const f = fixture(); retireNotification(f.dir, f.matter.id, "ended without receipt");
  expect(() => f.ack()).toThrow("notification is obsolete");
  expect(listNotifications(f.dir)[0].received_at_ms).toBeUndefined();
  const inbox = questionFixture(); retireNotification(inbox.dir, inbox.notice.id, "ordinary retirement");
  expect(() => inbox.ack()).toThrow("claiming the source");
  expect(inbox.stored().received_at_ms).toBeUndefined();
});
test("fallback queueing releases the record lock and preserves concurrent explicit receipt", () => {
  const f = fixture(); notifyNotification(f.dir, f.matter.id, { send: f.send, now: 0, mailAvailable: true });
  notifyNotification(f.dir, f.matter.id, { send: f.send, now: 300000, mailAvailable: true, onAlert: () => { expect(f.ack().status).toBe("received"); } });
  const final = listNotifications(f.dir)[0]; expect(final.status).toBe("received"); expect(final.escalation).toBe("cancelled_received");
});
test.each(["complete", "cancelled"])("ended Run %s retires gate-local sources while preserving completion and reports", (stage) => {
  const f = fixture();
  for (const kind of ["wait", "continuation", "worker_escalation", "runner_stop", "merge_completed", "inbox"]) ensureNotification(f.dir, { ...f.input, key: kind, kind, source: { stage: "implement", reason: "approval" } });
  retireInactiveRunNotifications(f.dir, f.input.run, stage);
  const pending = listNotifications(f.dir).filter(x => x.status === "pending").map(x => x.kind);
  expect(pending.sort()).toEqual(["inbox", "merge_completed", "test"]);
});

test("a known accepted request without a turn cannot trap the same matter in observation forever", () => {
  const f = fixture(); let fresh = 0, turns = 0;
  const sends: Array<{ text: string; requestId?: string; now: number }> = [];
  let now = 0;
  const send = (text: string, requestId?: string) => {
    sends.push({ text, requestId, now });
    if (requestId) return { requestId, stages: ["input_accepted"] }; // retry observes; it never submits input
    fresh++;
    if (fresh === 1) return { requestId: "accepted-no-turn", stages: ["input_accepted"] };
    turns++; return { requestId: `fresh-${fresh}`, stages: ["input_accepted", "turn_started"] };
  };
  for (now of [0, 300000, 900000, 2100000, 3900000]) notifyNotification(f.dir, f.matter.id, { send, now });
  expect(turns).toBeGreaterThan(0); expect(fresh).toBeGreaterThan(1);
  const pending = listNotifications(f.dir)[0];
  expect(pending.id).toBe(f.matter.id); expect(pending.instance_id).toBe(f.matter.instance_id); expect(pending.status).toBe("pending");
  expect(pending.attempts.some(x => x.request_id === "accepted-no-turn" && x.state === "accepted")).toBe(true);
  expect(sends.every(x => x.text.startsWith("[workflow notification]") && !x.text.includes(f.input.body))).toBe(true);
  expect(sends.every((x, i) => i === 0 || x.now - sends[i - 1].now >= 300000)).toBe(true);
  f.ack(); const count = sends.length;
  notifyNotification(f.dir, f.matter.id, { send, now: 5700000 });
  expect(sends).toHaveLength(count);
});

test("chat wake request is durable before sending and retained after an unknown outcome", () => {
  const f = fixture(), coordinator = "orca_session_id:chat-one";
  writeFileSync(resolve(f.dir, "runner.json"), JSON.stringify({ orca_run: f.input.run, coordinator }));
  const calls: string[] = [];
  const send = (_text: string, requestId?: string) => {
    const saved = JSON.parse(readFileSync(resolve(f.dir, "notifications", "wake-state.json"), "utf8"));
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(saved.request_id).toBe(requestId);
    calls.push(requestId!);
    throw new Error("unknown delivery");
  };
  notifyNotification(f.dir, f.matter.id, { send, now: 0, retryMs: 10 });
  notifyNotification(f.dir, f.matter.id, { send, now: 10, retryMs: 10 });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toBe(calls[0]);
  expect(listNotifications(f.dir)[0].status).toBe("pending");
});
