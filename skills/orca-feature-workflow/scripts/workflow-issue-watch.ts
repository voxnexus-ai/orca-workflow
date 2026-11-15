#!/usr/bin/env bun
// Takes work from GitHub Issues for an Orca automation. The automation's precheck runs
// `precheck`; the coordinator it starts runs `claim` and works on the Issue it gets back.
// Labels carry the state on GitHub: agent:assign (asked for) → agent:running → removed when the
// Run completes or is cancelled, or agent:blocked while it is stuck (back to in progress when it goes on). Only the named user's label counts.
// --max limits Issues in progress across all repositories on this host, not per repository.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { stateRoot } from "./workflow-mail-watch";
import { acquireDirLock } from "./workflow-run-lock";

type Options = { repo: string; label: string; running: string; blocked: string; author: string; max: number; root: string; gh: string };
type Issue = { number: number; url: string; title: string; body: string; labels: string[] };
const fail = (message: string): never => { throw new Error(message); };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function options(argv: string[]): Options {
  const val = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv[i + 1]; };
  const repo = val("repo") ?? fail("--repo OWNER/NAME is required");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) fail("--repo must be OWNER/NAME");
  const author = val("author") ?? fail("--author GITHUB_LOGIN is required: only that user's label starts work");
  const max = Number(val("max", "3"));
  if (!Number.isInteger(max) || max < 1) fail("--max must be a positive integer");
  return { repo, author, max, label: val("label", "agent:assign")!, running: val("running-label", "agent:running")!,
    blocked: val("blocked-label", "agent:blocked")!, root: resolve(val("root", stateRoot())!), gh: process.env.ORCA_GH_BIN ?? "gh" };
}

function gh(o: Options, args: string[]): string {
  const result = spawnSync(o.gh, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) fail(`gh ${args.slice(0, 2).join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.trim();
}
const openIssues = (o: Options, label: string): Issue[] =>
  JSON.parse(gh(o, ["issue", "list", "--repo", o.repo, "--label", label, "--state", "open", "--limit", "200", "--json", "number,url,title,body,labels"]))
    .map((x: any) => ({ ...x, labels: (x.labels ?? []).map((l: any) => l.name) })).sort((a: Issue, b: Issue) => a.number - b.number);
const comment = (o: Options, issue: Issue, text: string) => gh(o, ["issue", "comment", issue.url, "--repo", o.repo, "--body", text]);
const relabel = (o: Options, issue: Issue, add: string[], remove: string[]) =>
  gh(o, ["issue", "edit", issue.url, "--repo", o.repo, ...add.flatMap(x => ["--add-label", x]), ...remove.flatMap(x => ["--remove-label", x])]);

// Who last added the label: only the configured user's request counts.
function labeledBy(o: Options, issue: Issue): string | undefined {
  const events = JSON.parse(gh(o, ["api", `repos/${o.repo}/issues/${issue.number}/events`, "--paginate"]));
  return events.filter((e: any) => e.event === "labeled" && e.label?.name === o.label).at(-1)?.actor?.login;
}

// Read all comment pages before claiming so an incomplete request never starts work.
function issueRequest(o: Options, issue: Issue): string {
  const comments = JSON.parse(gh(o, ["api", `repos/${o.repo}/issues/${issue.number}/comments?per_page=100`, "--paginate", "--slurp"])).flat();
  const request = `${issue.title}\n\n${issue.body ?? ""}`.trim();
  if (!comments.length) return request;
  return `${request}\n\n## Issue 评论（按时间顺序，作为需求上下文）\n\n` + comments.map((c: any, i: number) =>
    `### 评论 ${i + 1} · @${c.user?.login ?? "已删除用户"} · ${c.created_at ?? ""}\n${c.html_url ?? ""}\n\n${c.body ?? ""}`).join("\n\n");
}

