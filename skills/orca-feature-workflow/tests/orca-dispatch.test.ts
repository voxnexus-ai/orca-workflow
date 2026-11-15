import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("dispatch launches a fresh reviewer terminal with the requested Codex model", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-dispatch-model-"));
  const script = resolve(import.meta.dir, "../scripts/orca-dispatch.ts");
  const fake = join(dir, "fake-orca"), calls = join(dir, "calls"), spec = join(dir, "spec.txt");
  writeFileSync(spec, "Read-only review");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$1 $2" in\n  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_review","ptyId":"pty","incarnationId":"launch1"}}}' ;;\n  'terminal show') if [ \"$4\" = term_claude ]; then worker_agent=claude; else worker_agent=codex; fi; echo \"{\\\"ok\\\":true,\\\"result\\\":{\\\"terminal\\\":{\\\"handle\\\":\\\"$4\\\",\\\"ptyId\\\":\\\"pty\\\",\\\"incarnationId\\\":\\\"launch1\\\",\\\"connected\\\":true,\\\"writable\\\":true,\\\"worktreePath\\\":\\\"/tmp/worktree\\\",\\\"agentIdentity\\\":\\\"$worker_agent\\\"}}}\" ;;\n  'terminal rename') echo '{"ok":true,"result":{}}' ;;\n  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;\n  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["Ask Codex to do anything"]}}}' ;;\n  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_review"}}}' ;;\n  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_review"},"preamble":"Please review"}}' ;;\n  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["turn_started"],"requestId":"req_1"}}}}' ;;\n  *) exit 99 ;;\nesac\n`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, script, "--run", "run_test", "--from", "term_coordinator", "--worktree", "path:/tmp/worktree", "--spec-file", spec, "--agent", "codex", "--model", "gpt-6-astra", "--unattended", "--container-sandbox-fallback"], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: dir } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const commands = readFileSync(calls, "utf8");
  expect(commands).toContain("terminal create --worktree path:/tmp/worktree --title Orca workflow worker --command exec codex --model gpt-6-astra -c check_for_update_on_startup=false --ask-for-approval never --sandbox danger-full-access");
  expect(JSON.parse(result.stdout.toString()).turn_started).toBe(true);
});

test("a reserved receipt is never overwritten or redispatched", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-dispatch-existing-"));
  const receipt = join(dir, "receipt.json"), spec = join(dir, "spec.txt"), marker = join(dir, "orca-called");
  writeFileSync(receipt, '{"task":"existing"}\n');
  writeFileSync(spec, "Do work\n");
  const fake = join(dir, "fake-orca");
  writeFileSync(fake, `#!/bin/sh\ntouch '${marker}'\nexit 99\n`); chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/orca-dispatch.ts"), "--run", "run_test", "--from", "term_coordinator", "--worktree", "path:/tmp/repo", "--spec-file", spec, "--agent", "codex", "--receipt-file", receipt], { env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("dispatch receipt already exists");
  expect(readFileSync(receipt, "utf8")).toBe('{"task":"existing"}\n');
  expect(existsSync(marker)).toBe(false);
});

