#!/usr/bin/env bun
// Sub-agents of another provider, for a worker whose stage names one in workflow.yaml (agents.*.subagent(s)).
// A worker's own sub-agent tool (Claude's Agent tool, Codex's sub-agents) cannot start the other provider, and a
// hand-rolled `codex exec … &` leaves timeouts, success, quota and cleanup to each worker. This does them once:
//   start --run-dir DIR --stage STAGE --brief FILE (--files a,b | --read-only) [--minutes N]   → prints its id
//   wait  --run-dir DIR --ids ID[,ID…] [--minutes N]                                         → prints each result
// Who it goes to is what the runner told the worker (DIR/subagent-routing.json, written with the task text).
// Each piece goes to the stage's choice, or to its fallback when the first could not run (out of quota, model busy,
// not logged in, nothing came back) and changed nothing. Success is read from what came back, never the exit code.
// It reports what changed in the worktree while it ran; with pieces or the worker working beside it, not every change
// is its own: the worker reviews every result and every change.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { capacityIn, markOutOfQuota, outOfQuota, quotaLimitIn } from "./workflow-quota";

type Choice = { provider: "claude" | "codex"; model: string };
const argv = process.argv.slice(2);
const command = argv[0];
const arg = (name: string) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : undefined; };
const fail = (message: string): never => { console.error(`workflow-subagent: ${message}`); process.exit(1); };
const writeJson = (path: string, value: unknown) => { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n"); renameSync(tmp, path); };
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const bin = (provider: Choice["provider"]) => provider === "codex" ? process.env.ORCA_WORKFLOW_SUBAGENT_CODEX_BIN || "codex" : process.env.ORCA_WORKFLOW_SUBAGENT_CLAUDE_BIN || "claude";
const alive = (pid: unknown) => { if (typeof pid !== "number") return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const killGroup = (pid: unknown, signal: NodeJS.Signals) => { if (typeof pid === "number") try { process.kill(-pid, signal); } catch { /* already gone */ } };

const runDir = resolve(arg("run-dir") ?? fail("--run-dir is required"));
const runsDir = resolve(runDir, "subagents");

// What the worktree holds besides its commit: each path changed in the index or the working tree (or untracked),
// with its index entry and a digest of its bytes, so a change that was staged still shows.
function snapshot(worktree: string) {
  const git = (...args: string[]) => spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).stdout ?? "";
  const paths = new Set([...git("diff", "--name-only", "-z", "HEAD").split("\0"), ...git("diff", "--name-only", "-z", "--cached").split("\0"),
    ...git("ls-files", "-o", "--exclude-standard", "-z").split("\0")].filter(Boolean));
  const files: Record<string, string> = {};
  for (const path of paths) {
    const full = resolve(worktree, path);
    const index = git("ls-files", "-s", "--", path).trim();
    let bytes = "deleted";
    try { bytes = statSync(full).isFile() ? createHash("sha256").update(readFileSync(full)).digest("hex") : "not a file"; } catch { /* deleted */ }
    files[path] = `${index}|${bytes}`;
  }
  return { head: git("rev-parse", "HEAD").trim(), files };
}
const changedBetween = (before: Record<string, string>, after: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(path => before[path] !== after[path]).sort();

// One attempt on one provider, in its own process group so a timeout, or this process being stopped, ends all it started.
async function attempt(dir: string, choice: Choice, meta: any, onChild: (child: ChildProcess) => void) {
  const brief = readFileSync(resolve(dir, "brief.md"), "utf8");
  const tag = `${choice.provider}-${Date.now()}`, out = resolve(dir, `${tag}.out`), last = resolve(dir, `${tag}.last.txt`);
  const readOnly = meta.read_only === true;
  const preface = readOnly ? "You only read and search: change no file, commit nothing, push nothing.\n\n"
    : `Change only these files: ${meta.files.join(", ")}. Do not commit, push or touch any other file.\n\n`;
  // Where Codex's own sandbox cannot start (a container without user namespaces) it runs without one: read-only then
  // rests on the brief, and the changes are reported.
  const args = choice.provider === "codex"
    ? ["exec", ...(choice.model ? ["-m", choice.model] : []), ...(meta.container_sandbox_fallback ? ["-c", 'sandbox_mode="danger-full-access"'] : ["-s", readOnly ? "read-only" : "workspace-write"]),
      "-C", meta.worktree, "--skip-git-repo-check", "-o", last, "-"]
    // Read-only Claude keeps its shell (a look-up or review runs tests); its edit tools are off and its changes reported.
    : ["-p", "--model", choice.model, "--output-format", "json", "--no-session-persistence", "--permission-mode", "bypassPermissions",
      ...(readOnly ? ["--disallowedTools", "Edit,Write,NotebookEdit"] : [])];
  const fd = openSync(out, "w");
  const child = spawn(bin(choice.provider), args, { cwd: meta.worktree, detached: true, stdio: ["pipe", fd, fd] });
  onChild(child);
  child.stdin.on("error", () => { /* it exited before reading: judged by what came back */ });
  child.stdin.end(preface + brief);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killGroup(child.pid, "SIGTERM"); setTimeout(() => killGroup(child.pid, "SIGKILL"), 5000).unref(); }, meta.minutes * 60_000);
  let notStarted = false;
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(done => {
    child.on("close", (exit, by) => done([exit, by])); child.on("error", () => { notStarted = true; done([null, null]); });
  });
  clearTimeout(timer); killGroup(child.pid, "SIGKILL");
  const said = existsSync(out) ? readFileSync(out, "utf8") : "";
  if (timedOut) return { ok: false, reason: `timed out after ${meta.minutes} minutes`, switchable: false };
  if (notStarted) return { ok: false, reason: `${bin(choice.provider)} could not start`, switchable: true };
  if (signal) return { ok: false, reason: `ended by ${signal}`, switchable: false };
  // What it handed back decides first; only a run that handed back nothing is read for why (an answer may quote a quota message).
  let answer = "", failure = said;
  if (choice.provider === "codex") answer = existsSync(last) ? readFileSync(last, "utf8").trim() : "";
  else {
    let result: any;
    // The result line, wherever a warning after it left it.
    for (const text of said.trim().split("\n").reverse()) { try { const value = JSON.parse(text); if (value?.type === "result" || "result" in value) { result = value; break; } } catch { /* not that line */ } }
    if (result && result.is_error !== true && typeof result.result === "string") answer = result.result.trim();
    else if (typeof result?.result === "string") failure = `${result.result}\n${said}`;
  }
  if (answer) return { ok: true, answer, switchable: false };
  const limit = quotaLimitIn(failure);
  if (limit) { markOutOfQuota(choice.provider, limit.line, limit.until); return { ok: false, reason: `out of quota: ${limit.line}`, switchable: true }; }
  const busy = capacityIn(failure);
  if (busy) return { ok: false, reason: `model busy: ${busy}`, switchable: true };
  return { ok: false, reason: /not logged in|please log ?in|unauthori[sz]ed|\b401\b/i.test(failure) ? "not logged in" : `no answer came back (exit ${code})`, switchable: true };
}

