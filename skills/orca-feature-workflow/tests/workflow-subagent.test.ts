import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../scripts/workflow-subagent.ts");

// A Run directory whose worktree is a fresh repository, stand-in Codex and Claude whose behaviour each test writes,
// a Codex model list naming luna, and a quota file of its own.
function fixture(codex: string, claude = 'echo \'{"result":"claude did it","is_error":false}\'') {
  const dir = mkdtempSync(join(tmpdir(), "workflow-subagent-"));
  const repo = join(dir, "repo"), run = join(dir, "run"), home = join(dir, "codex-home");
  for (const path of [repo, run, home]) mkdirSync(path);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.test", ...args]);
  git("init", "-q"); writeFileSync(join(repo, "a.txt"), "a\n"); git("add", "."); git("commit", "-qm", "base");
  writeFileSync(join(run, "runner.json"), JSON.stringify({ worktree: repo }));
  // What the runner wrote beside the task text: the stage's line, models as this account has them.
  writeFileSync(join(run, "subagent-routing.json"), JSON.stringify({ implement: [{ provider: "codex", model: "gpt-6-luna" }, { provider: "claude", model: "sonnet" }],
    spec: [{ provider: "claude", model: "sonnet" }] }));
  const bin = (name: string, body: string) => { const path = join(dir, name); writeFileSync(path, `#!/bin/sh\necho "$@" >> '${path}.args'\n${body}\n`); chmodSync(path, 0o755); return path; };
  const env = { ...process.env, ORCA_WORKFLOW_QUOTA_FILE: join(dir, "quota.json"),
    ORCA_WORKFLOW_SUBAGENT_CODEX_BIN: bin("codex", codex), ORCA_WORKFLOW_SUBAGENT_CLAUDE_BIN: bin("claude", claude) };
  const brief = join(dir, "brief.md"); writeFileSync(brief, "Do the piece.\n");
  const call = (...args: string[]) => Bun.spawnSync([process.execPath, script, ...args, "--run-dir", run], { env, cwd: repo });
  const start = (...args: string[]) => { const p = call("start", "--stage", "implement", "--brief", brief, ...args); expect(p.stderr.toString()).toBe(""); return p.stdout.toString().trim(); };
  const wait = (...ids: string[]) => JSON.parse(call("wait", "--ids", ids.join(","), "--minutes", "2").stdout.toString());
  const meta = (id: string) => JSON.parse(readFileSync(join(run, "subagents", id, "meta.json"), "utf8"));
  const args = (name: string) => existsSync(join(dir, `${name}.args`)) ? readFileSync(join(dir, `${name}.args`), "utf8") : "";
  return { dir, repo, run, git, start, wait, call, args, meta, brief };
}
// The stand-in Codex writes its last message where -o says.
const codexAnswers = (text: string, more = "") => `while [ "$1" != "-o" ]; do shift; done; ${more}\necho '${text}' > "$2"`;

test("a piece goes to the stage's Codex model and comes back with its result and the files it changed", () => {
  const f = fixture(codexAnswers("built it", "echo b >> a.txt"));
  const [result] = f.wait(f.start("--files", "a.txt"));
  expect(result).toMatchObject({ status: "done", provider: "codex", model: "gpt-6-luna", fallback_used: false, changed_files: ["a.txt"], other_changes: [], head_moved: false });
  expect(readFileSync(result.result, "utf8")).toBe("built it\n");
  expect(f.args("codex")).toContain("exec -m gpt-6-luna -s workspace-write -C");
  // The brief it was given says which files are its own.
  expect(readFileSync(join(f.run, "subagents", result.id, "brief.md"), "utf8")).toBe("Do the piece.\n");
});

test("a run that exits 0 with no answer is not success: a busy model turns the piece to the fallback", () => {
  const f = fixture('echo "Selected model is at capacity. Please try a different model."; exit 0');
  const [result] = f.wait(f.start("--files", "a.txt"));
  expect(result).toMatchObject({ status: "done", provider: "claude", model: "sonnet", fallback_used: true });
  expect(result.tried).toEqual([{ provider: "codex", model: "gpt-6-luna", reason: expect.stringContaining("model busy") }]);
  expect(f.args("claude")).toContain("-p --model sonnet --output-format json");
});

