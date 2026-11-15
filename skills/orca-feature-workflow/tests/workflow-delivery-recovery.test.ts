import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { inboxToTell, claimInboxEntry, resolveInboxEntry, listInbox, inboxNoticeOutstanding } from "../scripts/workflow-inbox";
import { acknowledgeNotification, listNotifications, retireNotification } from "../scripts/workflow-notification";
import { stillToSend } from "../scripts/workflow-mail-watch";
import { GitHubReadUnavailable, githubReadFailure } from "../scripts/workflow-github";
import { ensureLinkedIssue } from "../scripts/workflow-issue";
import { submitCoordinatorDecision, workflowStateVersion } from "../scripts/workflow-coordinator";

const scripts = resolve(import.meta.dir, "../scripts");
const json = (path: string, data: any) => writeFileSync(path, JSON.stringify(data));
const atomic = (path: string, data: any) => { json(`${path}.tmp`, data); renameSync(`${path}.tmp`, path); };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const executable = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
const entry = (dir: string, id: string, task = "task_pr", dispatch = "ctx_pr") => {
  mkdirSync(join(dir, "inbox"), { recursive: true });
  const path = join(dir, "inbox", `${createHash("sha256").update(id).digest("hex")}.json`);
  // Some tests add entries while the runner reads the inbox: write then rename.
  atomic(path, { id, run_id: "run_test", task_id: task, dispatch_id: dispatch, type: "worker_done", received_at: new Date().toISOString(), raw: { body: "交付完成" } });
  return path;
};

test("delivery completion is immediate only for the current Task and Dispatch; ordinary completion retains grace", () => {
  const dir = mkdtempSync(join(tmpdir(), "delivery-inbox-"));
  json(join(dir, "runner.json"), { orca_run: "run_test" });
  json(join(dir, "receipt.json"), { dispatch: "ctx_pr" });
  for (const stage of ["create_pr", "report"]) {
    json(join(dir, "workflow-state.json"), { stage });
    json(join(dir, "runner-pending.json"), { stage, task: "task_pr", dispatch_receipt: join(dir, "receipt.json") });
    entry(dir, "msg_current"); entry(dir, "msg_old", "task_pr", "ctx_old"); entry(dir, "msg_other", "task_other");
    expect(inboxToTell(dir).map(x => x.id)).toEqual(["msg_current"]);
    expect(inboxToTell(dir, Date.now() + 121_000).map(x => x.id).sort()).toEqual(["msg_current", "msg_old", "msg_other"]);
  }
  json(join(dir, "workflow-state.json"), { stage: "implement" });
  expect(inboxToTell(dir)).toEqual([]);
  expect(inboxNoticeOutstanding(dir).map(x => x.id).sort()).toEqual(["msg_current", "msg_old", "msg_other"]);
  const beat = entry(dir, "msg_heartbeat"); json(beat, { ...read(beat), type: "heartbeat", raw: {} });
  expect(inboxNoticeOutstanding(dir).map(x => x.id).sort()).toEqual(["msg_current", "msg_old", "msg_other"]);
  // A heartbeat, with words or not, never counts: the runner files it. A status message counts.
  const worded = entry(dir, "msg_worded_heartbeat"); json(worded, { ...read(worded), type: "heartbeat" });
  expect(inboxNoticeOutstanding(dir).map(x => x.id).sort()).toEqual(["msg_current", "msg_old", "msg_other"]);
  json(worded, { ...read(worded), type: "status" });
  expect(inboxNoticeOutstanding(dir).map(x => x.id).sort()).toEqual(["msg_current", "msg_old", "msg_other", "msg_worded_heartbeat"]);
  rmSync(worded);
  json(join(dir, "workflow-state.json"), { stage: "report" });
  claimInboxEntry(dir, "msg_current");
  expect(inboxToTell(dir)).toEqual([]);
});