// Only explicit bug metadata selects fast mode; body/comments remain request context.
function developmentMode(issue: Issue) {
  const bugLabel = issue.labels.find(label => /^(?:(?:type|kind)\s*[:/]\s*)?(?:bug|bugfix|缺陷|故障)$/i.test(label.trim()));
  const bugTitle = /^\s*(?:\[(?:bug|bugfix|缺陷|故障)\]|(?:bug|bugfix|缺陷|故障|修复)\s*[:：])/i.test(issue.title);
  return bugLabel || bugTitle
    ? { development_mode: "fast", development_mode_source: `用户设定的 Issue 自动化 Bug 类默认极速模式（${bugLabel ? `标签：${bugLabel}` : "标题标记"}）` }
    : { development_mode: "standard", development_mode_source: "用户设定的 Issue 自动化默认标准模式" };
}

// Bug, UI and interaction work goes to a Codex RD for the whole Run; anything else is left to the coordinator to judge.
function rdAgent(issue: Issue) {
  const label = issue.labels.find(label => /^(?:(?:type|kind|area)\s*[:/]\s*)?(?:bug|bugfix|缺陷|故障|ui|ux|界面|interaction|交互)$/i.test(label.trim()));
  if (label) return { rd_agent: "codex", rd_agent_source: `Issue 标签：${label}` };
  if (developmentMode(issue).development_mode === "fast") return { rd_agent: "codex", rd_agent_source: "Issue 标题 Bug 标记" };
  return {};
}

const claimsFile = (o: Options) => resolve(o.root, "issue-watch", "claims.json");
const loadClaims = (o: Options): Record<string, { claimed_at: string; worktree: string }> => existsSync(claimsFile(o)) ? read(claimsFile(o)) : {};
function saveClaims(o: Options, claims: Record<string, unknown>) {
  mkdirSync(resolve(o.root, "issue-watch"), { recursive: true });
  const tmp = `${claimsFile(o)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(claims, null, 2) + "\n");
  renameSync(tmp, claimsFile(o));
}
// The Run started for the latest claim of an Issue, found by the --issue URL its runner was given.
// An Issue can be claimed again (after it was cancelled or blocked); a Run created before that claim
// belongs to an earlier round and is ignored, and of the newer ones the latest counts. The claim and the
// Run start on the same host, so no clock skew is allowed for.
function runFor(o: Options, url: string, claimedAt?: string): { dir: string; state: any } | undefined {
  if (!existsSync(o.root)) return undefined;
  const since = claimedAt ? Date.parse(claimedAt) : -Infinity;
  let found: { dir: string; state: any; created: number } | undefined;
  for (const name of readdirSync(o.root)) {
    const dir = resolve(o.root, name);
    try {
      if (read(resolve(dir, "runner.json")).issue_url !== url) continue;
      const state = read(resolve(dir, "workflow-state.json"));
      const created = Date.parse(state.created_at ?? "") || 0;
      if (created >= since && (!found || created > found.created)) found = { dir, state, created };
    } catch { /* not a Run */ }
  }
  return found && { dir: found.dir, state: found.state };
}

const START_GRACE_MS = 60 * 60 * 1000;
// Issues in progress across every repository: all automations on this host share the claims
// file, so --max is one limit for all of them. A claim counts while its Run has not finished,
// or, before a Run exists, for an hour after the claim.
export function inProgress(o: Options, now = Date.now()) {
  return Object.entries(loadClaims(o)).filter(([url, claim]) => {
    const run = runFor(o, url, claim.claimed_at);
    // A blocked Run is a pause that can go on, so it keeps its slot; only a finished one frees it.
    return run ? !["complete", "cancelled"].includes(run.state.stage) : now - Date.parse(claim.claimed_at) <= START_GRACE_MS;
  }).length;
}
// Brings the labels of claimed Issues in line with their Runs.
export function sync(o: Options, now = Date.now()) {
  const events: any[] = [];
  const claims = loadClaims(o);
  for (const issue of openIssues(o, o.running)) {
    const run = runFor(o, issue.url, claims[issue.url]?.claimed_at);
    const stage = run?.state.stage;
    if (stage === "complete" || stage === "cancelled") {
      relabel(o, issue, [], [o.running]);
      if (stage === "cancelled") comment(o, issue, "工作流已取消，不再处理这个 Issue。需要重新处理时，重新打上 `" + o.label + "` 标签。");
      events.push({ issue: issue.url, event: stage });
    } else if (stage === "blocked") {
      const last = run!.state.history?.at(-1);
      relabel(o, issue, [o.blocked], [o.running]);
      comment(o, issue, `工作流卡住了，需要人处理：${last ? `${last.from} 阶段的结果是 ${last.outcome}` : "见运行记录"}。运行记录：\`${run!.dir}\`。`);
      events.push({ issue: issue.url, event: "blocked" });
    } else if (!run) {
      const claimed = claims[issue.url]?.claimed_at;
      if (!claimed || now - Date.parse(claimed) > START_GRACE_MS) {
        relabel(o, issue, [o.blocked], [o.running]);
        comment(o, issue, "认领后一小时内没有启动工作流，已停止等待。查看 Orca 自动化的运行记录；处理好后重新打上 `" + o.label + "` 标签。");
        events.push({ issue: issue.url, event: "never_started" });
      }
    }
  }
  // A blocked Run is a pause; once the coordinator takes it on again, its Issue is back in progress.
  for (const issue of openIssues(o, o.blocked)) {
    const run = runFor(o, issue.url, claims[issue.url]?.claimed_at);
    if (!run || run.state.stage === "blocked") continue;
    // Ended after it was blocked (cancelled by the user, or taken on and finished between two checks).
    if (["complete", "cancelled"].includes(run.state.stage)) {
      relabel(o, issue, [], [o.blocked]);
      if (run.state.stage === "cancelled") comment(o, issue, "工作流已取消，不再处理这个 Issue。需要重新处理时，重新打上 `" + o.label + "` 标签。");
      events.push({ issue: issue.url, event: run.state.stage });
      continue;
    }
    relabel(o, issue, [o.running], [o.blocked]);
    events.push({ issue: issue.url, event: "resumed" });
  }
  return events;
}

