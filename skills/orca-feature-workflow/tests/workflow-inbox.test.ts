import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimInboxEntry, inboxToTell, listInbox, receiveRunMessages, resolveInboxEntry } from "../scripts/workflow-inbox";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workflow-inbox-"));
  const calls = join(dir, "calls.txt");
  const fake = join(dir, "orca");
  writeFileSync(join(dir, "runner.json"), JSON.stringify({ orca_run: "run_test", coordinator: "term_coordinator" }));
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$*" in
  *--ack*) echo '{"ok":true,"result":{"messages":[]}}' ;;
  *) echo '{"ok":true,"result":{"deliveryId":"batch_1","messages":[{"id":"msg_progress","run_id":"run_test","type":"progress","from_handle":"dispatch:ctx_1","body":"still testing","payload":"{\\"taskId\\":\\"task_1\\",\\"dispatchId\\":\\"ctx_1\\"}"},{"id":"msg_error","run_id":"run_test","type":"error","body":"blocked"},{"id":"msg_question","run_id":"run_test","type":"question","body":"Which option?"},{"id":"msg_done","run_id":"run_test","type":"worker_done","body":"Supplemental report"}]}}' ;;
esac
`);
  chmodSync(fake, 0o755);
  return { dir, fake, calls };
}

test("user-routed questions stop inbox reminders without hiding unrelated new messages", () => {
  const f = fixture();
  receiveRunMessages(f.dir, f.fake);
  mkdirSync(join(f.dir, "questions"));
  const question = join(f.dir, "questions", "msg_question.json");
  const pending = () => inboxToTell(f.dir).map(entry => entry.id).sort();
  writeFileSync(question, JSON.stringify({ id: "msg_question", run_id: "run_test", status: "awaiting_user", route: "user" }));
  expect(pending()).toEqual(["msg_error", "msg_progress"]);
  expect(listInbox(f.dir, "received").some(entry => entry.id === "msg_question")).toBe(true);
  for (const status of ["answered", "answered_late", "orphaned"]) {
    writeFileSync(question, JSON.stringify({ id: "msg_question", run_id: "run_test", status, route: "user" }));
    expect(pending()).toEqual(["msg_error", "msg_progress"]);
  }
  // Merely waiting on the coordinator or on reply delivery is still actionable.
  for (const status of ["needs_routing", "researching", "replying"]) {
    writeFileSync(question, JSON.stringify({ id: "msg_question", run_id: "run_test", status, route: "user" }));
    expect(pending()).toEqual(["msg_error", "msg_progress", "msg_question"]);
  }
  writeFileSync(question, JSON.stringify({ id: "msg_question", run_id: "other_run", status: "awaiting_user", route: "user" }));
  expect(pending()).toContain("msg_question");
});

test("mixed Orca batch is persisted before acknowledgement and replay keeps coordinator status", () => {
  const f = fixture();
  const first = receiveRunMessages(f.dir, f.fake);
  expect(first.map(message => message.id)).toEqual(["msg_progress", "msg_error", "msg_question", "msg_done"]);
  expect(first.every(message => message.received_at && !message.claimed_at && !message.resolved_at)).toBe(true);
  expect(first[0]).toMatchObject({ run_id: "run_test", task_id: "task_1", dispatch_id: "ctx_1", raw: { body: "still testing" } });
  expect(listInbox(f.dir).map(message => message.id).sort()).toEqual(first.map(message => message.id).sort());
  const entries = listInbox(f.dir);
  expect(entries.find(message => message.id === "msg_done")?.resolved_at).toBeUndefined();
  expect(readFileSync(f.calls, "utf8")).toContain("--ack batch_1 --peek");
  expect(() => resolveInboxEntry(f.dir, "msg_progress", "decision_1")).toThrow("has not been claimed");
  expect(claimInboxEntry(f.dir, "msg_progress").claimed_at).toBeTruthy();
  expect(resolveInboxEntry(f.dir, "msg_progress", "decision_1")).toMatchObject({ resolution_id: "decision_1" });
  expect(listInbox(f.dir, "received").map(message => message.id).sort()).toEqual(["msg_done", "msg_error", "msg_question"]);
  expect(listInbox(f.dir, "resolved").map(message => message.id)).toEqual(["msg_progress"]);
  const afterDecision = listInbox(f.dir);
  const second = receiveRunMessages(f.dir, f.fake);
  expect(second.map(message => message.id)).toEqual(first.map(message => message.id));
  expect(listInbox(f.dir)).toEqual(afterDecision);
});

test("failed durable write leaves the Orca batch unacknowledged", () => {
  const f = fixture();
  writeFileSync(join(f.dir, "inbox"), "occupied");
  expect(() => receiveRunMessages(f.dir, f.fake)).toThrow();
  expect(readFileSync(f.calls, "utf8")).not.toContain("--ack");
  expect(existsSync(join(f.dir, "inbox"))).toBe(true);
});

test("one malformed Orca message is preserved for inspection and does not block its valid sibling", () => {
  const f = fixture();
  writeFileSync(f.fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${f.calls}'\ncase "$*" in
  *--ack*) echo '{"ok":true,"result":{"messages":[]}}' ;;
  *) echo '{"ok":true,"result":{"deliveryId":"batch_bad","messages":[{"body":"missing ID"},{"id":"msg_good","run_id":"run_test","type":"progress","body":"working"}]}}' ;;
esac\n`);
  const entries = receiveRunMessages(f.dir, f.fake);
  expect(entries.map(entry => entry.type)).toEqual(["error", "progress"]);
  expect(listInbox(f.dir).map(entry => entry.id)).toEqual(entries.map(entry => entry.id));
  expect(readFileSync(f.calls, "utf8")).toContain("--ack batch_bad --peek");
  const badPath = join(f.dir, "inbox", `${createHash("sha256").update("msg_good").digest("hex")}.json`);
  writeFileSync(badPath, "not JSON");
  expect(listInbox(f.dir).map(entry => entry.type)).toEqual(["error"]);
});