test("watcher notification and service startup survive an inherited deleted cwd with real child CLIs", async () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-cwd-")), dir = join(root, "run"), dead = join(root, "deleted");
  mkdirSync(dir); mkdirSync(dead);
  json(join(dir, "runner.json"), { orca_run: "run_test", coordinator: "term_test", question_router_enabled: true });
  json(join(dir, "workflow-state.json"), { run_id: "controller", stage: "create_pr", artifacts: {} });
  const node = Bun.spawnSync(["which", "node"]).stdout.toString().trim();
  const fake = join(root, "fake-orca"), flock = join(root, "flock");
  executable(fake, `#!${node}\nconst fs=require('fs'); fs.writeFileSync('${join(root, "notice-cwd")}', process.cwd()); if(fs.existsSync('${join(root, "reject")}')) {console.log(JSON.stringify({ok:false,error:{code:'terminal_not_found'}}));process.exit(1);} console.log(JSON.stringify({ok:true,result:{send:{prompt:{stages:['input_accepted','turn_started'],requestId:'req_cwd'}}}}));\n`);
  executable(flock, `#!${node}\nrequire('fs').writeFileSync('${join(root, "service-cwd")}',process.cwd());\n`);
  const wrapper = join(root, "wrapper.ts");
  writeFileSync(wrapper, `import { mailWatchOnce, ensureMailWatch } from '${scripts}/workflow-mail-watch'; import { rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'; process.chdir('${dead}'); rmSync('${dead}',{recursive:true}); console.log(JSON.stringify(mailWatchOnce('${root}',1000000,'unused'))); ensureMailWatch('${dir}'); writeFileSync('${join(root, "reject")}','1'); const config=JSON.parse(readFileSync('${join(dir, "runner.json")}','utf8')); config.mail_to='owner@example.test'; writeFileSync('${join(dir, "runner.json")}',JSON.stringify(config)); console.log(JSON.stringify(mailWatchOnce('${root}',2000000,'unused'))); for(let i=0;i<200&&!existsSync('${join(root, "service-cwd")}');i++) await Bun.sleep(10);`);
  const result = Bun.spawnSync([process.execPath, wrapper], { env: { ...process.env, ORCA_WORKFLOW_STATE_ROOT: root, ORCA_ADE_BIN: fake, PATH: `${root}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toContain('"status":"notification_pending"');
  expect(readFileSync(join(root, "notice-cwd"), "utf8")).toBe(dir);
  expect(readFileSync(join(root, "service-cwd"), "utf8")).toBe(root);
  expect(result.stdout.toString()).not.toContain('runner_user_alert_failed');
  const alerts = readdirSync(join(dir, "mail")).filter(x => x.endsWith('.json'));
  expect(alerts).toHaveLength(1);
  expect(read(join(dir, "mail", alerts[0]))).toMatchObject({ kind: "alert", to: "owner@example.test", status: "pending_agent_send" });
});

async function until(check: () => boolean, child: ReturnType<typeof Bun.spawn>, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (!check() && child.exitCode === null && Date.now() < deadline) await Bun.sleep(25);
  expect(check(), `runner exit=${child.exitCode}`).toBe(true);
}

function prFixture(failure: "pr" | "issue") {
  const dir = mkdtempSync(join(tmpdir(), "delivery-gh-")), repo = join(dir, "repo"); mkdirSync(repo);
  const git = (...args: string[]) => { const p = Bun.spawnSync(["git", "-C", repo, ...args]); expect(p.exitCode).toBe(0); return p.stdout.toString().trim(); };
  git("init", "-q"); git("config", "user.name", "T"); git("config", "user.email", "t@example.test");
  const spec = join(repo, "spec.md"); writeFileSync(spec, "# Spec\n已接受需求\n"); git("add", "spec.md"); git("commit", "-qm", "baseline");
  expect(Bun.spawnSync([process.execPath, join(scripts, "workflowctl.ts"), "init", "--run-dir", dir, "--repo", repo, "--request", "r"]).exitCode).toBe(0);
  const prUrl = "https://github.com/example/repo/pull/10", issueUrl = "https://github.com/example/repo/issues/1";
  const state = read(join(dir, "workflow-state.json")); state.stage = "create_pr";
  state.artifacts.spec = { path: spec, sha256: createHash("sha256").update(readFileSync(spec)).digest("hex") };
  const issue = join(dir, "issue.json"); json(issue, { url: issueUrl, number: 1 });
  state.artifacts.issue = { path: issue, sha256: createHash("sha256").update(readFileSync(issue)).digest("hex") };
  json(join(dir, "workflow-state.json"), state);
  json(join(dir, "runner.json"), { run_dir: dir, orca_run: "run_test", coordinator: "term_coordinator", worktree: repo, poll_seconds: 1, question_router_enabled: true });
  json(join(dir, "verified-trees.json"), { unit_tree: git("rev-parse", "HEAD^{tree}"), review_tree: git("rev-parse", "HEAD^{tree}") });
  const pr = join(dir, "pr.json"), delivery = join(dir, "delivery.md"), handoff = join(dir, "handoff.json");
  json(pr, { url: prUrl, head_commit: git("rev-parse", "HEAD") }); writeFileSync(delivery, `# 交付报告\nPR: ${prUrl}\n`);
  json(handoff, { stage: "create_pr", outcome: "done", artifacts: { pr, delivery } });
  const pending = { stage: "create_pr", handoff, dispatch_receipt: join(dir, "receipt.json"), task: "task_pr", terminal: "term_worker", phase: "dispatched", sent_at: new Date().toISOString() };
  json(join(dir, "runner-pending.json"), pending); json(join(dir, "receipt.json"), { dispatch: "ctx_pr", task: "task_pr", terminal: "term_worker", turn_started: true });
  entry(dir, "msg_delivery");
  const fake = join(dir, "orca"), calls = join(dir, "calls"), control = join(dir, "control.json"); json(control, { failure });
  executable(fake, `#!${process.execPath}\nimport { appendFileSync, existsSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs'; const args=process.argv.slice(2); appendFileSync('${calls}', JSON.stringify(args)+'\\n'); let result:any={}; const command=args.slice(0,2).join(' '), control=JSON.parse(readFileSync('${control}','utf8')); if(args.includes('--ack')&&existsSync('${join(dir, "late.json")}')) unlinkSync('${join(dir, "late.json")}');
if(command==='orchestration task-list') result={tasks:[{id:'task_pr',status:control.taskStatus||'completed',result:JSON.stringify({outcome:'succeeded',reportedBy:'term_worker'})}]};
else if(command==='orchestration check') {
 if(control.restCut && args.includes('--peek') && args.includes('--wait')) {
   process.kill(process.ppid,'SIGSTOP');
   writeFileSync('${join(dir, "rest-marker.json")}',JSON.stringify({pid:process.pid,parent:process.ppid}));
   await Bun.sleep(20_000);
 }
 result=existsSync('${join(dir, "late.json")}') && !args.includes('--ack') ? {deliveryId:'batch_late',messages:[{id:'msg_late',run_id:'run_test',type:'escalation',body:'still receiving'}]} : {messages:[]};
}
else if(command==='terminal send') {
 const inbox=String(args[args.indexOf('--text')+1]).includes('unclaimed message(s)'); const mode=control.noticeMode ?? control.waitMode;
 if(mode && mode==='not_sent') {console.log(JSON.stringify({ok:false,error:{code:'native_not_found',message:'Orca native CLI was not started, so no input was sent.'}}));process.exit(1);}
 if(mode && ['malformed','missing','timeout','crash'].includes(mode)) {
   writeFileSync('${join(dir, "send-marker.json")}',JSON.stringify({accepted:true,pid:process.pid}));
   if(mode==='timeout' || mode==='crash') await Bun.sleep(91_000);
   if(mode==='missing') console.log(JSON.stringify({ok:true,result:{send:{}}})); else console.log('not a receipt'); process.exit(0);
 }
 if(mode==='reject'){console.log(JSON.stringify({ok:false,error:{code:'runtime_unavailable'}}));process.exit(1);} result={send:{prompt:{...(mode==='legacy' ? {} : {requestId:'req_notice'}),stages:mode==='accepted'||mode==='legacy' ? ['input_accepted'] : ['input_accepted','turn_started']}}};}
else if(command==='terminal show') result={terminal:{connected:true}};
else if(command==='terminal close') result={closed:1};
else {console.error('unexpected mutation '+command);process.exit(99);} console.log(JSON.stringify({ok:true,result}));\n`);
  executable(join(dir, "gh"), `#!${process.execPath}\nimport { appendFileSync, readFileSync } from 'node:fs'; const a=process.argv.slice(2); appendFileSync('${join(dir, "gh-calls")}',JSON.stringify(a)+'\\n'); const command=a.slice(0,2).join(' '), c=JSON.parse(readFileSync('${control}','utf8'));
if((c.failure==='pr'&&command==='pr view')||(c.failure==='issue'&&command==='issue list')) {console.error(c.error || 'Post https://api.github.com/graphql: dial tcp: i/o timeout');process.exit(1);}
let result:any={}; if(command==='pr view') result=${JSON.stringify({ url: prUrl, headRefOid: git("rev-parse", "HEAD"), headRefName: "f", state: "OPEN", body: "Closes #1" })};
else if(command==='repo view') result={nameWithOwner:'example/repo',hasIssuesEnabled:true};
else if(command==='issue list') result=[{url:'${issueUrl}',number:1,body:'<!-- orca-workflow-run:${state.run_id} -->'}];
else if(command==='issue edit') {console.log('');process.exit(0);}
else if(command==='issue view') result={url:'${issueUrl}',number:1,body:readFileSync('${join(dir, "delivery", "issue-body.md")}','utf8')};
else {console.error('unexpected gh command');process.exit(99);} console.log(JSON.stringify(result));\n`);
  return { dir, fake, calls, control, pending, handoff };
}

for (const { failure, error } of [
  { failure: "pr", error: undefined }, { failure: "issue", error: undefined },
  { failure: "pr", error: "HTTP 429: Too Many Requests" },
  { failure: "pr", error: "HTTP 403: API rate limit exceeded" },
] as const) test(`resident runner survives ${error ?? `${failure} read timeout`}, receives messages and accepts the original hand-in after recovery`, async () => {
  const f = prFixture(failure);
  if (error) atomic(f.control, { failure, error });
  const child = Bun.spawn([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: f.fake, PATH: `${f.dir}:${process.env.PATH}`, ORCA_WORKFLOW_RETRY_WAITS_MS: "", ORCA_WORKFLOW_GITHUB_RETRY_SECONDS: "2", ORCA_WORKFLOW_ORCA_WAIT: "0", ORCA_WORKFLOW_POLL_MS: "100" } });
  const output = new Response(child.stdout).text(), errors = new Response(child.stderr).text();
  try {
    await until(() => existsSync(join(f.dir, "runner-github-read-wait.json")), child);
    expect(child.exitCode).toBeNull(); expect(read(join(f.dir, "workflow-state.json")).stage).toBe("create_pr");
    expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
    expect(existsSync(f.handoff)).toBe(true);
    const waitPath = join(f.dir, "runner-github-read-wait.json"), waiting = read(waitPath);
    expect(waiting.next_attempt_at_ms - Date.parse(waiting.at)).toBeGreaterThanOrEqual(1999);
    // Extend this one deadline while testing message/decision receipt. A stage query before it
    // expires would violate the backoff, even if its error was swallowed and the process survived.
    atomic(waitPath, { ...waiting, next_attempt_at_ms: Date.now() + 60_000 });
    const ghCalls = readFileSync(join(f.dir, "gh-calls"), "utf8");
    const notices = () => readFileSync(f.calls, "utf8").split('\n').filter(x => x.includes('terminal","send') && x.includes('[workflow notification]'));
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("Receipt does not resolve the business matter");
    expect(listNotifications(f.dir).some(x => x.source?.message_id === "msg_delivery" && x.status === "pending")).toBe(true);
    const noticePath = join(f.dir, "runner-inbox-notice.json"), delivered = read(noticePath);
    const checkCount = () => readFileSync(f.calls, "utf8").split('\n').filter(x => x.includes('orchestration","check')).length;
    const before = checkCount();
    atomic(noticePath, { ...delivered, at_ms: Date.now() - 301_000 });
    await until(() => checkCount() >= before + 2, child);
    expect(notices()).toHaveLength(1);
    expect(read(noticePath).instance_id).toBe(delivered.instance_id);
    atomic(join(f.dir, "late.json"), {});
    const latePath = join(f.dir, "inbox", `${createHash("sha256").update("msg_late").digest("hex")}.json`);
    await until(() => existsSync(latePath), child);
    expect(read(join(f.dir, "workflow-state.json")).stage).toBe("create_pr");
    expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
    claimInboxEntry(f.dir, "msg_delivery"); claimInboxEntry(f.dir, "msg_late");
    if (failure === "pr") {
      const decide = (id: string, action: "hold" | "release") => submitCoordinatorDecision(f.dir, {
        decision_id: id, source_ids: [], user_source: { text: action, channel: "conversation", source_id: id, at: new Date().toISOString() },
        expected_state_version: workflowStateVersion(f.dir), action, reason: action, affected_tasks: [], verification_scope: ["current stage"] });
      decide("hold-during-network-wait", "hold");
      await until(() => existsSync(join(f.dir, "coordinator-hold.json")), child);
      expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
      decide("release-network-wait", "release");
      await until(() => !existsSync(join(f.dir, "coordinator-hold.json")), child);
    }
    expect(readFileSync(join(f.dir, "gh-calls"), "utf8")).toBe(ghCalls);
    atomic(f.control, { failure: null });
    atomic(waitPath, { ...waiting, next_attempt_at_ms: 0 });
    await until(() => read(join(f.dir, "workflow-state.json")).stage === "merge_approval", child);
    expect(read(join(f.dir, "runner-pending.json")).accepted).toBe(true);
    expect(read(join(f.dir, "accepted-tasks.json")).map((x:any) => x.task)).toEqual(["task_pr"]);
    expect(readFileSync(f.calls, "utf8")).not.toContain('task-create');
    expect(readFileSync(f.calls, "utf8")).not.toContain('dispatch-create');
    expect(notices()).toHaveLength(1);
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; writeFileSync(join(f.dir, "runner.log"), await output); writeFileSync(join(f.dir, "runner.err"), await errors); }
});

for (const error of ["HTTP 404: Not Found; token has no permission", "HTTP 403: Forbidden; insufficient permissions"])
test(`permission ${error} preserves the original PR hand-in instead of sending it back or dispatching again`, async () => {
  const f = prFixture("pr"); atomic(f.control, { failure: "pr", error });
  const child = Bun.spawn([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: f.fake, PATH: `${f.dir}:${process.env.PATH}`, ORCA_WORKFLOW_RETRY_WAITS_MS: "" } });
  const out = new Response(child.stdout).text(), err = new Response(child.stderr).text();
  try {
    await until(() => child.exitCode !== null, child);
    expect(await child.exited).toBe(1);
    expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
    expect(existsSync(f.handoff)).toBe(true);
    expect(read(join(f.dir, "workflow-state.json")).stage).toBe("create_pr");
    expect(await out).not.toContain('handoff_sent_back'); expect(await err).toContain(error);
    expect(readFileSync(f.calls, "utf8")).not.toContain('task-create'); expect(readFileSync(f.calls, "utf8")).not.toContain('dispatch-create');
    expect(existsSync(join(f.dir, "runner-github-read-wait.json"))).toBe(false);
  } finally { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; await out; await err; }
});

test("only concrete GitHub transport read failures are recoverable, including actual process timeouts", () => {
  for (const detail of ["dial tcp: i/o timeout", "HTTP 502 Bad Gateway", "connection reset by peer", "EAI_AGAIN"]) {
    expect(githubReadFailure("gh pr view", detail)).toBeInstanceOf(GitHubReadUnavailable);
  }
  for (const detail of ["HTTP 403 Forbidden i/o timeout", "HTTP 404 Not Found", "authentication required", "permission denied", "invalid JSON", "PR head mismatch", "process terminated"]) {
    expect(githubReadFailure("gh pr view", detail)).not.toBeInstanceOf(GitHubReadUnavailable);
  }
  const timeout = Bun.spawnSync(["sleep", "1"], { timeout: 10, stdout: "pipe", stderr: "pipe" });
  expect(timeout.exitedDueToTimeout).toBe(true);
  expect(githubReadFailure("gh pr view", timeout.stderr.toString(), timeout.exitedDueToTimeout ? "ETIMEDOUT" : undefined)).toBeInstanceOf(GitHubReadUnavailable);
});

test("an uncertain GitHub Issue write is attempted once and never classified as a retryable read", () => {
  const dir = mkdtempSync(join(tmpdir(), "delivery-write-")), fake = join(dir, "gh"), calls = join(dir, "calls");
  const node = Bun.spawnSync(["which", "node"]).stdout.toString().trim();
  executable(fake, `#!${node}\nconst fs=require('fs'), a=process.argv.slice(2); fs.appendFileSync('${calls}',a.slice(0,2).join(' ')+'\\n'); if(a[0]==='repo') console.log(JSON.stringify({nameWithOwner:'example/repo',hasIssuesEnabled:true})); else if(a[1]==='list') console.log('[]'); else {console.error('dial tcp: i/o timeout');process.exit(1);}\n`);
  let error: unknown;
  try { ensureLinkedIssue({ runId: "run_write", request: "r", specPath: join(dir, "spec.md"), specSha: "sha", worktree: dir, artifactPath: join(dir, "issue.json"), ghBin: fake }); }
  catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(GitHubReadUnavailable);
  expect(String(error)).toContain("gh issue create failed");
  expect(readFileSync(calls, "utf8").trim().split('\n')).toEqual(["repo view", "issue list", "issue create"]);
  expect(existsSync(join(dir, "issue.json"))).toBe(false);
});

test("rate limiting reads are transient while permission 403 remains permanent", () => {
  for (const detail of ["HTTP 429: Too Many Requests", "HTTP 403: API rate limit exceeded", "HTTP 403: secondary rate limit exceeded", "HTTP 403: You have exceeded a secondary rate limit"]) {
    expect(githubReadFailure("gh pr view", detail)).toBeInstanceOf(GitHubReadUnavailable);
  }
  expect(githubReadFailure("gh pr view", "HTTP 403: Forbidden; insufficient permissions")).not.toBeInstanceOf(GitHubReadUnavailable);
});

for (const legacy of [false, true]) test(`nonresident GitHub failure has no resident wait and early resume rechecks legacy=${legacy}`, async () => {
  const f = prFixture("pr");
  atomic(join(f.dir, "runner.json"), { ...read(join(f.dir, "runner.json")), resident: false });
  const wait = join(f.dir, "runner-github-read-wait.json");
  if (legacy) atomic(wait, { identity: JSON.stringify(["create_pr", f.pending.task, f.pending.dispatch_receipt, f.pending.handoff]), next_attempt_at_ms: Date.now() + 600_000 });
  const result = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: f.fake, PATH: `${f.dir}:${process.env.PATH}`, ORCA_WORKFLOW_RETRY_WAITS_MS: "" },
  });
  writeFileSync(join(f.dir, "nonresident.log"), result.stdout.toString() + result.stderr.toString());
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('i/o timeout');
  expect(existsSync(wait)).toBe(false);
  expect(readFileSync(join(f.dir, "gh-calls"), "utf8")).toContain('pr","view');
  expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
});