const eligible = (o: Options) => openIssues(o, o.label).filter(issue => !issue.labels.includes(o.running) && labeledBy(o, issue) === o.author);

// For the automation precheck: exit 0 only when there is an Issue to take and room to run it.
export function precheck(o: Options) {
  const events = sync(o);
  const running = inProgress(o);
  const waiting = running < o.max ? eligible(o).length : 0;
  return { ready: running < o.max && waiting > 0, running, max: o.max, waiting, events };
}

// Takes the oldest eligible Issue: relabels it, says so on the Issue, and returns the request text.
export function claim(o: Options, worktree: string) {
  const lock = resolve(o.root, "issue-watch", "claim.lock");
  mkdirSync(resolve(o.root, "issue-watch"), { recursive: true });
  const release = acquireDirLock(lock) ?? fail("another claim is in progress; try again shortly");
  try {
    if (inProgress(o) >= o.max) return { claimed: false, reason: `already ${o.max} Issue(s) in progress across all repositories` };
    const issue = eligible(o)[0];
    if (!issue) return { claimed: false, reason: "no Issue is waiting" };
    const request = issueRequest(o, issue);
    const mode = developmentMode(issue);
    relabel(o, issue, [o.running], [o.label, ...(issue.labels.includes(o.blocked) ? [o.blocked] : [])]);
    saveClaims(o, { ...loadClaims(o), [issue.url]: { claimed_at: new Date().toISOString(), worktree } });
    comment(o, issue, mode.development_mode === "fast"
      ? "工作流已开始处理这个 Bug Issue，使用极速模式：先复现，写简短问题单和修法后直接修复、自测与代码审查，合入前仍会请你批准。"
      : "工作流已开始处理这个 Issue。需求和方案写好、审过后会请你确认。");
    return { claimed: true, url: issue.url, number: issue.number, request, ...mode, ...rdAgent(issue) };
  } finally { release(); }
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2);
  try {
    const o = options(argv);
    if (command === "precheck") {
      const result = precheck(o);
      console.log(JSON.stringify(result));
      process.exit(result.ready ? 0 : 1);
    } else if (command === "claim") console.log(JSON.stringify(claim(o, process.cwd())));
    else if (command === "sync") console.log(JSON.stringify(sync(o)));
    else fail("usage: workflow-issue-watch.ts precheck|claim|sync --repo OWNER/NAME --author LOGIN [--max 3] [--label agent:assign] [--running-label agent:running] [--blocked-label agent:blocked]");
  } catch (error) {
    console.error(`workflow-issue-watch: ${(error as Error).message}`);
    process.exit(2);
  }
}
