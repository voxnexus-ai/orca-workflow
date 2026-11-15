#!/usr/bin/env bun
// Orca 1.4.212 fallback when worker-start cannot observe agent readiness.
// It uses Orca's own Task, Dispatch and exact generated preamble.
import { verifyCoordinatorRun, coordinatorOwnsTask } from "./workflow-coordinator-identity";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { checkWorkerSession, makeWorkerLaunch, readWorkerLaunch } from "./workflow-worker-session";

const value = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  if (at < 0 || !process.argv[at + 1]) throw new Error(`missing --${name}`);
  return process.argv[at + 1];
};
const orca = process.env.ORCA_ADE_BIN || resolve(import.meta.dir, "orca-cli.ts");
const run = value("run");
const from = value("from");
const worktree = value("worktree");
let spec = readFileSync(value("spec-file"), "utf8").trim();
const titleAt = process.argv.indexOf("--title");
const title = titleAt >= 0 ? value("title") : "Orca workflow worker";
const modelAt = process.argv.indexOf("--model");
const model = modelAt >= 0 ? value("model") : "";
// The model a new Claude terminal's own sub-agents run on (Claude Code reads it from the environment).
const subagentModel = process.argv.includes("--subagent-model") ? value("subagent-model") : "";
if (subagentModel && !/^[A-Za-z0-9._-]+$/.test(subagentModel)) throw new Error("invalid --subagent-model");
if (model && !/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("invalid model name");
const unattended = process.argv.includes("--unattended");
const containerSandboxFallback = process.argv.includes("--container-sandbox-fallback");
if (containerSandboxFallback && !unattended) throw new Error("container sandbox fallback requires --unattended");
let createdInstance: string | undefined;
let terminal = process.argv.includes("--terminal") ? value("terminal") : "";
const receiptDir = process.env.ORCA_DISPATCH_RECEIPT_DIR || join(homedir(), ".local", "state", "orca-feature-workflow", "dispatch-receipts");
mkdirSync(receiptDir, { recursive: true });
const receiptFile = process.argv.includes("--receipt-file") ? resolve(value("receipt-file")) : join(receiptDir, `${randomUUID()}.json`);
mkdirSync(dirname(receiptFile), { recursive: true });
if (existsSync(receiptFile)) throw new Error(`dispatch receipt already exists: ${receiptFile}; inspect it instead of redispatching`);
const progress: Record<string, unknown> = { run, from, worktree, terminal: terminal || null, model: model || null, state: "starting", task_creation_attempted: false };
function save(state: string) {
  progress.state = state;
  writeFileSync(receiptFile, JSON.stringify(progress, null, 2) + "\n", { mode: 0o600 });
}
save("starting");

function call(args: string[]) {
  const result = Bun.spawnSync([orca, ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
  let data: any;
  try { data = JSON.parse(result.stdout.toString()); }
  catch { throw new Error(`${args[0]} produced non-JSON output: ${result.stderr.toString().slice(0, 500)}`); }
  if (!data.ok || result.exitCode !== 0) throw new Error(`${args.slice(0, 2).join(" ")}: ${JSON.stringify(data.error ?? data.result)}`);
  return data.result;
}

function createAgent(agent: string) {
  const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
  const profiles: Record<string, string[]> = {
    codex: ["-c", "check_for_update_on_startup=false", ...(unattended ? ["--ask-for-approval", "never"] : []), ...(containerSandboxFallback ? ["--sandbox", "danger-full-access"] : [])],
    claude: [...(unattended ? ["--permission-mode", "bypassPermissions"] : []), "--name", quote(title.replace(/[\r\n]+/g, " "))],
  };
  if (!profiles[agent]) throw new Error("automatic startup supports codex and claude only");
  const startup = "Reply READY only. Do not use tools, modify files, create a Run or Task, or send messages. Then wait for your assigned task.";
  const env = agent === "claude" && subagentModel ? ["env", `CLAUDE_CODE_SUBAGENT_MODEL=${subagentModel}`] : [];
  const command = ["exec", ...env, agent, ...(model ? ["--model", model] : []), ...profiles[agent], "--", quote(startup)].join(" ");
  const created = call(["terminal", "create", "--worktree", worktree, "--title", title, "--command", command]).terminal;
  if (typeof created?.handle !== "string" || !created.handle || typeof created.ptyId !== "string" || !created.ptyId || typeof created.incarnationId !== "string" || !created.incarnationId)
    throw new Error("terminal create did not identify its exact exec instance");
  terminal = created.handle;
  createdInstance = `${created.ptyId}:${created.incarnationId}`;
  progress.terminal = terminal; progress.created_instance = createdInstance; progress.bootstrap_instance = createdInstance;
  save("terminal_created");
}
function waitReady() {
  const seconds = Number(process.env.ORCA_DISPATCH_STARTUP_SECONDS ?? "60");
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("invalid ORCA_DISPATCH_STARTUP_SECONDS");
  const first = Math.max(1, seconds * 1000), attempts: unknown[] = [];
  for (const timeout of [first, Math.max(2, first * 2)]) {
    try {
      const result = call(["terminal", "wait", "--terminal", terminal, "--for", "tui-idle", "--timeout-ms", String(timeout)]);
      attempts.push(result.wait ?? result);
      if (result.wait?.satisfied === true && result.wait.status === "running") { progress.readiness = attempts; return true; }
    } catch (error) { attempts.push({ error: (error as Error).message }); }
  }
  progress.readiness = attempts; return false;
}
function confirmNewLaunch(first: any, agent: string) {
  let observed = first;
  const checks: unknown[] = [];
  progress.expected_agent = agent;
  for (let attempt = 0; attempt < 10; attempt++) {
    const instance = `${observed?.ptyId}:${observed?.incarnationId}`;
    if (instance !== createdInstance || observed?.handle !== terminal ||
        observed?.agentIdentity && observed.agentIdentity !== agent ||
        observed?.worktreePath && worktree.startsWith("path:") && resolve(observed.worktreePath) !== resolve(worktree.slice(5)))
      throw new Error("new exec terminal instance changed during bootstrap or reported another identity; no Task was created");
    checks.push({ instance, connected: observed.connected, writable: observed.writable,
      agent: observed.agentIdentity ?? null, worktree: observed.worktreePath ?? null });
    try {
      const launch = makeWorkerLaunch({ run, worktree, terminal, agent }, observed);
      progress.identity_checks = checks;
      return launch;
    } catch {
      if (attempt === 9) break;
      Bun.sleepSync(500);
      observed = call(["terminal", "show", "--terminal", terminal]).terminal;
    }
  }
  progress.identity_checks = checks;
  progress.bootstrap_failure = "identity_unconfirmed";
  progress.failure_kind = "bootstrap_readiness";
  throw new Error("new exec terminal identity was not confirmed after bounded checks; no Task was created");
}
function replaceSettledAuthor(priorLaunch: ReturnType<typeof readWorkerLaunch>, receiptPath: string) {
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  verifyCoordinatorRun(from, run, (...args) => call(args));
  if (typeof receipt.from !== "string" || !receipt.from) throw new Error("replacement requires the original coordinator receipt");
  const tasks = call(["orchestration", "task-list", "--run", run]).tasks;
  if (!Array.isArray(tasks)) throw new Error("replacement cannot confirm original Task settlement");
  const task = tasks.find((item: any) => item.id === receipt.task);
  let result = task?.result;
  if (typeof result === "string") result = JSON.parse(result);
  if (!task || task.run_id !== run || !["completed", "failed"].includes(task.status) ||
      result?.reportedBy !== terminal || result.outcome !== (task.status === "completed" ? "succeeded" : "failed"))
    throw new Error("replacement requires a matching settled original Task");
  for (const active of tasks.filter((item: any) => item.id !== task.id && !["completed", "failed", "cancelled"].includes(item.status))) {
    const assignee = active.assignee_handle ?? call(["orchestration", "dispatch-show", "--task", active.id]).dispatch?.assignee_handle;
    if (!assignee || assignee === terminal) throw new Error("replacement refuses an author with another active Task");
  }
  const dispatch = call(["orchestration", "dispatch-show", "--task", task.id]).dispatch;
  if (dispatch?.run_id !== run || dispatch.task_id !== task.id || !coordinatorOwnsTask(task, dispatch, receipt.from) || dispatch.assignee_handle !== terminal ||
      dispatch.process_incarnation !== priorLaunch.process_incarnation) throw new Error("replacement cannot confirm original Dispatch identity");
  checkWorkerSession(priorLaunch, call(["terminal", "show", "--terminal", terminal]).terminal);
  progress.replaced_author = { task: task.id, terminal, process_incarnation: priorLaunch.process_incarnation, receipt: receiptPath, readiness: progress.readiness, stopped: false };
  save("author_stop_requested");
  if (call(["terminal", "close", "--terminal", terminal]).close?.ptyKilled !== true) throw new Error("replacement could not confirm original author termination");
  (progress.replaced_author as any).stopped = true;
  save("author_stopped");
  spec += `\n\n接续原作者 Task ${task.id}。原会话已关闭，历史回执 ${receiptPath} 保留。读取该回执中的原交接路径、报告和测试日志，仅作为历史证据；不得使用旧Task/Dispatch报告生命周期。当前任务说明与新前导指令优先。代码、测试输入、依赖和环境未变的有效测试证据可沿用，保留原日志/版本/来源并说明适用性，不重复运行绿色测试。缺失或不再适用的证据须明确补验，不猜测通过。\n`;
  terminal = "";
  progress.bootstrap_instance = null;
}

try {
  const selectedAgent = process.argv.includes("--agent") ? value("agent") : undefined;
  let priorLaunch;
  const receiptPath = process.argv.includes("--author-receipt") ? resolve(value("author-receipt")) : undefined;
  if (terminal) {
    if (!receiptPath) throw new Error("retained terminal requires its original author receipt; migrate to an exec session");
    priorLaunch = readWorkerLaunch(receiptPath, { run, worktree, terminal, agent: selectedAgent });
    checkWorkerSession(priorLaunch, call(["terminal", "show", "--terminal", terminal]).terminal);
    progress.bootstrap_instance = priorLaunch.process_incarnation;
  }
  if (!terminal) createAgent(value("agent"));
  if (!waitReady()) {
    if (!priorLaunch || !receiptPath) { progress.failure_kind = "bootstrap_readiness"; throw new Error(`agent input was not confirmed ready on ${terminal}; no task text was sent`); }
    // No follow-up Task exists yet. Stop the exact settled author before one replacement.
    replaceSettledAuthor(priorLaunch, receiptPath);
    const agent = selectedAgent ?? priorLaunch.agent;
    priorLaunch = undefined;
    createAgent(agent);
    if (!waitReady()) { progress.failure_kind = "bootstrap_readiness"; throw new Error(`replacement input was not confirmed ready on ${terminal}; no task text was sent`); }
  }
  let observedTerminal = call(["terminal", "show", "--terminal", terminal]).terminal;
  if (priorLaunch) checkWorkerSession(priorLaunch, observedTerminal);
  const launch = priorLaunch ?? confirmNewLaunch(observedTerminal, selectedAgent ?? value("agent"));
  progress.agent = launch.agent;
  // Codex has no startup --name. Name its session only after positive readiness and identity.
  call(["terminal", "rename", "--terminal", terminal, "--title", title]);
  if (launch.agent === "codex") {
    const named = call(["terminal", "send", "--terminal", terminal, "--text", `/rename ${title.replace(/[\r\n]+/g, " ")}`, "--enter"]);
    if (named.send?.accepted !== true && !named.send?.prompt?.stages?.includes("input_accepted") && !named.send?.prompt?.stages?.includes("turn_started"))
      throw new Error("Codex session naming was not accepted; no Task was created");
    progress.naming = { requested_title: title, accepted: true };
    if (!waitReady()) { progress.failure_kind = "bootstrap_readiness"; throw new Error("Codex was not ready after session naming; no Task was created"); }
    observedTerminal = call(["terminal", "show", "--terminal", terminal]).terminal;
    if (priorLaunch) checkWorkerSession(launch, observedTerminal);
    else confirmNewLaunch(observedTerminal, launch.agent);
  }
  progress.worker_launch = launch;
  save("terminal_ready");
  progress.task_creation_attempted = true;
  save("task_creation_attempted");
  const task = call(["orchestration", "task-create", "--spec", spec, "--run", run, "--from", from]).task;
  progress.task = task.id;
  save("task_created");
  const dispatch = call(["orchestration", "dispatch", "--task", task.id, "--to", terminal, "--run", run, "--from", from, "--return-preamble"]);
  progress.dispatch = dispatch.dispatch.id;
  progress.preamble = dispatch.preamble;
  save("dispatch_created");
  const receipt = call(["terminal", "send", "--terminal", terminal, "--text", dispatch.preamble, "--enter", "--wait-submit", "60"]);
  const started = receipt.send.prompt?.stages?.includes("turn_started") === true;
  progress.turn_started = started;
  progress.request_id = receipt.send.prompt?.requestId ?? null;
  save(started ? "turn_started" : "send_outcome_unknown");
  console.log(JSON.stringify({ ...progress, receipt_file: receiptFile }));
  if (!started) process.exitCode = 2; // Unknown. Inspect; do not create a duplicate.
} catch (error) {
  progress.error = (error as Error).message;
  save("failed_needs_inspection");
  console.error(JSON.stringify({ ...progress, receipt_file: receiptFile }));
  process.exitCode = 1;
}