test("worker settlement query uses run directory even when inherited cwd was deleted", () => {
  const root = mkdtempSync(join(tmpdir(), "delivery-settled-cwd-")), dir = join(root, "run"), dead = join(root, "dead");
  mkdirSync(dir); mkdirSync(dead); json(join(dir, "runner.json"), { orca_run: "run_test" });
  const node = Bun.spawnSync(["which", "node"]).stdout.toString().trim(), fake = join(root, "orca");
  executable(fake, `#!${node}\nrequire('fs').writeFileSync('${join(root, "cwd")}',process.cwd());console.log(JSON.stringify({ok:true,result:{tasks:[{id:'task_pr',run_id:'run_test',status:'completed'}]}}));\n`);
  const wrapper = join(root, "wrapper.ts");
  writeFileSync(wrapper, `import { workerTaskSettled } from '${scripts}/workflow-alert-scope'; import { rmSync } from 'node:fs'; process.chdir('${dead}'); rmSync('${dead}',{recursive:true}); console.log(JSON.stringify({settled:workerTaskSettled('${dir}','task_pr')}));`);
  const result = Bun.spawnSync([process.execPath, wrapper], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORCA_ADE_BIN: fake } });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toContain('"settled":true');
  expect(readFileSync(join(root, "cwd"), "utf8")).toBe(dir);
});

