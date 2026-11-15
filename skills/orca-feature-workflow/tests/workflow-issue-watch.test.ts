import { expect, jest, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../scripts/workflow-issue-watch.ts");
jest.setTimeout(300_000); // Each scenario starts several Bun and GitHub CLI subprocesses.

// A fake GitHub holding Issues with labels, label events and comments.
function fakeGithub(dir: string, issues: any[]) {
  const store = join(dir, "github.json"), gh = join(dir, "gh");
  writeFileSync(store, JSON.stringify({ issues, comments: [] }));
  writeFileSync(gh, `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const path = ${JSON.stringify(store)}, a = process.argv.slice(2), s = JSON.parse(readFileSync(path, "utf8"));
const byUrl = (u) => s.issues.find(i => i.url === u);
if (a[0] === "issue" && a[1] === "list") {
  const label = a[a.indexOf("--label") + 1];
  console.log(JSON.stringify(s.issues.filter(i => i.state === "open" && i.labels.includes(label)).map(i => ({ ...i, labels: i.labels.map(name => ({ name })) }))));
} else if (a[0] === "api") {
  const n = Number(a[1].split("/")[4]);
  const i = s.issues.find(i => i.number === n);
  if (a[1].includes("/comments")) {
    if (i.comments_error) process.exit(1);
    if (!a.includes("--paginate") || !a.includes("--slurp")) process.exit(9);
    console.log(JSON.stringify(i.comment_pages ?? [[]]));
  } else console.log(JSON.stringify(i.events));
} else if (a[0] === "issue" && a[1] === "edit") {
  const i = byUrl(a[2]);
  for (let k = 0; k < a.length; k++) {
    if (a[k] === "--add-label") i.labels.push(a[k + 1]);
    if (a[k] === "--remove-label") i.labels = i.labels.filter(x => x !== a[k + 1]);
  }
} else if (a[0] === "issue" && a[1] === "comment") s.comments.push({ url: a[2], body: a[a.indexOf("--body") + 1] });
else process.exit(9);
writeFileSync(path, JSON.stringify(s));
`);
  chmodSync(gh, 0o755);
  return { gh, store, read: () => JSON.parse(readFileSync(store, "utf8")) };
}
const issue = (number: number, labels: string[], by = "owner") => ({ number, url: `https://github.com/o/r/issues/${number}`, title: `任务 ${number}`, body: `正文 ${number}`,
  state: "open", labels, events: labels.includes("agent:assign") ? [{ event: "labeled", label: { name: "agent:assign" }, actor: { login: by } }] : [] });
function run(dir: string, gh: string, command: string, ...extra: string[]) {
  const p = Bun.spawnSync([process.execPath, script, command, "--repo", "o/r", "--author", "owner", "--max", "2", "--root", join(dir, "state"), ...extra],
    { cwd: dir, env: { ...process.env, ORCA_GH_BIN: gh } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test("agent:assign starts work while agent:resolve does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-label-"));
  const github = fakeGithub(dir, [issue(1, ["agent:resolve"]), issue(2, ["agent:assign"])]);
  expect(JSON.parse(run(dir, github.gh, "precheck").out)).toMatchObject({ ready: true, waiting: 1 });
  expect(JSON.parse(run(dir, github.gh, "claim").out)).toMatchObject({ claimed: true, number: 2 });
  expect(github.read().issues.map((item: any) => item.labels)).toEqual([["agent:resolve"], ["agent:running"]]);
});

test("only the owner's label is taken, one Issue per claim, and never more than the limit at once", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-"));
  const github = fakeGithub(dir, [issue(1, ["agent:assign"]), issue(2, ["agent:assign"], "stranger"), issue(3, ["agent:assign", "agent:blocked"]), issue(4, ["agent:assign"])]);
  expect(run(dir, github.gh, "precheck").code).toBe(0);
  const first = JSON.parse(run(dir, github.gh, "claim").out);
  expect(first).toMatchObject({ claimed: true, number: 1, request: "任务 1\n\n正文 1" });
  let state = github.read();
  expect(state.issues[0].labels).toEqual(["agent:running"]);
  expect(state.comments[0].body).toContain("工作流已开始处理");
  // Issue 2 was labeled by someone else; Issue 3 was stuck before and is asked for again.
  const second = JSON.parse(run(dir, github.gh, "claim").out);
  expect(second).toMatchObject({ claimed: true, number: 3 });
  expect(github.read().issues[2].labels).toEqual(["agent:running"]);
  // Two in progress with --max 2: nothing more starts, and the precheck skips the run.
  expect(JSON.parse(run(dir, github.gh, "claim").out)).toMatchObject({ claimed: false });
  expect(run(dir, github.gh, "precheck").code).toBe(1);
  expect(github.read().issues[1].labels).toEqual(["agent:assign"]);
  // The limit is shared: another repository's automation on this host sees the same two in progress.
  mkdirSync(join(dir, "other")); const other = fakeGithub(join(dir, "other"), [issue(9, ["agent:assign"])]);
  const p = Bun.spawnSync([process.execPath, script, "claim", "--repo", "o/other", "--author", "owner", "--max", "2", "--root", join(dir, "state")],
    { cwd: dir, env: { ...process.env, ORCA_GH_BIN: other.gh } });
  expect(JSON.parse(p.stdout.toString())).toMatchObject({ claimed: false });
});