test("dispatch launches a Claude worker that skips permission prompts and waits for its input box", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-dispatch-claude-"));
  const script = resolve(import.meta.dir, "../scripts/orca-dispatch.ts");
  const fake = join(dir, "fake-orca"), calls = join(dir, "calls"), spec = join(dir, "spec.txt");
  writeFileSync(spec, "Write the Spec");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$1 $2" in\n  'terminal create') echo '{"ok":true,"result":{"terminal":{"handle":"term_claude","ptyId":"pty","incarnationId":"launch1"}}}' ;;\n  'terminal show') if [ \"$4\" = term_claude ]; then worker_agent=claude; else worker_agent=codex; fi; echo \"{\\\"ok\\\":true,\\\"result\\\":{\\\"terminal\\\":{\\\"handle\\\":\\\"$4\\\",\\\"ptyId\\\":\\\"pty\\\",\\\"incarnationId\\\":\\\"launch1\\\",\\\"connected\\\":true,\\\"writable\\\":true,\\\"worktreePath\\\":\\\"/tmp/worktree\\\",\\\"agentIdentity\\\":\\\"$worker_agent\\\"}}}\" ;;\n  'terminal rename') echo '{"ok":true,"result":{}}' ;;\n  'terminal wait') echo '{"ok":true,"result":{"wait":{"satisfied":true,"status":"running"}}}' ;;\n  'terminal read') echo '{"ok":true,"result":{"terminal":{"tail":["❯ ","  ⏵⏵ bypass permissions on (shift+tab to cycle)"]}}}' ;;\n  'orchestration task-create') echo '{"ok":true,"result":{"task":{"id":"task_1"}}}' ;;\n  'orchestration dispatch') echo '{"ok":true,"result":{"dispatch":{"id":"ctx_1"},"preamble":"preamble"}}' ;;\n  'terminal send') echo '{"ok":true,"result":{"send":{"prompt":{"stages":["input_accepted","turn_started"],"requestId":"req_1"}}}}' ;;\n  *) exit 99 ;;\nesac\n`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, script, "--run", "run_test", "--from", "term_coordinator", "--worktree", "path:/tmp/worktree", "--spec-file", spec,
    "--agent", "claude", "--model", "opus", "--unattended", "--container-sandbox-fallback"], { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_RECEIPT_DIR: dir } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(calls, "utf8")).toContain("terminal create --worktree path:/tmp/worktree --title Orca workflow worker --command exec claude --model opus --permission-mode bypassPermissions --name 'Orca workflow worker'");
  // The terminal is named after the worker; a name set by rename stays over the title the agent sets itself.
  expect(readFileSync(calls, "utf8")).toContain("terminal rename --terminal term_claude --title Orca workflow worker");
  expect(JSON.parse(result.stdout.toString()).turn_started).toBe(true);
});

function readinessDispatch(mode: string, retained = false, prior?: { run?: string; worktree?: string; incarnation?: string; launchPath?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "orca-dispatch-readiness-"));
  const fake = join(dir, "fake-orca"), calls = join(dir, "calls.jsonl"), spec = join(dir, "spec.txt"), receipt = join(dir, "receipt.json");
  writeFileSync(spec, "Never type this task into a shell");
  const previous = join(dir, "author.json");
  if (prior) writeFileSync(previous, JSON.stringify({ run: prior.run ?? "run_test", worktree: prior.worktree ?? "path:/tmp/worktree",
    terminal: "term_worker", task: "task_original", turn_started: true,
    worker_launch: { kind: "exec", agent: "codex", terminal: "term_worker", worktree_path: prior.launchPath ?? "/tmp/worktree",
      process_incarnation: prior.incarnation ?? "pty:launch1", ready: { satisfied: true, status: "running" } } }));
  writeFileSync(fake, `#!/usr/bin/env python3
import json, sys, shlex
args = sys.argv[1:]
with open(${JSON.stringify(calls)}, "a") as f: f.write(json.dumps(args) + "\\n")
action = " ".join(args[:2])
with open(${JSON.stringify(calls)}) as f: waits = sum(json.loads(line)[:2] == ["terminal", "wait"] for line in f)
result = {}
if action == "terminal create": result = {"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":"launch1"}}
elif action == "terminal wait":
    if ${JSON.stringify(mode)} == "exited":
        print(json.dumps({"ok":False,"error":{"code":"terminal_closed","message":"agent exited during bootstrap"}})); sys.exit(1)
    result = {"wait":{"handle":"term_worker","condition":"tui-idle","satisfied":${mode === "create_unknown" || mode === "ready" || mode === "exited_ready" || mode === "instance_replaced" || mode === "bootstrap_replaced" || mode === "identity_delayed" || mode === "identity_missing" ? "True" : mode === "retry" ? "waits > 1" : mode === "truthy" ? '"true"' : "False"},"status":${JSON.stringify(mode === "exited_ready" ? "exited" : "running")}}}
    if ${JSON.stringify(mode)} == "needs_initial":
        with open(${JSON.stringify(calls)}) as f: prior = [json.loads(line) for line in f]
        create = next(a for a in prior if a[:2] == ["terminal", "create"])
        argv = shlex.split(create[create.index("--command") + 1])
        result["wait"]["satisfied"] = len(argv) > 2 and argv[-2] == "--" and bool(argv[-1])
elif action == "terminal show":
    with open(${JSON.stringify(calls)}) as f: shows = sum(json.loads(line)[:2] == ["terminal", "show"] for line in f)
    result = {"terminal":{"handle":"term_worker","ptyId":"pty","incarnationId":("launch2" if ${JSON.stringify(mode)} == "bootstrap_replaced" or ${JSON.stringify(mode)} == "instance_replaced" and shows > 1 else "launch1"),"connected":True,"writable":True,"worktreePath":"/tmp/worktree","agentIdentity":(None if ${JSON.stringify(mode)} in ["identity_delayed", "identity_missing"] and (shows == 1 or ${JSON.stringify(mode)} == "identity_missing") else "codex")}}
elif action == "terminal rename": pass
elif action == "orchestration task-create":
    if ${JSON.stringify(mode)} == "create_unknown":
        print(json.dumps({"ok":False,"error":{"code":"response_lost"}})); sys.exit(1)
    result = {"task":{"id":"task_worker"}}
elif action == "orchestration dispatch": result = {"dispatch":{"id":"ctx_worker"},"preamble":"Never type this task into a shell"}
elif action == "terminal send": result = {"send":{"prompt":{"stages":["turn_started"],"requestId":"request_worker"}}}
else:
    print(json.dumps({"ok":False,"error":{"code":"unsupported"}})); sys.exit(1)
print(json.dumps({"ok":True,"result":result}))
`);
  chmodSync(fake, 0o755);
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../scripts/orca-dispatch.ts"), "--run", "run_test", "--from", "term_coordinator", "--worktree", "path:/tmp/worktree", "--spec-file", spec, "--receipt-file", receipt,
    ...(retained ? ["--terminal", "term_worker"] : ["--agent", "codex"]), ...(prior ? ["--author-receipt", previous] : [])],
    { env: { ...process.env, ORCA_ADE_BIN: fake, ORCA_DISPATCH_STARTUP_SECONDS: "0" } });
  return { result, receipt: JSON.parse(readFileSync(receipt, "utf8")), calls: (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []) as string[][] };
}