function mailNoticeFixture(kind: "inbox" | "wait", stage = "report") {
  const dir = mkdtempSync(join(tmpdir(), "review6-claim-")); mkdirSync(join(dir, "mail"));
  json(join(dir, "runner.json"), { orca_run: "run_test", mail_to: "owner@example.test" });
  json(join(dir, "workflow-state.json"), { run_id: "controller", stage, artifacts: {} });
  const identity = kind === "inbox" ? JSON.stringify(["msg_original"]) : "create_pr:github_read_unavailable";
  if (kind === "inbox") entry(dir, "msg_original");
  else json(join(dir, "runner-mode.json"), { mode: "awaiting_decision", stage: "create_pr", reason: "github_read_unavailable" });
  const noticePath = join(dir, `runner-${kind}-notice.json`);
  json(noticePath, { ids: ["msg_original"], key: identity, instance_id: "notice_original", delivered: false, uncertain: true });
  const content = join(dir, "mail", "alert-0123456789ab.md"); writeFileSync(content, "原提醒发送未知，请核对\n");
  const path = join(dir, "mail", "alert-0123456789ab.json");
  const request = { kind: "alert", run_id: "controller", to: "owner@example.test", stage: "create_pr", status: "pending_agent_send", coordinator_notice: kind,
    coordinator_notice_id: "notice_original", notice_identity: identity, content_path: content, subject: { alert_sha256: createHash("sha256").update(readFileSync(content)).digest("hex") } };
  json(path, request);
  const claim = (env: Record<string, string> = {}) => Bun.spawnSync([process.execPath, join(scripts, "workflow-mail.ts"), "claim", "--run-dir", dir, "--request", path], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  return { dir, path, noticePath, content, request, claim };
}
for (const kind of ["inbox", "wait"] as const) test(`review7 valid ${kind} coordinator alert real claim remains valid`, () => {
  const f = mailNoticeFixture(kind, kind === "wait" ? "create_pr" : "report");
  expect(stillToSend(f.dir)(f.request)).toBe(true);
  const p = f.claim(); expect(p.exitCode, p.stderr.toString()).toBe(0);
  expect(read(f.path).status).toBe("sending"); expect(JSON.parse(p.stdout.toString()).content).toBe(readFileSync(f.content, "utf8"));
});
test("review7 stale wait mode cannot claim across workflow stages", () => {
  const f = mailNoticeFixture("wait");
  expect(stillToSend(f.dir)(f.request)).toBe(false);
  const p = f.claim(); expect(p.exitCode).toBe(1);
  expect(p.stderr.toString()).toContain("alert no longer applies to the coordinator notice");
  expect(read(f.path).status).toBe("pending_agent_send");
});

for (const crossStage of [false, true]) test(`review7 legal mixed coordinator and worker alert stage guard crossStage=${crossStage}`, () => {
  const f = mailNoticeFixture("inbox", "create_pr");
  json(join(f.dir, "worker-watch.json"), { task_active: { queued_nudge: { request_id: "req_worker", at: Date.now() } } });
  const receipt = join(f.dir, "receipt.json"), calls = join(f.dir, "task-calls");
  json(receipt, { task: "task_active", run: "run_test", dispatch: "ctx_worker", terminal: "term_worker" });
  json(join(f.dir, "runner-pending.json"), { stage: "create_pr", phase: "dispatched", task: "task_active", terminal: "term_worker", dispatch_receipt: receipt, accepted: false });
  const fake = join(f.dir, "orca");
  executable(fake, `#!${process.execPath}\nimport {writeFileSync} from 'node:fs'; writeFileSync('${calls}',JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({ok:true,result:{tasks:[{id:'task_active',run_id:'run_test',status:'running'}]}}));\n`);
  const request = { ...f.request, worker_task: "task_active", worker_request_id: "req_worker" };
  json(f.path, request);
  if (crossStage) json(join(f.dir, "workflow-state.json"), { run_id: "controller", stage: "report", artifacts: {} });
  const p = f.claim({ ORCA_ADE_BIN: fake });
  expect(p.exitCode, p.stderr.toString()).toBe(crossStage ? 1 : 0);
  if (crossStage) expect(p.stderr.toString()).toContain("alert no longer applies to the current stage");
  else {
    expect(JSON.parse(p.stdout.toString()).content).toBe(readFileSync(f.content, "utf8"));
    expect(read(calls)).toEqual(["orchestration", "task-list", "--run", "run_test", "--json"]);
  }
  expect(read(f.path).status).toBe(crossStage ? "pending_agent_send" : "sending");
});

for (const kind of ["inbox", "wait"] as const) for (const stage of ["complete", "cancelled"]) test(`review6 ${stage} invalidates ${kind} alert in stillToSend and real claim`, () => {
  const f = mailNoticeFixture(kind, stage);
  // Same stage isolates terminal validity from the ordinary cross-stage rejection.
  json(f.path, { ...f.request, stage });
  const p = f.claim(); expect(p.exitCode).toBe(1); expect(p.stderr.toString()).toContain("coordinator notice");
  expect(stillToSend(f.dir)({ ...f.request, stage })).toBe(false);
  expect(read(f.path).status).toBe("pending_agent_send");
});
for (const invalid of ["run", "recipient", "instance", "identity", "body", "handled", "delivered", "mode", "ordinary", "worker", "approval", "question"]) test(`review6 real claim preserves ${invalid} guard`, () => {
  const f = mailNoticeFixture(invalid === "mode" ? "wait" : "inbox");
  const request: any = { ...f.request };
  if (invalid === "run") request.run_id = "another_run";
  if (invalid === "recipient") request.to = "other@example.test";
  if (invalid === "instance") request.coordinator_notice_id = "other_attempt";
  if (invalid === "identity") request.notice_identity = "other_identity";
  if (invalid === "body") writeFileSync(f.content, "changed body");
  if (invalid === "handled") claimInboxEntry(f.dir, "msg_original");
  if (invalid === "delivered") json(f.noticePath, { ...read(f.noticePath), delivered: true });
  if (invalid === "mode") json(join(f.dir, "runner-mode.json"), { mode: "running", stage: "report" });
  if (["ordinary", "worker", "approval", "question"].includes(invalid)) {
    delete request.coordinator_notice; delete request.notice_identity; delete request.coordinator_notice_id;
    if (invalid === "worker") { request.worker_task = "task_old"; request.worker_request_id = "req_old"; }
    if (["approval", "question"].includes(invalid)) request.kind = invalid;
  }
  json(f.path, request);
  const p = f.claim(); expect(p.exitCode, p.stdout.toString()).toBe(1);
  if (["ordinary", "worker"].includes(invalid)) expect(p.stderr.toString()).toContain("alert no longer applies to the current stage");
  if (invalid === "approval") expect(p.stderr.toString()).toContain("approval request is no longer at the current stage");
  if (invalid === "question") expect(p.stderr.toString()).toContain("question request is no longer at the current stage");
  expect(read(f.path).status).toBe("pending_agent_send");
});


// The notification ledger, rather than the legacy batch receipt, owns retries and feedback.
function notificationFixture(kind: "inbox" | "wait", mode = "confirmed", legacy?: any, stage = "create_pr") {
  const f = prFixture("pr");
  if (kind === "wait") claimInboxEntry(f.dir, "msg_delivery");
  if (stage !== "create_pr") {
    atomic(join(f.dir, "workflow-state.json"), { ...read(join(f.dir, "workflow-state.json")), stage });
    rmSync(join(f.dir, "runner-pending.json"));
  }
  atomic(f.control, { failure: "pr", noticeMode: mode });
  if (legacy) json(join(f.dir, `runner-${kind}-notice.json`), legacy);
  json(join(f.dir, "runner-github-read-wait.json"), { identity: JSON.stringify([stage, f.pending.task, f.pending.dispatch_receipt, f.pending.handoff]), next_attempt_at_ms: Date.now() + 600_000 });
  const launch = (env = {}) => Bun.spawn([process.execPath, join(scripts, "workflow-runner.ts"), "resume", "--run-dir", f.dir], {
    stdout: Bun.file(join(f.dir, "notice-runner.log")), stderr: Bun.file(join(f.dir, "notice-runner.err")),
    env: { ...process.env, ORCA_ADE_BIN: f.fake, PATH: `${f.dir}:${process.env.PATH}`, ORCA_WORKFLOW_POLL_MS: "100", ORCA_WORKFLOW_ORCA_WAIT: "0", ...env },
  });
  const child = launch();
  const sends = () => existsSync(f.calls) ? readFileSync(f.calls, "utf8").trim().split('\n').filter(Boolean).map(x => JSON.parse(x) as string[]).filter(x => x[0] === "terminal" && x[1] === "send") : [];
  const matters = () => listNotifications(f.dir).filter(x => x.kind === kind);
  const checks = () => existsSync(f.calls) ? readFileSync(f.calls, "utf8").split('\n').filter(x => x.includes('"orchestration","check"')).length : 0;
  return { ...f, child, launch, sends, matters, checks, kind };
}
type NotificationFixture = ReturnType<typeof notificationFixture>;
async function stopFixture(f: NotificationFixture) {
  if (f.child.exitCode === null) f.child.kill("SIGKILL");
  await f.child.exited;
  try {
    const pid = read(join(f.dir, "send-marker.json")).pid;
    if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(f.fake)) process.kill(pid, "SIGKILL");
  } catch { /* only this fixture's recorded sender may be cleaned up */ }
}
function restartFixture(f: NotificationFixture, env = {}) {
  const unlock = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "unlock-stale", "--run-dir", f.dir, "--expected-pid", String(f.child.pid)]);
  expect(unlock.exitCode, unlock.stderr.toString()).toBe(0);
  f.child = f.launch(env);
}
function forceWake(f: NotificationFixture) {
  const folder = join(f.dir, "notifications");
  for (const item of listNotifications(f.dir).filter(x => x.status === "pending")) atomic(join(folder, `${item.id}.json`), { ...item, next_attempt_ms: 0 });
  const path = join(folder, "wake-state.json");
  if (existsSync(path)) atomic(path, { ...read(path), next_at_ms: 0 });
}
const settledAttempt = (f: NotificationFixture) => f.matters().find(x => x.attempts.length && x.attempts.at(-1)?.state !== "attempting");
const textOf = (args: string[]) => args[args.indexOf('--text') + 1];
const alertsOf = (dir: string) => existsSync(join(dir, "mail")) ? readdirSync(join(dir, "mail")).filter(x => x.startsWith('alert-') && x.endsWith('.json')).map(x => ({ path: join(dir, "mail", x), ...read(join(dir, "mail", x)) })) : [];
const receive = (f: NotificationFixture, item: ReturnType<typeof listNotifications>[number]) => f.kind === "inbox"
  ? (() => { const result = Bun.spawnSync([process.execPath, join(scripts, "workflow-coordinator.ts"), "claim", "--run-dir", f.dir, "--id", item.source.message_id]); expect(result.exitCode, result.stderr.toString()).toBe(0); })()
  : acknowledgeNotification(f.dir, { run: "run_test", id: item.id, instance_id: item.instance_id, coordinator: "term_coordinator" });