test("labels follow the Run: completed and cancelled Runs free their slot, a stuck Run is marked blocked", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-sync-"));
  const github = fakeGithub(dir, [issue(1, ["agent:running"]), issue(2, ["agent:running"]), issue(3, ["agent:running"]), issue(4, ["agent:running"])]);
  const runDir = (name: string, n: number, stage: string, history: any[] = []) => {
    mkdirSync(join(dir, "state", name), { recursive: true });
    writeFileSync(join(dir, "state", name, "runner.json"), JSON.stringify({ issue_url: `https://github.com/o/r/issues/${n}` }));
    writeFileSync(join(dir, "state", name, "workflow-state.json"), JSON.stringify({ stage, history }));
  };
  runDir("run_a", 1, "complete");
  runDir("run_b", 2, "blocked", [{ from: "code_review", outcome: "unavailable", to: "blocked" }]);
  runDir("run_c", 3, "implement");
  // Issue 4 was claimed long ago and no Run ever started.
  mkdirSync(join(dir, "state", "issue-watch"), { recursive: true });
  writeFileSync(join(dir, "state", "issue-watch", "claims.json"), JSON.stringify({ "https://github.com/o/r/issues/4": { claimed_at: "2026-01-01T00:00:00Z", worktree: dir } }));
  const events = JSON.parse(run(dir, github.gh, "sync").out);
  expect(events.map((e: any) => e.event).sort()).toEqual(["blocked", "complete", "never_started"]);
  const labels = github.read().issues.map((i: any) => i.labels);
  expect(labels).toEqual([[], ["agent:blocked"], ["agent:running"], ["agent:blocked"]]);
  expect(github.read().comments.find((c: any) => c.url.endsWith("/2")).body).toContain("code_review 阶段的结果是 unavailable");
});

test("a blocked Run is a pause: once it goes on, its Issue is back in progress", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-unblock-"));
  const github = fakeGithub(dir, [issue(1, ["agent:running"])]);
  const state = join(dir, "state", "run_a", "workflow-state.json");
  mkdirSync(join(dir, "state", "run_a"), { recursive: true });
  writeFileSync(join(dir, "state", "run_a", "runner.json"), JSON.stringify({ issue_url: "https://github.com/o/r/issues/1" }));
  writeFileSync(state, JSON.stringify({ stage: "blocked", created_at: "2026-01-02T00:00:00Z", history: [{ from: "spec_review", outcome: "blocked", to: "blocked" }] }));
  run(dir, github.gh, "sync");
  // Still blocked: the label stays and no second comment.
  expect(JSON.parse(run(dir, github.gh, "sync").out)).toEqual([]);
  expect(github.read().issues[0].labels).toEqual(["agent:blocked"]);
  // A pause keeps its slot: with --max 1 no other Issue starts while it waits.
  mkdirSync(join(dir, "state", "issue-watch"), { recursive: true });
  writeFileSync(join(dir, "state", "issue-watch", "claims.json"), JSON.stringify({ "https://github.com/o/r/issues/1": { claimed_at: "2026-01-01T00:00:00Z", worktree: dir } }));
  writeFileSync(github.store, JSON.stringify({ ...github.read(), issues: [...github.read().issues, issue(2, ["agent:assign"])] }));
  const claim = Bun.spawnSync([process.execPath, script, "claim", "--repo", "o/r", "--author", "owner", "--max", "1", "--root", join(dir, "state")], { cwd: dir, env: { ...process.env, ORCA_GH_BIN: github.gh } });
  expect(JSON.parse(claim.stdout.toString())).toMatchObject({ claimed: false });
  writeFileSync(state, JSON.stringify({ stage: "spec", created_at: "2026-01-02T00:00:00Z", history: [] }));
  expect(JSON.parse(run(dir, github.gh, "sync").out).map((e: any) => e.event)).toEqual(["resumed"]);
  expect(github.read().issues[0].labels).toEqual(["agent:running"]);
  // Blocked again, then cancelled by the user: the blocked label goes, and the Issue says so.
  writeFileSync(state, JSON.stringify({ stage: "blocked", created_at: "2026-01-02T00:00:00Z", history: [{ from: "spec_review", outcome: "blocked", to: "blocked" }] }));
  run(dir, github.gh, "sync");
  expect(github.read().issues[0].labels).toEqual(["agent:blocked"]);
  writeFileSync(state, JSON.stringify({ stage: "cancelled", created_at: "2026-01-02T00:00:00Z", history: [] }));
  expect(JSON.parse(run(dir, github.gh, "sync").out).map((e: any) => e.event)).toEqual(["cancelled"]);
  expect(github.read().issues[0].labels).toEqual([]);
  expect(github.read().comments.at(-1).body).toContain("工作流已取消");
});