test("bootstrap exit never receives a task or shell input", () => {
  const {result, receipt, calls} = readinessDispatch("exited");
  expect(result.exitCode).toBe(1);
  expect(receipt.model).toBeNull(); // New receipts distinguish an explicit default model from an old unknown model.
  expect(receipt.task).toBeUndefined();
  expect(receipt.turn_started).not.toBe(true);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
  expect(calls.filter(args => args[0] === "orchestration")).toHaveLength(0);
});

test("an idle wait without satisfied true never receives task text", () => {
  const {result, receipt, calls} = readinessDispatch("timeout");
  expect(result.exitCode).toBe(1);
  expect(receipt.task).toBeUndefined();
  expect(receipt.failure_kind).toBe("bootstrap_readiness");
  expect(receipt.task_creation_attempted).toBe(false);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
});

test("a retained author that is no longer ready receives no new task", () => {
  const {result, receipt, calls} = readinessDispatch("exited", true);
  expect(result.exitCode).toBe(1);
  expect(receipt.task).toBeUndefined();
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
});


test("fresh agent replaces its shell and readiness precedes task creation", () => {
  const {result, calls} = readinessDispatch("ready");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const create = calls.find(args => args[0] === "terminal" && args[1] === "create")!;
  expect(create[create.indexOf("--command") + 1]).toStartWith("exec codex ");
  const waitAt = calls.findIndex(args => args[0] === "terminal" && args[1] === "wait");
  const taskAt = calls.findIndex(args => args[0] === "orchestration" && args[1] === "task-create");
  expect(waitAt).toBeGreaterThan(-1);
  expect(taskAt).toBeGreaterThan(waitAt);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send" && !args.includes("/rename Orca workflow worker"))).toHaveLength(1);
});

test("a second confirmed readiness wait creates only one task", () => {
  const {result, calls} = readinessDispatch("retry");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "wait")).toHaveLength(3);
  expect(calls.filter(args => args[0] === "orchestration" && args[1] === "task-create")).toHaveLength(1);
});

test("a ready new terminal waits for its exact agent identity before creating a Task", () => {
  const { result, receipt, calls } = readinessDispatch("identity_delayed");
  expect(result.exitCode).toBe(0);
  expect(receipt.task).toBe("task_worker");
  expect(calls.filter(call => call.slice(0, 2).join(" ") === "terminal show").length).toBeGreaterThan(1);
  expect(calls.filter(call => call.slice(0, 2).join(" ") === "orchestration task-create")).toHaveLength(1);
});

test("a new terminal without confirmed agent identity remains a recoverable pre-Task failure", () => {
  const { result, receipt, calls } = readinessDispatch("identity_missing");
  expect(result.exitCode).toBe(1);
  expect(receipt.failure_kind).toBe("bootstrap_readiness");
  expect(receipt.task_creation_attempted).toBe(false);
  expect(calls.some(call => call.slice(0, 2).join(" ") === "orchestration task-create")).toBe(false);
});