for (const kind of ["inbox", "wait"] as const) for (const mode of ["confirmed", "accepted", "legacy", "malformed", "missing", "not_sent"]) {
  test(`${kind} ${mode} retains transport evidence, recovers after restart and stops only on explicit receipt`, async () => {
    const f = notificationFixture(kind, mode);
    try {
      await until(() => !!settledAttempt(f), f.child);
      const original = settledAttempt(f)!;
      expect(original.status).toBe("pending");
      expect(original.received_at_ms).toBeUndefined();
      const firstAttempt = original.attempts[0];
      expect(firstAttempt.state).toBe(mode === "confirmed" ? "turn_started" : ["accepted", "legacy"].includes(mode) ? "accepted" : mode === "not_sent" ? "unsent" : "unknown");
      expect(firstAttempt.text).toContain("Receipt does not resolve the business matter");
      expect(firstAttempt.text).not.toContain("交付完成");
      await stopFixture(f);
      atomic(f.control, { failure: "pr", noticeMode: "confirmed" });
      forceWake(f);
      restartFixture(f);
      await until(() => f.matters().some(x => x.id === original.id && x.attempts.length > original.attempts.length), f.child);
      await until(() => f.matters().find(x => x.id === original.id)?.attempts.at(-1)?.state === "turn_started", f.child);
      const recovered = f.matters().find(x => x.id === original.id)!;
      expect(recovered.instance_id).toBe(original.instance_id);
      expect(recovered.attempts[0]).toEqual(firstAttempt);
      expect(recovered.status).toBe("pending");
      const last = recovered.attempts.at(-1)!;
      if (mode === "accepted") { expect(last.request_id).toBe("req_notice"); expect(last.text).toBe(firstAttempt.text); expect(f.sends().at(-1)![f.sends().at(-1)!.indexOf("--retry-request") + 1]).toBe("req_notice"); expect(f.sends().at(-1)).toContain("--retry-request"); }
      else expect(f.sends().at(-1)).not.toContain("--retry-request");
      receive(f, recovered);
      await stopFixture(f);
      const acknowledged = f.matters().find(x => x.id === original.id)!;
      expect(acknowledged.status).toBe("received");
      forceWake(f);
      const before = f.checks(); restartFixture(f);
      await until(() => f.checks() >= before + 4, f.child);
      expect(f.matters().find(x => x.id === original.id)?.attempts).toEqual(acknowledged.attempts);
      expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
    } finally { await stopFixture(f); }
  });
}