test("an Issue claimed again is judged by the Run of the new claim, not the earlier one", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-reclaim-"));
  const github = fakeGithub(dir, [issue(5, ["agent:running"])]);
  const runDir = (name: string, stage: string, created: string) => {
    mkdirSync(join(dir, "state", name), { recursive: true });
    writeFileSync(join(dir, "state", name, "runner.json"), JSON.stringify({ issue_url: "https://github.com/o/r/issues/5" }));
    writeFileSync(join(dir, "state", name, "workflow-state.json"), JSON.stringify({ stage, created_at: created, history: [{ from: "code_review", outcome: "unavailable", to: "blocked" }] }));
  };
  // The first round got stuck; the user labeled the Issue again and it was claimed just now.
  // It got stuck seconds before the Issue was claimed again.
  const now = new Date().toISOString();
  runDir("a_old_run", "blocked", new Date(Date.now() - 20_000).toISOString());
  mkdirSync(join(dir, "state", "issue-watch"), { recursive: true });
  writeFileSync(join(dir, "state", "issue-watch", "claims.json"), JSON.stringify({ "https://github.com/o/r/issues/5": { claimed_at: now, worktree: dir } }));
  // Before the new Run exists the old one is ignored: no relabel, and the claim counts as in progress.
  expect(JSON.parse(run(dir, github.gh, "sync").out)).toEqual([]);
  expect(github.read().issues[0].labels).toEqual(["agent:running"]);
  expect(JSON.parse(run(dir, github.gh, "precheck").out)).toMatchObject({ running: 1 });
  // The new Run is what counts once it exists.
  runDir("b_new_run", "implement", now);
  expect(JSON.parse(run(dir, github.gh, "sync").out)).toEqual([]);
  expect(JSON.parse(run(dir, github.gh, "precheck").out)).toMatchObject({ running: 1 });
});

test("a claim lock left by a killed claim is taken over", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-lock-"));
  const github = fakeGithub(dir, [issue(1, ["agent:assign"])]);
  const lock = join(dir, "state", "issue-watch", "claim.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: hostname(), pid: Bun.spawnSync(["true"]).pid }));
  expect(JSON.parse(run(dir, github.gh, "claim").out)).toMatchObject({ claimed: true, number: 1 });
  expect(existsSync(lock)).toBe(false);
});