test("truthy readiness text is not a satisfied boolean", () => {
  const {result, calls} = readinessDispatch("truthy");
  expect(result.exitCode).toBe(1);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
});


test("an exited terminal marked satisfied by Orca receives no task", () => {
  const {result, receipt, calls} = readinessDispatch("exited_ready");
  expect(result.exitCode).toBe(1);
  expect(receipt.task).toBeUndefined();
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
});


test("a fresh agent receives a startup prompt before its first idle event", () => {
  const {result, receipt, calls} = readinessDispatch("needs_initial");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(receipt.turn_started).toBe(true);
  expect(calls.filter(args => args[0] === "orchestration" && args[1] === "task-create")).toHaveLength(1);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send" && !args.includes("/rename Orca workflow worker"))).toHaveLength(1);
});

test("an old ready author without an exec-launch receipt gets no task text", () => {
  const { result, receipt, calls } = readinessDispatch("ready", true);
  expect(result.exitCode).toBe(1);
  expect(receipt.error).toContain("author receipt");
  expect(receipt.task).toBeUndefined();
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
  expect(calls.filter(args => args[0] === "orchestration")).toHaveLength(0);
});

test("an author with its own exec receipt reuses the same instance without another startup", () => {
  const { result, receipt, calls } = readinessDispatch("ready", true, {});
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(receipt.task).toBe("task_worker");
  expect(receipt.worker_launch.process_incarnation).toBe("pty:launch1");
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "create")).toHaveLength(0);
  expect(calls.filter(args => args[0] === "orchestration" && args[1] === "task-create")).toHaveLength(1);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send" && !args.includes("/rename Orca workflow worker"))).toHaveLength(1);
});

for (const prior of [{ run: "other_run" }, { worktree: "path:/other-project" }, { incarnation: "pty:old_instance" }]) {
  test(`a retained launch receipt from ${JSON.stringify(prior)} cannot authorize new task input`, () => {
    const { result, receipt, calls } = readinessDispatch("ready", true, prior);
    expect(result.exitCode).toBe(1);
    expect(receipt.task).toBeUndefined();
    expect(calls.filter(args => args[0] === "orchestration")).toHaveLength(0);
    expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
  });
}

test("a retained process replaced after readiness receives no task", () => {
  const { result, receipt, calls } = readinessDispatch("instance_replaced", true, {});
  expect(result.exitCode).toBe(1);
  expect(receipt.error).toContain("instance changed");
  expect(receipt.task).toBeUndefined();
  expect(calls.filter(args => args[0] === "orchestration")).toHaveLength(0);
  expect(calls.filter(args => args[0] === "terminal" && args[1] === "send")).toHaveLength(0);
});


test("a fresh handle replaced during bootstrap is never certified as our exec instance", () => {
  const { result, receipt, calls } = readinessDispatch("bootstrap_replaced");
  expect(result.exitCode).toBe(1); expect(receipt.worker_launch).toBeUndefined();
  expect(receipt.error).toContain("instance changed during bootstrap");
  expect(calls.some(a => a[0] === "orchestration" || a[1] === "send")).toBe(false);
});


test("nested launch proof for another worktree never permits reuse", () => {
  const {result, receipt, calls} = readinessDispatch("ready", true, {launchPath:"/tmp/other-project"});
  expect(result.exitCode).toBe(1); expect(receipt.task).toBeUndefined();
  expect(calls).toHaveLength(0);
});


test("retained readiness failure preserves its exact verified instance before creating a Task",()=>{
  const {result,receipt,calls}=readinessDispatch("timeout",true,{});
  expect(result.exitCode).toBe(1);
  expect(receipt.task_creation_attempted).toBe(false);
  expect(receipt.bootstrap_instance).toBe("pty:launch1");
  expect(calls.filter(a=>a[1]==="task-create"||(a[1]==="send" && !a.includes("/rename Orca workflow worker")))).toHaveLength(0);
});

test("Task creation response loss is never classified as pre-Task readiness failure",()=>{
  const {result,receipt,calls}=readinessDispatch("create_unknown");
  expect(result.exitCode).toBe(1);
  expect(receipt.task_creation_attempted).toBe(true);
  expect(receipt.failure_kind).toBeUndefined();
  expect(calls.filter(a=>a[1]==="task-create")).toHaveLength(1);
  expect(calls.filter(a=>a[1]==="dispatch"||(a[1]==="send" && !a.includes("/rename Orca workflow worker")))).toHaveLength(0);
});