for (const kind of ["inbox", "wait"] as const) test(`${kind} crash after input leaves durable unknown evidence; restart can issue pure wake`, async () => {
  const f = notificationFixture(kind, "crash");
  try {
    await until(() => existsSync(join(f.dir, "send-marker.json")), f.child);
    const original = f.matters().find(x => x.attempts.length)!;
    expect(original.status).toBe("pending");
    expect(original.attempts.at(-1)?.state).toBe("attempting");
    await stopFixture(f);
    atomic(f.control, { failure: "pr", noticeMode: "confirmed" });
    forceWake(f); restartFixture(f);
    await until(() => f.matters().find(x => x.id === original.id)?.attempts.at(-1)?.state === "turn_started", f.child);
    const current = f.matters().find(x => x.id === original.id)!;
    expect(current.instance_id).toBe(original.instance_id);
    expect(current.attempts[0]).toEqual(original.attempts[0]);
    expect(current.status).toBe("pending");
    expect(f.sends().at(-1)).not.toContain("--retry-request");
    expect(textOf(f.sends().at(-1)!)).not.toContain("交付完成");
  } finally { await stopFixture(f); }
});

for (const change of ["partial", "new", "routed"] as const) test(`inbox ${change} affects only corresponding durable matters`, async () => {
  const f = notificationFixture("inbox", "malformed");
  try {
    await until(() => !!settledAttempt(f), f.child);
    const original = settledAttempt(f)!;
    await stopFixture(f);
    entry(f.dir, "msg_second");
    if (change === "partial") claimInboxEntry(f.dir, "msg_delivery");
    if (change === "routed") {
      const path = join(f.dir, "inbox", `${createHash("sha256").update("msg_delivery").digest("hex")}.json`);
      atomic(path, { ...read(path), type: "question" });
      mkdirSync(join(f.dir, "questions"), { recursive: true });
      atomic(join(f.dir, "questions", "msg_delivery.json"), { id: "msg_delivery", run_id: "run_test", task_id: "task_pr", dispatch_id: "ctx_pr", route: "user", status: "awaiting_user" });
    }
    atomic(f.control, { failure: "pr", noticeMode: "confirmed" });
    forceWake(f); restartFixture(f);
    await until(() => f.matters().some(x => x.source?.message_id === "msg_second" && x.attempts.length > 0), f.child);
    const first = f.matters().find(x => x.id === original.id)!;
    expect(first.status).toBe(change === "partial" ? "received" : change === "routed" ? "obsolete" : "pending");
    expect(first.instance_id).toBe(original.instance_id);
    expect(first.attempts[0]).toEqual(original.attempts[0]);
    if (change !== "new") expect(first.attempts).toHaveLength(original.attempts.length);
    expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
  } finally { await stopFixture(f); }
});