test("out of quota is recorded for every Run, and a Claude error result is a failure", () => {
  const f = fixture("echo \"You've hit your usage limit. Try again in 2 hours.\"", 'echo \'{"result":"","is_error":true}\'');
  const [result] = f.wait(f.start("--files", "a.txt"));
  expect(result.status).toBe("failed");
  expect(result.tried.map((item: any) => item.provider)).toEqual(["codex", "claude"]);
  expect(JSON.parse(readFileSync(join(f.dir, "quota.json"), "utf8")).codex).toBeDefined();
  // The next piece does not try Codex again while it is out.
  const [next] = f.wait(f.start("--files", "a.txt"));
  expect(next.tried[0]).toMatchObject({ provider: "codex", reason: "marked out of quota" });
});

test("a moved HEAD, a file beyond its list and a staged change all show; read-only Claude has no edit tools", () => {
  const f = fixture(codexAnswers("done", "echo x > b.txt; git add b.txt; git -c user.name=T -c user.email=t@example.test commit -qm sneaky"));
  const [result] = f.wait(f.start("--files", "./a.txt"));
  expect(result).toMatchObject({ status: "done", head_moved: true, changed_files: [] });
  // Changed and only staged (not committed): still a change.
  const stager = fixture(codexAnswers("done", "echo y >> a.txt; git add a.txt"));
  const [staged] = stager.wait(stager.start("--files", "a.txt"));
  expect(staged).toMatchObject({ changed_files: ["a.txt"], head_moved: false });
  const reader = fixture("exit 1", 'echo y >> a.txt; echo \'{"result":"found it","is_error":false}\'');
  const p = reader.call("start", "--stage", "spec", "--brief", reader.brief, "--read-only");
  const [read] = reader.wait(p.stdout.toString().trim());
  expect(read).toMatchObject({ status: "done", provider: "claude", other_changes: ["a.txt"] });
  expect(reader.args("claude")).toContain("--disallowedTools Edit,Write,NotebookEdit");
});

test("pieces side by side on their own files each report only their own, the other's change apart", () => {
  // Each waits for the other, on files, so the two runs overlap for certain: a starts, b changes b.txt, then a changes a.txt.
  const marks = mkdtempSync(join(tmpdir(), "workflow-subagent-marks-"));
  const until = (mark: string) => `n=0; while [ ! -e '${marks}/${mark}' ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done`;
  const f = fixture(`while [ "$1" != "-o" ]; do shift; done; out="$2"; f=$(grep -o 'these files: [a-z]*.txt' | cut -d' ' -f3)
if [ "$f" = a.txt ]; then touch '${marks}/a-started'; ${until("b-done")}; echo z >> a.txt; else ${until("a-started")}; echo z >> b.txt; touch '${marks}/b-done'; fi
echo done > "$out"`);
  writeFileSync(join(f.repo, "b.txt"), "b\n"); f.git("add", "b.txt"); f.git("commit", "-qm", "b");
  const [one, two] = f.wait(f.start("--files", "a.txt"), f.start("--files", "b.txt"));
  expect(one).toMatchObject({ status: "done", changed_files: ["a.txt"] });
  expect(two).toMatchObject({ status: "done", changed_files: ["b.txt"] });
  expect(one.other_changes).toEqual(["b.txt"]);
});

test("an answer that quotes a quota message is an answer: nothing is marked out of quota", () => {
  const f = fixture(codexAnswers("Usage limit reached. The tests list this line verbatim.", "echo \"You've hit your usage limit. Try again in 2 hours.\""));
  const [result] = f.wait(f.start("--files", "a.txt"));
  expect(result).toMatchObject({ status: "done", provider: "codex", fallback_used: false });
  expect(existsSync(join(f.dir, "quota.json"))).toBe(false);
});