async function runOne(dir: string) {
  const path = resolve(dir, "meta.json"), meta = readJson(path);
  let child: ChildProcess | undefined;
  const stop = (signal: NodeJS.Signals) => {
    killGroup(child?.pid, "SIGKILL");
    if (["done", "failed"].includes(readJson(path).status)) process.exit(0);
    writeJson(path, { ...readJson(path), status: "failed", reason: `stopped by ${signal}`, finished_at: new Date().toISOString() });
    process.exit(1);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stop(signal));
  writeJson(path, { ...readJson(path), runner_pid: process.pid });
  try {
    const before = snapshot(meta.worktree);
    const tried: Array<{ provider: string; model: string; reason: string }> = [];
    let outcome: Awaited<ReturnType<typeof attempt>> | undefined, used: Choice | undefined;
    for (const choice of meta.line as Choice[]) {
      if (outOfQuota(choice.provider)) { tried.push({ ...choice, reason: "marked out of quota" }); continue; }
      const start = snapshot(meta.worktree);
      writeJson(path, { ...meta, status: "running", provider: choice.provider, model: choice.model, tried, runner_pid: process.pid });
      outcome = await attempt(dir, choice, meta, started => { child = started; writeJson(path, { ...readJson(path), child_pid: started.pid }); });
      used = choice;
      if (outcome.ok || !outcome.switchable) break;
      tried.push({ ...choice, reason: outcome.reason! });
      // A failed run that changed something leaves it to the worker: a second agent would start over on top of it.
      const now = snapshot(meta.worktree);
      if (now.head !== start.head || changedBetween(start.files, now.files).length) { outcome = { ...outcome, reason: `${outcome.reason}; it changed files, so no fallback ran` }; break; }
    }
    const after = snapshot(meta.worktree);
    const changed = changedBetween(before.files, after.files);
    if (outcome?.ok) writeFileSync(resolve(dir, "result.md"), outcome.answer! + "\n");
    writeJson(path, { ...readJson(path), status: outcome?.ok ? "done" : "failed", provider: used?.provider, model: used?.model,
      fallback_used: tried.length > 0 && !!outcome?.ok, tried, reason: outcome?.ok ? undefined : outcome?.reason ?? "no agent could run",
      result: outcome?.ok ? resolve(dir, "result.md") : undefined,
      // Changed while it ran: its own files, and the rest (another piece's, the worker's, or its own beyond its list).
      changed_files: changed.filter(file => !meta.read_only && meta.files.includes(file)),
      other_changes: changed.filter(file => meta.read_only || !meta.files.includes(file)),
      head_moved: before.head !== after.head, finished_at: new Date().toISOString() });
  } catch (error) {
    killGroup(child?.pid, "SIGKILL");
    writeJson(path, { ...readJson(path), status: "failed", reason: `the sub-agent command failed: ${String(error).slice(0, 300)}`, finished_at: new Date().toISOString() });
  }
}