for (const kind of ["inbox", "wait"] as const) test(`legacy ${kind} unknown payload is retained without replaying business text`, async () => {
  const legacy = { ids: ["msg_delivery"], key: "create_pr:github_read_unavailable", instance_id: "legacy_instance", accepted: true, delivered: false, text: "legacy approval or dispatch payload", request_id: "old_request", at_ms: Date.now() - 301_000 };
  const f = notificationFixture(kind, "confirmed", legacy);
  try {
    await until(() => !!settledAttempt(f), f.child);
    expect(f.sends().length).toBeGreaterThan(0);
    for (const send of f.sends()) { expect(textOf(send)).not.toContain(legacy.text); expect(send).not.toContain("--retry-request"); }
    expect(settledAttempt(f)!.status).toBe("pending");
  } finally { await stopFixture(f); }
});

for (const change of ["stage", "pending", "dispatch"] as const) test(`inbox durable matter survives temporary ${change} grace filtering`, async () => {
  const f = notificationFixture("inbox", "accepted");
  try {
    await until(() => !!settledAttempt(f), f.child);
    const original = settledAttempt(f)!;
    await stopFixture(f);
    if (change === "stage") {
      atomic(join(f.dir, "workflow-state.json"), { ...read(join(f.dir, "workflow-state.json")), stage: "implement" });
      atomic(join(f.dir, "runner-pending.json"), { ...f.pending, stage: "implement" });
    } else if (change === "pending") atomic(join(f.dir, "runner-pending.json"), { ...f.pending, accepted: true });
    else atomic(join(f.dir, "receipt.json"), { ...read(join(f.dir, "receipt.json")), dispatch: "new_dispatch" });
    expect(inboxToTell(f.dir)).toEqual([]);
    atomic(join(f.dir, "runner-github-read-wait.json"), { identity: JSON.stringify([change === "stage" ? "implement" : "create_pr", f.pending.task, f.pending.dispatch_receipt, f.pending.handoff]), next_attempt_at_ms: Date.now() + 600_000 });
    const before = f.checks(); restartFixture(f); await until(() => f.checks() >= before + 4, f.child);
    expect(f.matters().find(x => x.id === original.id)).toMatchObject({ status: "pending", instance_id: original.instance_id, attempts: original.attempts });
  } finally { await stopFixture(f); }
});

for (const mode of ["confirmed", "malformed", "accepted"]) for (const transition of ["reason", "running", "user", "complete", "cancelled"] as const) {
  test(`wait ${mode} retires only after observed ${transition} transition`, async () => {
    const f = notificationFixture("wait", mode);
    try {
      await until(() => !!settledAttempt(f), f.child);
      const original = settledAttempt(f)!;
      await stopFixture(f);
      if (transition === "reason") atomic(join(f.dir, "coordinator-hold.json"), { reason: "inspect" });
      else if (transition === "running") {
        renameSync(f.handoff, `${f.handoff}.saved`); rmSync(join(f.dir, "runner-github-read-wait.json"));
        atomic(f.control, { failure: "pr", noticeMode: "confirmed", taskStatus: "running" });
      } else if (transition === "user") {
        rmSync(join(f.dir, "runner-github-read-wait.json")); mkdirSync(join(f.dir, "questions"), { recursive: true });
        atomic(join(f.dir, "questions", "msg_wait_question.json"), { id: "msg_wait_question", run_id: "run_test", task_id: "task_pr", dispatch_id: "ctx_pr", from: "dispatch:ctx_pr", text: "请决定", stage: "create_pr", route: "user", status: "awaiting_user", created_at: new Date().toISOString() });
      } else atomic(join(f.dir, "workflow-state.json"), { ...read(join(f.dir, "workflow-state.json")), stage: transition });
      restartFixture(f);
      await until(() => f.matters().find(x => x.id === original.id)?.status === "obsolete", f.child);
      expect(f.matters().find(x => x.id === original.id)?.attempts).toEqual(original.attempts);
      if (["complete", "cancelled"].includes(transition)) expect(await f.child.exited).toBe(0);
      if (transition === "reason" || transition === "running") {
        if (transition === "reason") await until(() => f.matters().some(x => x.status === "pending" && x.source?.reason === "coordinator_hold") && read(join(f.dir, "runner-mode.json")).reason === "coordinator_hold", f.child);
        else await until(() => read(join(f.dir, "runner-mode.json")).mode === "running", f.child);
        await stopFixture(f);
        if (transition === "reason") rmSync(join(f.dir, "coordinator-hold.json"));
        else renameSync(`${f.handoff}.saved`, f.handoff);
        atomic(f.control, { failure: "pr", noticeMode: "confirmed" });
        forceWake(f); restartFixture(f);
        await until(() => f.matters().some(x => x.id !== original.id && x.status === "pending" && x.source?.reason === "github_read_unavailable"), f.child);
        expect(f.matters().find(x => x.id === original.id)?.status).toBe("obsolete");
      }
    } finally { await stopFixture(f); }
  });
}