test("a run that failed after changing files is not redone by the fallback, and a Claude quota message is recorded", () => {
  const f = fixture('echo half >> a.txt; echo "Selected model is at capacity."');
  const [result] = f.wait(f.start("--files", "a.txt"));
  expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("no fallback ran"), changed_files: ["a.txt"] });
  expect(f.args("claude")).toBe("");
  // A commit, or a change staged and then undone in the working tree, counts as a change too.
  for (const body of ['git -c user.name=T -c user.email=t@example.test commit -qm x --allow-empty; echo "Selected model is at capacity."',
    'echo s >> a.txt; git add a.txt; git show HEAD:a.txt > a.txt; echo "Selected model is at capacity."']) {
    const h = fixture(body);
    const [out] = h.wait(h.start("--files", "a.txt"));
    expect(out).toMatchObject({ status: "failed", reason: expect.stringContaining("no fallback ran") });
    expect(h.args("claude")).toBe("");
  }
  const g = fixture("exit 1", 'printf \'{"result":"You\\047ve hit your usage limit. Try again in 3 hours.","is_error":true}\\n\'');
  const [out] = g.wait(g.call("start", "--stage", "spec", "--brief", g.brief, "--read-only").stdout.toString().trim());
  expect(out.status).toBe("failed");
  expect(JSON.parse(readFileSync(join(g.dir, "quota.json"), "utf8")).claude).toBeDefined();
});

test("a piece whose process is killed is reported ended by wait, with what it started stopped", () => {
  const f = fixture(`sleep 300 & echo $! > 'PIDFILE'; wait`);
  const pidFile = join(f.dir, "child.pid");
  writeFileSync(join(f.dir, "codex"), readFileSync(join(f.dir, "codex"), "utf8").replace("PIDFILE", pidFile));
  const id = f.start("--files", "a.txt");
  const deadline = Date.now() + 20_000;
  while (!(existsSync(pidFile) && f.meta(id).child_pid) && Date.now() < deadline) Bun.sleepSync(100);
  process.kill(f.meta(id).runner_pid, "SIGKILL");
  const [result] = f.wait(id);
  expect(result).toMatchObject({ status: "failed", reason: "its process ended without a result" });
  const pid = Number(readFileSync(pidFile, "utf8"));
  // The stopped child may linger a moment until it is reaped: wait for it to be gone rather than a fixed pause.
  const gone = Date.now() + 20_000;
  while (Bun.spawnSync(["kill", "-0", String(pid)]).exitCode === 0 && Date.now() < gone) Bun.sleepSync(100);
  expect(Bun.spawnSync(["kill", "-0", String(pid)]).exitCode).not.toBe(0);
  // An id that does not exist comes back at once, not after the two minutes it was asked to wait.
  const started = Date.now();
  expect(f.wait("no-such-piece")[0].status).toBe("unknown");
  expect(Date.now() - started).toBeLessThan(20_000);
}, 30_000);

test("a piece past its time limit is stopped with everything it started, and no fallback runs in its place", () => {
  const f = fixture(`sleep 300 & echo $! > '${"PIDFILE"}'; wait`);
  const pidFile = join(f.dir, "child.pid");
  writeFileSync(join(f.dir, "codex"), readFileSync(join(f.dir, "codex"), "utf8").replace("PIDFILE", pidFile));
  const [result] = f.wait(f.start("--files", "a.txt", "--minutes", "0.03"));
  expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("timed out") });
  expect(f.args("claude")).toBe("");
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(Bun.spawnSync(["kill", "-0", String(pid)]).exitCode).not.toBe(0);
}, 30_000);

test("a piece that may change files must name them, and a stage the workflow names no sub-agent for is refused", () => {
  const f = fixture(codexAnswers("x"));
  const p = f.call("start", "--stage", "implement", "--brief", join(f.dir, "brief.md"));
  expect(p.exitCode).toBe(1);
  expect(p.stderr.toString()).toContain("--files");
  const none = f.call("start", "--stage", "e2e_verify", "--brief", join(f.dir, "brief.md"), "--read-only");
  expect(none.exitCode).toBe(1);
  expect(none.stderr.toString()).toContain("names no other provider's sub-agents for e2e_verify");
  expect(f.call("start", "--stage", "implement", "--brief", join(f.dir, "brief.md"), "--files", "../outside.txt").stderr.toString()).toContain("not inside the worktree");
});