test("a message for another Run is not acknowledged as a malformed sibling", () => {
  const f = fixture();
  writeFileSync(f.fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${f.calls}'\ncase "$*" in
  *--ack*) echo '{"ok":true,"result":{"messages":[]}}' ;;
  *) echo '{"ok":true,"result":{"deliveryId":"batch_wrong_run","messages":[{"id":"msg_good","run_id":"run_test","type":"progress"},{"id":"msg_other","run_id":"another_run","type":"progress"}]}}' ;;
esac\n`);
  expect(() => receiveRunMessages(f.dir, f.fake)).toThrow("belongs to another Run");
  expect(readFileSync(f.calls, "utf8")).not.toContain("--ack batch_wrong_run");
});

test("a malformed message that names another Run also remains unacknowledged", () => {
  const f = fixture();
  writeFileSync(f.fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${f.calls}'\necho '{"ok":true,"result":{"deliveryId":"batch_other_incomplete","messages":[{"run_id":"another_run","body":"missing ID"}]}}'\n`);
  expect(() => receiveRunMessages(f.dir, f.fake)).toThrow("belongs to another Run");
  expect(readFileSync(f.calls, "utf8")).not.toContain("--ack batch_other_incomplete");
});

// Catch the CLI's real failure shape: nonzero status, JSON on stdout, empty stderr.
test("transient JSON check failure recovers before persisting and acknowledging the batch", () => {
  const f = fixture(), original = readFileSync(f.fake, "utf8");
  writeFileSync(f.fake, original.replace('case "$*" in', `if [ ! -e '${f.dir}/failed' ]; then
  touch '${f.dir}/failed'
  echo '{"id":"req_transport","ok":false,"error":{"code":"runtime_unavailable","message":"temporarily disconnected"}}'
  exit 1
fi
case "$*" in`));
  expect(receiveRunMessages(f.dir, f.fake)).toHaveLength(4);
  expect(listInbox(f.dir)).toHaveLength(4);
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(3);
});