for (const mode of ["confirmed", "malformed", "accepted"]) for (const prior of ["parked", "running"] as const) test(`blocked ${mode} restores waiting mode after ${prior} without replaying its pending matter`, async () => {
  const f = notificationFixture("wait", mode, undefined, "blocked");
  try {
    await until(() => !!settledAttempt(f), f.child);
    const original = settledAttempt(f)!, sent = f.sends().length;
    if (prior === "parked") {
      const park = Bun.spawnSync([process.execPath, join(scripts, "workflow-runner.ts"), "park", "--run-dir", f.dir, "--reason", "test recovery"], { env: { ...process.env, ORCA_ADE_BIN: f.fake } });
      expect(park.exitCode, park.stderr.toString()).toBe(0);
      await f.child.exited; expect(f.child.exitCode).toBe(0);
      expect(read(join(f.dir, "runner-mode.json")).mode).toBe("parked");
      f.child = f.launch();
    } else {
      await stopFixture(f);
      atomic(join(f.dir, "runner-mode.json"), { mode: "running", stage: "blocked", since: new Date().toISOString() });
      restartFixture(f);
    }
    const before = f.checks(); await until(() => f.checks() >= before + 4, f.child);
    expect(read(join(f.dir, "runner-mode.json"))).toMatchObject({ mode: "awaiting_decision", stage: "blocked", reason: "stage_pause" });
    expect(f.matters().find(x => x.id === original.id)).toMatchObject({ status: "pending", instance_id: original.instance_id, attempts: original.attempts });
    expect(f.sends()).toHaveLength(sent);
    expect(existsSync(join(f.dir, "runner-park.json"))).toBe(false);
  } finally { await stopFixture(f); }
});

for (const mode of ["confirmed", "malformed", "accepted"]) test(`ordinary rest retires ${mode} wait before a crash and offline hand-in`, async () => {
  const f = notificationFixture("wait", mode), marker = join(f.dir, "rest-marker.json");
  try {
    await until(() => !!settledAttempt(f), f.child);
    const original = settledAttempt(f)!;
    await stopFixture(f);
    renameSync(f.handoff, `${f.handoff}.saved`); rmSync(join(f.dir, "runner-github-read-wait.json"));
    atomic(f.control, { failure: "pr", taskStatus: "running", noticeMode: "confirmed", restCut: true });
    restartFixture(f, { ORCA_WORKFLOW_ORCA_WAIT: "1", ORCA_WORKFLOW_WAIT_REST_SECONDS: "10" });
    await until(() => existsSync(marker), f.child);
    expect(read(marker).parent).toBe(f.child.pid);
    expect(read(join(f.dir, "runner-mode.json")).mode).toBe("running");
    expect(f.matters().find(x => x.id === original.id)?.status).toBe("obsolete");
    expect(read(join(f.dir, "runner-pending.json"))).toEqual(f.pending);
    await stopFixture(f);
    const listener = read(marker).pid;
    if (readFileSync(`/proc/${listener}/cmdline`, "utf8").includes(f.fake)) process.kill(listener, "SIGKILL");
    atomic(f.control, { failure: "pr", taskStatus: "completed", noticeMode: "confirmed" });
    renameSync(`${f.handoff}.saved`, f.handoff);
    forceWake(f); restartFixture(f);
    await until(() => f.matters().some(x => x.id !== original.id && x.status === "pending" && x.source?.reason === "github_read_unavailable"), f.child);
    expect(f.matters().find(x => x.id === original.id)?.status).toBe("obsolete");
  } finally {
    await stopFixture(f);
    try { const pid = read(marker).pid; if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(f.fake)) process.kill(pid, "SIGKILL"); } catch { /* fixture listener already ended */ }
  }
});

test("restart does not reuse an obsolete wait episode from a stale mode file", async () => {
  const f = notificationFixture("wait", "accepted");
  try {
    await until(() => !!settledAttempt(f), f.child);
    const original = settledAttempt(f)!;
    await stopFixture(f);
    // Model the durable prefix of A -> B: A was retired, but B's mode was not yet written.
    // If B ends while this runner is down, the same A reason is a fresh episode on restart.
    retireNotification(f.dir, original.id, "wait reason changed before mode write");
    expect(read(join(f.dir, "runner-mode.json")).reason).toBe("github_read_unavailable");
    atomic(f.control, { failure: "pr", noticeMode: "confirmed" });
    forceWake(f); restartFixture(f);
    await until(() => f.matters().some(x => x.id !== original.id && x.status === "pending" && x.source?.reason === "github_read_unavailable"), f.child);
    expect(f.matters().find(x => x.id === original.id)?.status).toBe("obsolete");
  } finally { await stopFixture(f); }
});

test("real sender timeout keeps unknown evidence and permits a later pure wake", async () => {
  const f = notificationFixture("inbox", "timeout");
  try {
    await until(() => existsSync(join(f.dir, "send-marker.json")), f.child);
    const inflight = f.matters().find(x => x.attempts.length)!;
    expect(inflight.attempts[0].state).toBe("attempting");
    await until(() => f.matters().find(x => x.id === inflight.id)?.attempts[0].state === "unknown", f.child, 95_000);
    const unknown = f.matters().find(x => x.id === inflight.id)!;
    expect(unknown.received_at_ms).toBeUndefined();
    await stopFixture(f);
    atomic(f.control, { failure: "pr", noticeMode: "confirmed" });
    forceWake(f); restartFixture(f);
    await until(() => f.matters().find(x => x.id === inflight.id)?.attempts.at(-1)?.state === "turn_started", f.child);
    expect(f.matters().find(x => x.id === inflight.id)?.attempts[0]).toEqual(unknown.attempts[0]);
    expect(f.sends().at(-1)).not.toContain("--retry-request");
    expect(textOf(f.sends().at(-1)!)).not.toContain("交付完成");
  } finally { await stopFixture(f); }
}, 110_000);