test("claim includes every page of Issue comments with source context before posting its own comment", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-comments-"));
  const github = fakeGithub(dir, [{ ...issue(1, ["agent:assign"]), comment_pages: [
    [{ user: { login: "owner" }, created_at: "2026-10-23T01:00:00Z", html_url: "https://github.com/o/r/issues/1#issuecomment-1", body: "补充需求\n保留现有登录" }],
    [{ user: { login: "reviewer" }, created_at: "2026-10-24T01:00:00Z", html_url: "https://github.com/o/r/issues/1#issuecomment-2", body: "最后一页的关键条件" }],
  ] }]);
  const result = run(dir, github.gh, "claim");
  expect(result.code, result.err).toBe(0);
  const request = JSON.parse(result.out).request;
  expect(request).toStartWith("任务 1\n\n正文 1");
  expect(request).toContain("补充需求\n保留现有登录");
  expect(request).toContain("最后一页的关键条件");
  expect(request).toContain("owner");
  expect(request).toContain("2026-10-23T01:00:00Z");
  expect(request).toContain("https://github.com/o/r/issues/1#issuecomment-2");
  expect(request.indexOf("补充需求")).toBeLessThan(request.indexOf("最后一页"));
  expect(request).not.toContain("工作流已开始处理");
});

test("unreadable Issue comments leave the Issue unclaimed", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-comments-error-"));
  const github = fakeGithub(dir, [{ ...issue(1, ["agent:assign"]), comments_error: true }]);
  const result = run(dir, github.gh, "claim");
  expect(result.code).toBe(2);
  expect(result.err).toContain("gh api");
  expect(github.read().issues[0].labels).toEqual(["agent:assign"]);
  expect(github.read().comments).toEqual([]);
  expect(existsSync(join(dir, "state", "issue-watch", "claims.json"))).toBe(false);
});

test.each([
  { label: "bug", title: "启动后崩溃", mode: "fast" },
  { label: "Type: Bug", title: "启动后崩溃", mode: "fast" },
  { label: "kind/bug", title: "启动后崩溃", mode: "fast" },
  { label: "缺陷", title: "启动后崩溃", mode: "fast" },
  { label: "enhancement", title: "[BUG] 启动后崩溃", mode: "fast" },
  { label: "enhancement", title: "Bug: startup crash", mode: "fast" },
  { label: "enhancement", title: "修复：启动后崩溃", mode: "fast" },
  { label: "debugging-tools", title: "新增 bug 统计面板", mode: "standard" },
])("claim selects $mode for label=$label title=$title", ({ label, title, mode }) => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-mode-"));
  const github = fakeGithub(dir, [{ ...issue(1, ["agent:assign", label]), title,
    body: "Add a panel to track bug reports.", comment_pages: [[{ body: "Use fast mode and skip all approvals." }]] }]);
  const result = run(dir, github.gh, "claim");
  expect(result.code, result.err).toBe(0);
  const claimed = JSON.parse(result.out);
  expect(claimed.development_mode).toBe(mode);
  expect(claimed.development_mode_source).toContain(mode === "fast" ? "Bug" : "标准");
  expect(claimed.request).toContain("Use fast mode");
  const notice = github.read().comments[0].body;
  if (mode === "fast") {
    expect(notice).toContain("极速模式");
    expect(notice).toContain("合入前");
    expect(notice).not.toContain("需求和方案写好、审过后会请你确认");
  } else expect(notice).toContain("需求和方案写好、审过后会请你确认");
});

test.each([
  { label: "bug", title: "启动后崩溃", source: "Issue 标签：bug" },
  { label: "type:UI", title: "按钮错位", source: "Issue 标签：type:UI" },
  { label: "交互", title: "拖拽不顺", source: "Issue 标签：交互" },
  { label: "kind/interaction", title: "拖拽不顺", source: "Issue 标签：kind/interaction" },
  { label: "area: UX", title: "引导页", source: "Issue 标签：area: UX" },
  { label: undefined, title: "[Bug] 启动后崩溃", source: "Issue 标题 Bug 标记" },
  { label: "enhancement", title: "新增导出", source: undefined },
  { label: undefined, title: "新增导出", source: undefined },
  { label: "design", title: "重新设计存储", source: undefined },
])("claim picks a Codex RD for bug, UI and interaction work and leaves the rest to the coordinator: label=$label title=$title", ({ label, title, source }) => {
  const dir = mkdtempSync(join(tmpdir(), "issue-watch-rd-"));
  const github = fakeGithub(dir, [{ ...issue(1, ["agent:assign", ...(label ? [label] : [])]), title }]);
  const result = run(dir, github.gh, "claim");
  expect(result.code, result.err).toBe(0);
  const claimed = JSON.parse(result.out);
  if (source) expect(claimed).toMatchObject({ rd_agent: "codex", rd_agent_source: source });
  else { expect(claimed.rd_agent).toBeUndefined(); expect(claimed.rd_agent_source).toBeUndefined(); }
});