test("permanent JSON check failures preserve diagnostics and never retry or acknowledge", () => {
  for (const code of ["consumer_fenced", "permission_denied", "unknown_failure"]) {
    const f = fixture();
    writeFileSync(f.fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${f.calls}'
echo '{"id":"req_denied","ok":false,"error":{"code":"${code}","message":"refused","data":{"requestId":"request_detail"}}}'
exit 1
`);
    let failure: any;
    try { receiveRunMessages(f.dir, f.fake); } catch (error) { failure = error; }
    expect(failure?.message).toContain(code);
    expect(failure?.message).toContain("req_denied");
    expect(failure?.message).toContain("request_detail");
    expect(failure?.message).toContain('"exit_code":1');
    expect(failure?.orca_unavailable).toBe(false);
    expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(1);
    expect(listInbox(f.dir)).toEqual([]);
  }
});

test("failed ack is not retried blindly and redelivery preserves the claimed message", () => {
  const f = fixture(), original = readFileSync(f.fake, "utf8");
  writeFileSync(f.fake, original.replace('*--ack*) echo', `*--ack*) echo '{"ok":false,"error":{"code":"runtime_unavailable","message":"ack receipt lost"}}'; exit 1; echo`));
  let failure: any;
  try { receiveRunMessages(f.dir, f.fake); } catch (error) { failure = error; }
  expect(failure?.message).toContain("runtime_unavailable");
  expect(failure?.orca_unavailable).toBe(true);
  expect(listInbox(f.dir)).toHaveLength(4);
  const claimed = claimInboxEntry(f.dir, "msg_question");
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(2);
  writeFileSync(f.fake, original);
  receiveRunMessages(f.dir, f.fake);
  expect(listInbox(f.dir)).toHaveLength(4);
  expect(listInbox(f.dir).find(x => x.id === claimed.id)).toEqual(claimed);
});

test("persistent transient reads exhaust the short budget and retain a recoverable diagnostic", () => {
  const f = fixture();
  writeFileSync(f.fake, `#!/bin/sh
printf '%s\\n' "$*" >> '${f.calls}'
echo '{"id":"req_down","ok":false,"error":{"code":"request_timeout","message":"request timed out"}}'
echo 'transport context' >&2
exit 7
`);
  const prior = process.env.ORCA_WORKFLOW_RETRY_WAITS_MS; process.env.ORCA_WORKFLOW_RETRY_WAITS_MS = "0,0";
  try {
    let failure: any;
    try { receiveRunMessages(f.dir, f.fake); } catch (error) { failure = error; }
    expect(failure?.orca_unavailable).toBe(true);
    expect(failure?.orca_diagnostic).toMatchObject({ request_id: "req_down", code: "request_timeout", exit_code: 7, signal: null, timeout_ms: 30000, attempt: 3 });
    expect(failure?.message).toContain("transport context");
    expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(3);
    expect(listInbox(f.dir)).toEqual([]);
  } finally { if (prior === undefined) delete process.env.ORCA_WORKFLOW_RETRY_WAITS_MS; else process.env.ORCA_WORKFLOW_RETRY_WAITS_MS = prior; }
});

test("missing executable and signalled checks are diagnosed without transport retries", () => {
  const f = fixture();
  let missing: any;
  try { receiveRunMessages(f.dir, join(f.dir, "missing-orca")); } catch (error) { missing = error; }
  expect(missing?.orca_diagnostic).toMatchObject({ process_code: "ENOENT", attempt: 1 });
  expect(missing?.orca_unavailable).toBe(false);
  writeFileSync(f.fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${f.calls}'\nkill -TERM $$\n`);
  let signalled: any;
  try { receiveRunMessages(f.dir, f.fake); } catch (error) { signalled = error; }
  expect(signalled?.orca_diagnostic).toMatchObject({ signal: "SIGTERM", attempt: 1 });
  expect(signalled?.orca_unavailable).toBe(false);
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(1);
});


test("a stderr-only connection reset is retried without discarding the next batch", () => {
  const f = fixture(), original = readFileSync(f.fake, "utf8");
  writeFileSync(f.fake, original.replace('case "$*" in', `if [ ! -e '${f.dir}/failed' ]; then
  touch '${f.dir}/failed'
  echo 'connect ECONNRESET: transport reset' >&2; exit 1
fi
case "$*" in`));
  expect(receiveRunMessages(f.dir, f.fake)).toHaveLength(4);
  expect(listInbox(f.dir)).toHaveLength(4);
  expect(readFileSync(f.calls, "utf8").trim().split("\n")).toHaveLength(3);
});