if (command === "start") {
  const stage = arg("stage") ?? fail("--stage is required");
  const briefFile = resolve(arg("brief") ?? fail("--brief is required"));
  if (!existsSync(briefFile)) fail(`no brief at ${briefFile}`);
  const runner = readJson(resolve(runDir, "runner.json"));
  const routing = existsSync(resolve(runDir, "subagent-routing.json")) ? readJson(resolve(runDir, "subagent-routing.json")) : {};
  const line = routing[stage] as Choice[] | undefined;
  if (!line?.length) fail(`this Run's task text names no other provider's sub-agents for ${stage}: use your own sub-agents`);
  const minutes = Number(arg("minutes") ?? "30");
  if (!Number.isFinite(minutes) || minutes <= 0) fail("--minutes must be a positive number");
  const readOnly = argv.includes("--read-only");
  // Paths as git names them: relative to the worktree.
  const files = (arg("files") ?? "").split(",").map(item => item.trim()).filter(Boolean).map(item => {
    const rel = relative(runner.worktree, isAbsolute(item) ? item : resolve(runner.worktree, item));
    if (!rel || rel.startsWith("..")) fail(`${item} is not inside the worktree`);
    return rel;
  });
  if (readOnly === files.length > 0) fail("give either --files (the files it may change) or --read-only");
  const id = `${stage}-${Date.now()}-${randomUUID().slice(0, 8)}`, dir = resolve(runsDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "brief.md"), readFileSync(briefFile));
  writeJson(resolve(dir, "meta.json"), { id, stage, status: "starting", line, minutes, read_only: readOnly, files, worktree: runner.worktree,
    container_sandbox_fallback: runner.container_sandbox_fallback === true, started_at: new Date().toISOString() });
  // Detached: the worker goes on (or starts more) while it runs; `wait` collects it.
  const log = openSync(resolve(dir, "runner.log"), "w");
  spawn(process.execPath, [import.meta.path, "run", "--run-dir", runDir, "--id", id], { detached: true, stdio: ["ignore", log, log] }).unref();
  console.log(id);
} else if (command === "run") {
  await runOne(resolve(runsDir, arg("id") ?? fail("--id is required")));
} else if (command === "wait") {
  const ids = (arg("ids") ?? fail("--ids is required")).split(",").map(id => id.trim()).filter(Boolean);
  const read = (id: string) => existsSync(resolve(runsDir, id, "meta.json")) ? readJson(resolve(runsDir, id, "meta.json")) : { id, status: "unknown" };
  // A piece whose process is gone without saying so died: say it and stop what it started.
  const settle = (meta: any) => {
    if (["done", "failed", "unknown"].includes(meta.status) || alive(meta.runner_pid)) return meta;
    if (meta.status === "starting" && !meta.runner_pid && Date.now() - Date.parse(meta.started_at) < 10_000) return meta;
    // It may have written its result just before it ended.
    const now = read(meta.id);
    if (["done", "failed"].includes(now.status)) return now;
    killGroup(meta.child_pid, "SIGKILL");
    const died = { ...meta, status: "failed", reason: "its process ended without a result", finished_at: new Date().toISOString() };
    writeJson(resolve(runsDir, meta.id, "meta.json"), died);
    return died;
  };
  // Short by default, so one call fits a worker's shell time limit: exit 2 says some still run, and the worker waits again.
  const until = Date.now() + Number(arg("minutes") ?? "8") * 60_000;
  let metas = ids.map(id => settle(read(id)));
  while (metas.some(meta => !["done", "failed", "unknown"].includes(meta.status)) && Date.now() < until) { await Bun.sleep(2000); metas = ids.map(id => settle(read(id))); }
  const summary = metas.map(({ id, status, provider, model, fallback_used, tried, reason, result, changed_files, other_changes, head_moved }) =>
    ({ id, status: ["done", "failed", "unknown"].includes(status) ? status : "still_running", provider, model, fallback_used, tried, reason, result, changed_files, other_changes, head_moved }));
  console.log(JSON.stringify(summary, null, 2));
  // 0: all done; 1: one failed or is unknown; 2: one still runs.
  process.exitCode = summary.some(item => item.status === "still_running") ? 2 : summary.some(item => item.status !== "done") ? 1 : 0;
} else fail("usage: start --run-dir DIR --stage STAGE --brief FILE (--files a,b | --read-only) [--minutes N]  |  wait --run-dir DIR --ids ID[,ID] [--minutes N]");
